//! The CraftOps server on this computer. The app starts it when none is running and stops it on quit;
//! a server someone started themselves is left alone.

use std::fs::{self, File};
use std::io::Read;
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use tauri::Manager;

/// `DEFAULT_PORT` in packages/contracts.
const ADDRESS: &str = "127.0.0.1:7420";
/// Written by the server once it is listening (orchestrator `main.ts`): pairs this app without a typed code.
const KEY_FILE: &str = "local-pairing.key";
/// What the server printed since this app last started it.
/// shortcut: only cut at each start; rotate it if a server stays up for weeks.
const LOG_FILE: &str = "server.log";
const START_TIMEOUT: Duration = Duration::from_secs(45);
const TAILSCALE_TIMEOUT: Duration = Duration::from_secs(15);
/// shortcut: the server runs from the source checkout this app was built from; bundle it as a sidecar when the app ships as an installer.
const CHECKOUT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../..");
const ENTRY: &str = "services/orchestrator/src/main.ts";

/// The server process this app started, if any.
#[derive(Default)]
pub struct LocalServer(Mutex<Option<Child>>);

impl LocalServer {
    /// Stops the server this app started, with everything it started. Its database is crash-safe,
    /// and the next start picks interrupted runs up again.
    pub fn stop(&self) {
        let Some(mut child) = self.0.lock().ok().and_then(|mut slot| slot.take()) else {
            return;
        };
        let pid = child.id().to_string();
        // Windows: the whole tree, so agents and git do not outlive the server.
        // Elsewhere SIGTERM, which lets the server stop its runs and close its database itself.
        let asked = if cfg!(windows) {
            hidden(Command::new("taskkill").args(["/PID", &pid, "/T", "/F"])).status()
        } else {
            Command::new("kill").args(["-TERM", &pid]).status()
        };
        if asked.is_err() {
            let _ = child.kill();
        }
        let _ = child.wait();
    }
}

/// This app has no console: without this, Windows would open a console window for the program. With it the program
/// gets a console that has no window, which everything it starts shares (checked: agent runs open no window).
fn hidden(command: &mut Command) -> &mut Command {
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(command, 0x0800_0000); // CREATE_NO_WINDOW
    command.stdin(Stdio::null())
}

/// The server's default data folder (orchestrator `resolveDataDir`). A server with another one is not found.
fn data_dir(app: &tauri::AppHandle) -> Option<PathBuf> {
    let folder = if cfg!(any(windows, target_os = "macos")) {
        "CraftOps"
    } else {
        "craftops"
    };
    Some(app.path().local_data_dir().ok()?.join(folder))
}

fn listening() -> bool {
    ADDRESS.parse().is_ok_and(|address| {
        TcpStream::connect_timeout(&address, Duration::from_millis(300)).is_ok()
    })
}

/// The server's own words for why it stopped: its plain lines, without the JSON request log.
fn failure(log: &str) -> String {
    let lines: Vec<&str> = log
        .lines()
        .map(str::trim_end)
        .filter(|line| !line.trim().is_empty() && !line.starts_with('{'))
        .collect();
    if lines.is_empty() {
        return "The server stopped without saying why.".into();
    }
    lines[lines.len().saturating_sub(6)..].join("\n")
}

/// The key a server running on this computer leaves for this app. `None` when there is none.
#[tauri::command]
pub fn local_pairing_key(app: tauri::AppHandle) -> Option<String> {
    fs::read_to_string(data_dir(&app)?.join(KEY_FILE)).ok()
}

/// The https address `tailscale serve` publishes this server at: `Web["<host>:443"].Handlers[..].Proxy` ends in its port.
fn served_at(status: &str) -> Option<String> {
    let port = &ADDRESS[ADDRESS.rfind(':')?..];
    let status: serde_json::Value = serde_json::from_str(status).ok()?;
    status.get("Web")?.as_object()?.iter().find_map(|(host, site)| {
        let here = site.get("Handlers")?.as_object()?.values().any(|handler| {
            handler["Proxy"]
                .as_str()
                .is_some_and(|proxy| proxy.trim_end_matches('/').ends_with(port))
        });
        here.then(|| format!("https://{}", host.strip_suffix(":443").unwrap_or(host)))
    })
}

/// The first https port `tailscale serve` offers that nothing is published on yet, so what another program
/// publishes is never replaced.
fn free_port(status: &str) -> Option<&'static str> {
    let status: serde_json::Value = serde_json::from_str(status).unwrap_or_default();
    ["443", "8443", "10000"]
        .into_iter()
        .find(|port| status["TCP"].get(port).is_none())
}

/// What a `tailscale` command printed. `None` without Tailscale, when it fails, or when it does not finish:
/// it waits for a person when the Tailscale account has https switched off.
fn tailscale(args: &[&str]) -> Option<String> {
    let mut child = hidden(Command::new("tailscale").args(args))
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + TAILSCALE_TIMEOUT;
    loop {
        match child.try_wait().ok()? {
            Some(status) => {
                let mut printed = String::new();
                child.stdout.take()?.read_to_string(&mut printed).ok()?;
                return status.success().then_some(printed);
            }
            None if Instant::now() > deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
            None => thread::sleep(Duration::from_millis(100)),
        }
    }
}

