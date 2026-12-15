# Building the CraftOps desktop app

The desktop app is a Tauri v2 shell (`apps/desktop/src-tauri`) around the React frontend (`apps/desktop/src`).
It uses the operating system's own webview (WebView2, WKWebView, WebKitGTK); no browser engine is bundled.
The app is only a client: jobs run in the separate CraftOps service, so closing the window hides it to the
tray and "Quit" merely exits the client.

| Path | What it is |
|---|---|
| `apps/desktop/src-tauri/src/lib.rs` | Plugin registration, window lifecycle (hide to tray, single instance, `--hidden`) |
| `apps/desktop/src-tauri/src/menu.rs` | macOS app menu, tray, the `menu` event, `set_tray_status` |
| `apps/desktop/src-tauri/src/secrets.rs` | `secret_get` / `secret_set` / `secret_delete` (OS keychain) |
| `apps/desktop/src-tauri/tauri.conf.json` | Window, CSP, bundle targets, updater endpoint and public key |
| `apps/desktop/src-tauri/capabilities/default.json` | Everything the webview is allowed to call |
| `apps/desktop/scripts/verify-env.mjs` | Prerequisite check for the host OS |
| `apps/desktop/scripts/build.mjs` | `tauri build` with the right bundles for the host OS |

## Prerequisites

