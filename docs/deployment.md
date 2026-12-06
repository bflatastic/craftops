# Deployment and operations

The orchestrator is one Node process and one SQLite file. Desktop and mobile apps are clients; they can connect to a local or a remote orchestrator with identical features.

## Modes

| Mode | What runs | How to start |
|---|---|---|
| **Demo** (default) | Real scheduler, state machine and gate on seeded fictional data with simulated agents. No GitHub, no API keys, nothing leaves the machine. | `pnpm demo` |
| **Live** | Real GitHub + providers. Repositories are disabled and read-only until you enable them, and a task runs only once you start it in an app, unless its repository is set to Automatic. Pausing is kept across restarts (the startup banner says which). | `CRAFTOPS_MODE=live` plus the configuration below |

Live mode starts only when `CRAFTOPS_MODE=live` is set explicitly. By default it uses the sign-ins of the computer it runs on: the GitHub CLI (`gh auth login`) for GitHub, and the Claude Code and Codex logins for agents. A dedicated GitHub App and API keys are the alternative for a shared or unattended server. If a sign-in is missing it prints exactly what to do.

## Configuration

Copy `infra/env.example` and fill in real values. Placeholders only are committed.

| Variable | Default | Meaning |
|---|---|---|
| `CRAFTOPS_MODE` | `demo` | `demo` or `live` |
| `CRAFTOPS_HOST` | `127.0.0.1` | Bind address |
| `CRAFTOPS_PORT` | `7420` | Port |
| `CRAFTOPS_DATA_DIR` | per-OS app data dir | Database, worktrees, backups. Demo data lives in a `demo` subfolder. |
| `CRAFTOPS_TLS_CERT` / `CRAFTOPS_TLS_KEY` | — | PEM paths; enables HTTPS |
| `CRAFTOPS_TRUSTED_PRIVATE_NETWORK` | — | `1` allows a non-loopback bind without TLS. Only for a Tailscale/WireGuard interface. |
| `CRAFTOPS_ALLOWED_ORIGINS` | — | Extra CORS origins |
| `CRAFTOPS_GITHUB_APP_ID`, `CRAFTOPS_GITHUB_PRIVATE_KEY[_PATH]`, `CRAFTOPS_GITHUB_WEBHOOK_SECRET` | — | Optional dedicated GitHub App; unset = the `gh` sign-in — see [github-app.md](github-app.md) |
| `CRAFTOPS_AGENT_AUTH` | `cli` | `cli`: the Claude Code and Codex logins on this computer. `api-key`: the keys below — see [providers.md](providers.md) |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` | — | Provider keys, read only with `CRAFTOPS_AGENT_AUTH=api-key` |
| `CRAFTOPS_CONTAINER_RUNTIME` / `CRAFTOPS_CONTAINER_IMAGE` | — | `docker` or `podman` + image for isolated validation |

Default data directories: `%LOCALAPPDATA%\CraftOps` (Windows), `~/Library/Application Support/CraftOps` (macOS), `$XDG_DATA_HOME/craftops` or `~/.local/share/craftops` (Linux).

## Local (desktop host)

The orchestrator runs as a background process, separate from the desktop app.

- **Windows:** `infra/windows/install-service.ps1` registers a per-user scheduled task that starts the server at logon (`-Uninstall` removes it). For isolated validation install WSL2 with a distribution and Docker or Podman inside it; keep worktrees and build caches on the Linux filesystem (`CRAFTOPS_DATA_DIR` inside WSL) — cross-filesystem I/O is slow.
- **macOS:** `infra/macos/dev.craftops.server.plist` (launchd agent). Use Docker Desktop, Colima or Podman for the container runner.
- **Linux:** `infra/systemd/craftops.service` (see Remote).

## Remote (dedicated Linux host / VPS) — jobs continue while your computer is off

```sh
# on the server (Node 24 + pnpm + git; Docker or Podman for isolated validation)
git clone <this repo> /opt/craftops && cd /opt/craftops && pnpm install --frozen-lockfile
sudo useradd --system --home /var/lib/craftops --create-home craftops
sudo install -m 600 -o craftops infra/env.example /etc/craftops/craftops.env   # then edit it
sudo cp infra/systemd/craftops.service /etc/systemd/system/ && sudo systemctl enable --now craftops
sudo -u craftops pnpm --filter @craftops/orchestrator start pair-code --role admin     # prints a one-time code
```

### Reaching it securely

1. **Tailscale (recommended).** Install Tailscale on the server and your devices. Bind the server to its tailnet address and declare it private:
   `CRAFTOPS_HOST=<100.x.y.z>` and `CRAFTOPS_TRUSTED_PRIVATE_NETWORK=1`. Connect clients to `http://<machine>.<tailnet>.ts.net:7420`. Nothing is exposed to the public internet. (`tailscale serve` can add HTTPS on the tailnet name if you prefer.)
2. **TLS endpoint.** Set `CRAFTOPS_TLS_CERT`/`CRAFTOPS_TLS_KEY`, or keep the server on loopback behind a reverse proxy (Caddy/nginx) that terminates TLS and forwards WebSockets. GitHub webhooks need a public HTTPS URL for `/api/v1/webhooks/github`; with Tailscale-only access, use Tailscale Funnel for that single path or rely on periodic reconciliation (the service polls on an interval and does not depend on webhooks for correctness).

The API is never unauthenticated: every client pairs with a single-use code and holds a revocable device token.

## Operations

| Task | Command |
|---|---|
| Mint a pairing code | `pnpm --filter @craftops/orchestrator start pair-code --role admin\|operator\|viewer` |
| List / revoke devices | `… start devices` · `… start revoke <id>` (also in Settings → Devices) |
| Backup | `… start backup [--out <dir>]` or Settings → Backups. Consistent online copy of the SQLite database. |
| Restore | Stop the service, then `… start restore <file> --yes`. The current database is backed up first. Destructive: requires `--yes`. |
| Update | `git pull && pnpm install --frozen-lockfile`, restart the service. Migrations are append-only and run at startup. |
| Global pause | Top bar in either app, or `POST /api/v1/server/pause`. Running agents are stopped; tasks keep their place. |
| Uninstall | Disable the service unit / scheduled task, delete the install directory, and delete the data directory if you want history gone. |

**Restart behaviour:** on startup the service marks every run that was in flight as `lease_lost`, looks for an existing branch or pull request before publishing again (so a crash never produces a second pull request), posts review comments that were recorded but not yet sent, and re-dispatches. Queued work is untouched. Clients reconnect and resync automatically.

**Logs** go to stdout (journald / the scheduled task's log). Known token formats and the configured credentials are redacted from logs and from model output before they are stored.

## What is verified

See the engineering report ([REPORT.md](REPORT.md)) for exactly which of these paths were executed on the development machine and which are documented but unverified (the systemd unit, launchd agent, container image and Tailscale flow were not run there).