/// The address a phone on the same Tailscale network reaches this computer's server at. Publishes the server
/// there (to the owner's own devices only) when it is not yet, so nobody has to type a command. `None` without Tailscale.
#[tauri::command(async)]
pub fn phone_address() -> Option<String> {
    let status = tailscale(&["serve", "status", "--json"])?;
    if let Some(address) = served_at(&status) {
        return Some(address);
    }
    let https = format!("--https={}", free_port(&status)?);
    tailscale(&["serve", "--bg", &https, &format!("http://{ADDRESS}")])?;
    served_at(&tailscale(&["serve", "status", "--json"])?)
}

/// Starts a live-mode server on this computer unless one already answers, and returns once it is ready to pair.
/// The error is the server's own reason, to show as it is.
#[tauri::command(async)]
pub fn start_local_server(
    app: tauri::AppHandle,
    server: tauri::State<'_, LocalServer>,
) -> Result<(), String> {
    if listening() {
        return Ok(());
    }
    let checkout = PathBuf::from(CHECKOUT);
    if !checkout.join(ENTRY).is_file() {
        return Err("This copy of the app has no CraftOps server next to it. Start the server yourself, then try again.".into());
    }
    let io = |e: std::io::Error| e.to_string();
    let dir = data_dir(&app).ok_or("The data folder of this computer could not be found.")?;
    fs::create_dir_all(&dir).map_err(io)?;
    // no server is running, so a key left behind is stale: the new one says the server is ready
    let key = dir.join(KEY_FILE);
    let _ = fs::remove_file(&key);
    let log_path = dir.join(LOG_FILE);
    let log = File::create(&log_path).map_err(io)?;

    let child = hidden(
        Command::new("node")
            .args(["--import", "tsx", ENTRY])
            .current_dir(&checkout)
            .env("CRAFTOPS_MODE", "live")
            .stdout(log.try_clone().map_err(io)?)
            .stderr(log),
    )
    .spawn()
    .map_err(|e| format!("Node.js could not be started ({e}). CraftOps needs Node.js 24 or newer on this computer."))?;
    // kept from the first moment, so quitting while it starts still stops it
    *server.0.lock().map_err(|e| e.to_string())? = Some(child);

    let deadline = Instant::now() + START_TIMEOUT;
    while !key.is_file() {
        let exited = server.0.lock().is_ok_and(|mut slot| {
            slot.as_mut()
                .is_some_and(|child| !matches!(child.try_wait(), Ok(None)))
        });
        if exited || Instant::now() > deadline {
            server.stop();
            let said = failure(&fs::read_to_string(&log_path).unwrap_or_default());
            return Err(if exited {
                said
            } else {
                format!(
                    "The server did not start within {} seconds.\n{said}",
                    START_TIMEOUT.as_secs()
                )
            });
        }
        thread::sleep(Duration::from_millis(200));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{failure, free_port, served_at};

    #[test]
    fn failure_keeps_the_servers_own_words_and_drops_the_request_log() {
        let log = "{\"level\":30,\"msg\":\"request\"}\n\nCraftOps cannot start:\n  - Live mode needs a GitHub sign-in\n";
        assert_eq!(
            failure(log),
            "CraftOps cannot start:\n  - Live mode needs a GitHub sign-in"
        );
        assert_eq!(
            failure("{\"level\":30}\n"),
            "The server stopped without saying why."
        );
    }

    #[test]
    fn served_at_finds_the_tailscale_address_of_this_server() {
        let status = r#"{"TCP":{"443":{"HTTPS":true}},"Web":{
            "pc.example.ts.net:8443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:3000"}}},
            "pc.example.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:7420"}}}}}"#;
        assert_eq!(served_at(status).as_deref(), Some("https://pc.example.ts.net"));
        assert_eq!(served_at("{}"), None);
        assert_eq!(served_at(""), None);
    }

    #[test]
    fn publishes_on_a_port_no_other_program_uses_and_reads_the_address_back() {
        assert_eq!(free_port("{}"), Some("443"));
        assert_eq!(free_port(""), Some("443"));
        // another program holds 443: it keeps it
        let taken = r#"{"TCP":{"443":{"HTTPS":true}},"Web":{"pc.example.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:4747"}}}}}"#;
        assert_eq!(served_at(taken), None);
        assert_eq!(free_port(taken), Some("8443"));
        assert_eq!(free_port(r#"{"TCP":{"443":{},"8443":{},"10000":{}}}"#), None);
        let published = r#"{"TCP":{"443":{"HTTPS":true},"8443":{"HTTPS":true}},"Web":{
            "pc.example.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:4747"}}},
            "pc.example.ts.net:8443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:7420"}}}}}"#;
        assert_eq!(served_at(published).as_deref(), Some("https://pc.example.ts.net:8443"));
    }
}