All hosts: Node 24+, pnpm 9, Rust stable via [rustup](https://rustup.rs) (1.88 or newer). Then run

```sh
node apps/desktop/scripts/verify-env.mjs
```

It exits non-zero and prints the fix for anything required that is missing.

**Windows 10/11**
- Visual Studio Build Tools 2022 with "Desktop development with C++" (MSVC linker + Windows SDK).
- WebView2 runtime (part of Windows 11; Evergreen Bootstrapper otherwise).
- MSI bundles only: the Windows optional feature "VBSCRIPT" (Settings > Apps > Optional features).
- ARM64 builds: `rustup target add aarch64-pc-windows-msvc` and the Visual Studio component
  "MSVC v143 - VS 2022 C++ ARM64 build tools".
- The first bundle downloads NSIS and WiX into the local Tauri cache, so it needs network access.

**macOS**
- Xcode Command Line Tools (`xcode-select --install`).
- `rustup target add aarch64-apple-darwin x86_64-apple-darwin` for the architecture you are not on (and for universal builds).

**Linux** (WebKitGTK 4.1, tray support, build tools)

```sh
# Debian / Ubuntu
sudo apt install libwebkit2gtk-4.1-dev build-essential curl wget file libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev
# Fedora
sudo dnf install webkit2gtk4.1-devel openssl-devel curl wget file libappindicator-gtk3-devel librsvg2-devel libxdo-devel
# Arch
sudo pacman -S --needed webkit2gtk-4.1 base-devel curl wget file openssl libappindicator-gtk3 librsvg xdotool
```

At runtime the keychain commands need a running Secret Service provider (GNOME Keyring, KWallet); without one
`secret_*` return an error string and the frontend must tell the user.

## Develop

```sh
pnpm --filter @craftops/desktop tauri dev
```

This starts Vite on `http://localhost:1420` (`beforeDevCommand`) and the shell pointing at it.

Rust checks, from `apps/desktop/src-tauri`: `cargo check`, `cargo test`.

## Build installers

```sh
node apps/desktop/scripts/build.mjs                    # host architecture
node apps/desktop/scripts/build.mjs --target <triple>  # another architecture of the same OS
node apps/desktop/scripts/build.mjs --debug            # unoptimised, with devtools
node apps/desktop/scripts/build.mjs -- --verbose       # anything after -- goes to `tauri build`
```

The script runs the frontend build (`beforeBuildCommand`), bundles for the host OS and lists the artifacts.
Without `TAURI_SIGNING_PRIVATE_KEY` it warns and skips the updater artifacts; such a build installs and runs
but cannot be published as an update. Calling `pnpm --filter @craftops/desktop tauri build` directly works
too, but then the signing key is mandatory (see [Updater](#updater)).

| Platform | Architecture | Command | Must run on | Output (`src-tauri/target/[<triple>/]release/bundle/`) |
|---|---|---|---|---|
| Windows | x64 | `build.mjs` | Windows x64 | `nsis/*-setup.exe`, `msi/*.msi` |
| Windows | ARM64 | `build.mjs --target aarch64-pc-windows-msvc` | Windows x64 or ARM64 (cross-compiles from x64) | same; the app is native ARM64, the NSIS installer stub itself is x86 |
| macOS | Apple Silicon | `build.mjs --target aarch64-apple-darwin` | macOS | `macos/CraftOps.app`, `dmg/*.dmg` |
| macOS | Intel | `build.mjs --target x86_64-apple-darwin` | macOS | same |
| macOS | Universal | `build.mjs --target universal-apple-darwin` | macOS, both Rust targets installed | same |
| Linux | x64 | `build.mjs` | Linux x64 (or a container) | `appimage/*.AppImage`, `deb/*.deb`, `rpm/*.rpm` |
| Linux | ARM64 | `build.mjs` | Linux ARM64 (native machine/runner or emulated container) | same |

What cannot be cross-built:
- macOS bundles need macOS (Apple toolchain, `codesign`, `hdiutil`).
- MSI needs Windows (WiX). Build Windows installers on Windows.
- Linux bundles need Linux or a Linux container. AppImages cannot be cross-compiled between architectures
  (linuxdeploy limitation), so ARM64 Linux is built on ARM64. Build on the oldest distribution you support
  (Ubuntu 22.04 / Debian 12 baseline); a newer glibc raises the minimum for every user.
- `build.mjs` refuses a `--target` of another OS instead of failing halfway through.

WebView2 on Windows is installed by the evergreen bootstrapper embedded in both installers
(`bundle.windows.webviewInstallMode: downloadBootstrapper`): nothing is added to the installer size, and a machine
without the runtime needs network access during installation.

## Platform conventions

- **macOS** has a full app menu: CraftOps (About, Settings… `Cmd+,`, Services, Hide, Quit), File (Pause/Resume
  Automation `Cmd+Shift+P`, Close Window), Edit (standard items, so copy/paste work in the webview), View
  (Command Palette… `Cmd+K`, the nine pages on `Cmd+1`…`Cmd+9`, Full Screen), Window.
- **Windows and Linux have no menu bar.** Menu accelerators never fire while the webview has keyboard focus
  on those platforms, and a classic menu strip does not fit the app's design. The frontend binds the same
  shortcuts (`Ctrl+K`, `Ctrl+,`, `Ctrl+Shift+P`) itself; the tray provides the native entry points.
- Menu and tray choices reach the frontend as the event `menu` with a string payload: `pause-toggle`,
  `command-palette`, `settings`, `navigate:<page>`. All but `pause-toggle` also bring the window forward.
- **Tray**: status line (same text as the tooltip; Linux trays have no tooltip), Open CraftOps, Pause/Resume
  Automation, Quit CraftOps. Left click shows the window (Linux: use "Open CraftOps"; appindicator has no
  click event).
- Closing the window hides it; a second launch focuses the running instance; the Dock icon reopens it on macOS.
- **Autostart** registers the app with `--hidden`, so a login launch stays in the tray.
- Window size, position and maximised state are restored on launch (`tauri-plugin-window-state`, stored in
  physical pixels); a saved position that is no longer on any connected monitor is ignored.
- **Secrets** live only in the OS keychain under the service `dev.craftops.desktop` (Windows Credential Manager,
  macOS Keychain, Linux Secret Service). Keys must match `^[a-z0-9._-]{1,64}$`. The shell never logs or stores
  values anywhere else.
- **Webview permissions** (`capabilities/default.json`): event listen/unlisten, notifications
  (check/request/notify), `openUrl` for `https://` only, autostart, updater, and process restart. Nothing else:
  no filesystem, shell, window or process-exit access. A new frontend call to a Tauri API needs an entry here.
- **CSP**: `default-src 'self'`; `connect-src` adds loopback HTTP/WebSocket, any `https:`/`wss:` (the server URL is
  user-configured) and Tauri's own IPC origin (`ipc: http://ipc.localhost`); `img-src 'self' data:`;
  `style-src 'self' 'unsafe-inline'`. Scripts load from the app bundle only.
  `dangerousDisableAssetCspModification: ["style-src"]` keeps Tauri from adding a style nonce, which would
  make browsers ignore `'unsafe-inline'`.

## Icons

The title bar, pairing screen and favicon use `apps/desktop/src-tauri/app-icon.svg` directly.
Keep its `tile` and `signal` layers separate. After editing it, regenerate the native desktop,
tray, launcher, splash and notification assets from the repository root.

```sh
pnpm --filter @craftops/desktop icons
```

## Code signing

Nothing is signed by default. Unsigned builds run, with OS warnings (SmartScreen / Gatekeeper).

**Windows (Authenticode)** — configure one of these under `bundle.windows` in `tauri.conf.json` (or a
`--config` overlay in CI); both installers and the app executable are then signed during `tauri build`:
- Certificate in the Windows certificate store (OV/EV on a token or HSM): `certificateThumbprint`,
  `digestAlgorithm: "sha256"`, `timestampUrl` of the certificate provider.
- Cloud signing: `signCommand` with `%1` as the file placeholder, e.g. Azure Artifact Signing
  (`artifact-signing-cli -e <endpoint> -a <account> -c <profile> -d CraftOps %1`) or Azure Key Vault via
  `relic sign --file %1 --key azure --config relic.conf`; both read `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`,
  `AZURE_CLIENT_SECRET`.
- SmartScreen reputation builds per certificate over time (EV no longer bypasses it); sign every release with
  the same certificate.

**macOS (Developer ID + notarization)** — distribution outside the App Store needs a "Developer ID Application"
certificate, and notarization is mandatory with it. Environment variables read by `tauri build`:

| Variable | Purpose |
|---|---|
| `APPLE_SIGNING_IDENTITY` | Keychain name of the certificate (or `bundle.macOS.signingIdentity`); `-` for ad-hoc signing |
| `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD` | Base64 `.p12` export and its password, for CI machines without the certificate in a keychain |
| `APPLE_API_ISSUER`, `APPLE_API_KEY`, `APPLE_API_KEY_PATH` | Notarization with an App Store Connect API key (preferred) |
| `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID` | Notarization with an Apple ID and app-specific password (alternative) |

**Linux** packages are not code signed; the AppImage is covered by the updater signature below.

## Updater

The app checks `plugins.updater.endpoints` and only installs packages signed with the private key matching
`plugins.updater.pubkey`. Signatures cannot be turned off.

**Both values in `tauri.conf.json` are placeholders and must be replaced before the first release:**
`pubkey` (`REPLACE_ME_…`) and the endpoint (`https://replace-me.invalid/...`, a host that never resolves).
Until then every update check fails with a network error and nothing else happens.

1. Generate the key pair once, outside the repository, and keep the private key and its password in a secret store.
   Losing it means installed apps can never be updated again; never commit it.
   ```sh
   pnpm --filter @craftops/desktop tauri signer generate -w ~/.tauri/craftops.key
   ```
2. Paste the printed public key (the content, not a path) into `plugins.updater.pubkey`.
3. Build with the key in the real environment (`.env` files are not read):
   - `TAURI_SIGNING_PRIVATE_KEY` — the key content or the path to the key file
   - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` — its password, if one was set

   With `bundle.createUpdaterArtifacts: true` the build then writes a `.sig` next to each updatable package:
   `*-setup.exe` and `*.msi` (Windows), `CraftOps.app.tar.gz` (macOS), `*.AppImage` (Linux).
4. Upload the packages to any static HTTPS host and publish a `latest.json` at the configured endpoint.
   `signature` is the content of the `.sig` file. Keys are `<os>-<arch>` (`windows`, `darwin`, `linux`;
   `x86_64`, `aarch64`) or, when one platform ships several package types, `<os>-<arch>-<installer>`
   (`nsis`, `msi`, `app`, `appimage`, `deb`, `rpm`), which is looked up first. Every entry must be complete,
   or the whole file is rejected.
   ```json
   {
     "version": "0.2.0",
     "notes": "Optional release notes",
     "pub_date": "2027-01-15T12:00:00Z",
     "platforms": {
       "windows-x86_64": { "url": "https://<host>/CraftOps_0.2.0_x64-setup.exe", "signature": "<content of the .sig>" },
       "windows-aarch64": { "url": "https://<host>/CraftOps_0.2.0_arm64-setup.exe", "signature": "..." },
       "darwin-aarch64": { "url": "https://<host>/CraftOps_aarch64.app.tar.gz", "signature": "..." },
       "darwin-x86_64": { "url": "https://<host>/CraftOps_x64.app.tar.gz", "signature": "..." },
       "linux-x86_64": { "url": "https://<host>/CraftOps_0.2.0_amd64.AppImage", "signature": "..." }
     }
   }
   ```
   The app version comes from `apps/desktop/src-tauri/Cargo.toml`; an update is offered when `version` is newer.

**Failure behaviour.** The package is downloaded into memory and its signature is verified before anything is
handed to the installer, and again at install time. A network failure, an unreachable or malformed
`latest.json`, or a signature that does not match the public key all end in an error returned to the
frontend; the installed version is left untouched and no partial install happens. Endpoints must be HTTPS;
a release build rejects any other scheme. On Windows the verified installer runs in passive mode and the
frontend relaunches the app (`plugin-process`).

## Future CI build matrix

**Not implemented.** No workflow exists yet; these are the jobs to add when release automation is built.

| Job | Runner | Command | Secrets |
|---|---|---|---|
| Windows x64 | `windows-latest` | `build.mjs` | Authenticode (`AZURE_*` or certificate), `TAURI_SIGNING_PRIVATE_KEY[_PASSWORD]` |
| Windows ARM64 | `windows-latest` + `aarch64-pc-windows-msvc` target | `build.mjs --target aarch64-pc-windows-msvc` | same |
| macOS universal (or one job per architecture) | `macos-latest` + both Apple targets | `build.mjs --target universal-apple-darwin` | `APPLE_*` signing and notarization, updater key |
| Linux x64 | `ubuntu-22.04` + system packages | `build.mjs` | updater key |
| Linux ARM64 | `ubuntu-22.04-arm` + system packages | `build.mjs` | updater key |
| Publish | any | upload artifacts, assemble `latest.json` from the `.sig` files | release host credentials |

Every job first runs `verify-env.mjs`, `cargo test` in `src-tauri`, and the repository checks (`pnpm check`).

## Verified on this machine

Windows 11 Pro 10.0.26300 x64, Rust 1.96.0 (`x86_64-pc-windows-msvc`), Node 24.20, `@tauri-apps/cli` 2.13.0,
Tauri 2.13.0, 2026-12-05. Nothing was signed; no real signing key was created or stored.

| What was run | Result |
|---|---|
| `node apps/desktop/scripts/verify-env.mjs` | Pass. MSVC x64 tools and WebView2 found; `aarch64-pc-windows-msvc` target and ARM64 MSVC tools reported as optional and absent |
| `cargo check`, `cargo clippy --all-targets`, `cargo test` in `src-tauri` | Pass, no warnings; 2 unit tests (secret key allowlist, tray status text) |
| `pnpm --filter @craftops/desktop tauri build --debug --no-bundle` (with `beforeBuildCommand` disabled, embedding the existing `apps/desktop/dist`) | Pass: `src-tauri/target/debug/craftops-desktop.exe`; launched, window "CraftOps" appears and renders the frontend with no CSP violations |
| `node apps/desktop/scripts/build.mjs` without a signing key (same `beforeBuildCommand` override) | Pass: `target/release/bundle/nsis/CraftOps_0.1.0_x64-setup.exe` (3.18 MiB) and `target/release/bundle/msi/CraftOps_0.1.0_x64_en-US.msi` (4.31 MiB). NSIS 3.13 and WiX 3.14 were downloaded on first use |
| `tauri build --bundles nsis` directly, without a signing key | Installer is produced, then the command exits 1: "A public key has been found, but no private key" (expected; this is why `build.mjs` disables updater artifacts when the key is absent) |
| `build.mjs --debug` with a throwaway key pair generated outside the repository and its public key overlaid | Pass: `.sig` written next to the `-setup.exe` and the `.msi`. The key pair was deleted afterwards |
| `pnpm --filter @craftops/desktop tauri dev` | Pass: Vite on 1420, shell loads it, HMR connected |
| `build.mjs --target aarch64-apple-darwin` on Windows | Refused with the expected message, exit 1 |

Runtime behaviour checked in the debug build against a throwaway test page (commands invoked from the webview):
- `secret_set` / `secret_get` / `secret_delete` round-trip through Windows Credential Manager; a missing key reads
  as `null`; deleting a missing key succeeds; an invalid key name returns the error string `invalid secret key`.
- `set_tray_status` succeeds and flips the Pause/Resume label.
- Capabilities: `listen`, autostart `is_enabled`, notification permission check work; `openUrl` rejects `http://`
  and `file://`; `open_path`, `process.exit` and `window.close` are denied.
- Updater `check` against the placeholder endpoint fails with a request error and changes nothing.
- CSP: a fetch to a non-loopback `http://` host and an injected inline script are blocked; an injected
  `<style>` applies; loopback HTTP is allowed.
- Window lifecycle: close hides the window and keeps the process; a second launch exits immediately and
  re-shows the first; `--hidden` starts without a visible window; Quit exits with code 0 and writes the window
  state; a saved position and size are restored on the next launch; no menu bar on Windows.
- The macOS menu definition was exercised once by temporarily attaching it on Windows: it builds, and choosing
  its items delivered `settings`, `pause-toggle`, `command-palette`, `navigate:tasks`, `navigate:settings` on the
  `menu` event. Quit was triggered through a temporary menu entry bound to the tray's `quit` id. Both temporary
  edits were reverted.

**Not verified:**
- Any macOS or Linux build, bundle or runtime behaviour (menu rendering and accelerators, Dock reopen, Keychain,
  Secret Service, appindicator tray, DMG/AppImage/deb/rpm). `cargo check --target aarch64-apple-darwin` cannot
  run on Windows (a dependency's build script needs a C compiler for the target), so the three macOS-only lines
  in `lib.rs` (Dock reopen) were checked against the Tauri source only.
- Windows ARM64 (target and ARM64 MSVC tools are not installed here).
- Clicking the real tray icon and its menu, the notification toast itself, enabling autostart, and opening an
  `https://` URL (not triggered, to avoid side effects on this machine).
- Installing either installer, the WebView2 bootstrapper path, and a real update download/install.
- Code signing and notarization on every platform.
