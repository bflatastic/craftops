# CraftOps — engineering report

Status as of 2026-12-05, branch `dev`. Everything below was measured on one Windows 11 x64 machine. Where something was not run, it says so.

## What you can do right now

```sh
pnpm install
pnpm demo            # orchestrator in demo mode, http://127.0.0.1:7420
pnpm dev:desktop     # second terminal, http://localhost:1420 → Try the demo → Connect to the demo
pnpm check           # tests + typecheck + lint
```

Native desktop window: `pnpm --filter @craftops/desktop tauri dev` (needs Rust). Installers: `node apps/desktop/scripts/build.mjs` — see [desktop-build.md](desktop-build.md). Phone: [mobile-ios.md](mobile-ios.md). Live mode: [github-app.md](github-app.md), [providers.md](providers.md), [deployment.md](deployment.md).

## What is built

| Area | State |
|---|---|
| Orchestrator core | Durable task state machine, transactional claims with fencing tokens and leases, crash recovery, idempotent publication, change feed with resync, policy versions, budgets, backup/restore. SQLite (WAL) through `node:sqlite`. |
| Scheduler | Pure `planDispatch`: two agent slots by default, scope locks by path prefix, dependencies, per-task/daily/monthly budgets, provider backoff, mutual-wait detection. Every waiting task carries its cause. |
| Policy | Typed YAML, global plus per-repository override, validated server-side, versioned. Fail-closed publication gate, re-checked immediately before each push, PR and comment. |
| GitHub | The `gh` sign-in (default) or a dedicated GitHub App, through Octokit behind a port whose one merge operation is off unless the rules turn it on. Webhook signature check, reconciliation, required checks and rulesets. |
| Agents | Claude Agent SDK (implement, triage) and Codex SDK (independent review) behind one adapter interface, with a tool policy, limits and failure classification. |
| Worker | Isolated worktrees on `agent/…` branches, hardened host git, validation commands, optional container isolation, secret redaction. |
| HTTP | Fastify REST + WebSocket, device pairing with single-use codes, hashed revocable tokens, roles, rate limiting, TLS or trusted-private-network rule, Expo push notifier. |
| Desktop | Tauri v2 + React 19 + Base UI + Tailwind. Overview, Tasks (virtualized table and board, saved views, bulk actions), task detail (timeline, live logs, diff, checks, findings), Pull Requests, Agents, Repositories, Activity, Usage, Rules (form and raw YAML), Settings, pairing and setup. Command palette, shortcuts, context menus, tray, notifications, autostart, updater wiring. App-drawn title bar on Windows and Linux (macOS keeps its native one). Figtree, `#5E6AD2` accent, faint top-down lighting, 100–160ms motion. |
| Mobile | Expo SDK 58, expo-router. Overview, Tasks, Activity, Settings, task detail, pairing, offline snapshot cache, push registration and preferences. |
| Demo mode | The same core on fake ports with a seeded fictional workspace and a scripted timeline. Controls act on real server state. |

## Verification — what was actually run

| Check | Result |
|---|---|
| `pnpm vitest run` | 47 files, **683 tests, all pass** (no network, no credentials; temp SQLite files and real temp git repositories) |
| `pnpm typecheck` | 12 of 12 projects pass |
| `pnpm lint` (oxlint) | exit 0, no warnings |
| Server bundle (`esbuild`) | Builds and runs (3.5 MB single file) |
| Desktop frontend build | Passes; main chunk 540 kB (172 kB gzip), screens code-split |
| Tauri, Windows x64 | `cargo check`, clippy and tests pass; NSIS installer 3.28 MiB and MSI 4.41 MiB produced, **unsigned** |
| Mobile | Typecheck, tests, `expo-doctor` 20/20, iOS and Android JS export |
| Demo in the browser | Paired with the demo code; Overview, Tasks, task detail, Pull Requests and Activity render live data; pause stops both agents and resume re-dispatches them; a revoked/unknown token returns the app to pairing |
| Refusals | Live mode without configuration and a non-loopback bind without TLS both refuse to start |

Acceptance criteria from the brief, and where each is covered:

- Two disjoint tasks progress concurrently within budget; overlapping tasks wait — `scheduling.test.ts`, visible in the demo.
- A restarted service recovers without duplicate execution or publication — `recovery.test.ts`.
- Review results bind to the actual commit; a new push invalidates them — `pipeline.test.ts`, `reconcile.test.ts`.
- No direct commits to protected branches, and no merge unless `publishing.autoMerge` is turned on (added after the first report; off by default) — gate tests in `packages/policy`.
- Desktop and mobile read the same snapshot and change feed through one shared client — `packages/api-client` tests; desktop checked live, mobile by tests only.
- A user can explore with no credentials — demo mode.

## Not verified

- **No real GitHub, no real provider, no container runtime.** Everything ran against fakes. `live.ts` is typechecked only. Docker is not installed on the build machine, so container isolation is tested as an argument list.
- **Mobile was never run on a device or simulator.** No iOS build, no TestFlight, no real push delivery.
- **Tauri on macOS, Linux and Windows ARM64** was not built. The native window was not re-inspected after the last UI fix pass; those fixes were checked in the browser.
- **Git hardening** was measured on Git for Windows 2.44 only.
- **Performance** has no measurements beyond bundle and installer size.
- The last core fix pass was verified by its tests and the demo, not by a second independent review.

## Independent reviews

Two reviews were run by agents that did not write the code.

**Safety and correctness** ([REVIEW-FINDINGS.md](REVIEW-FINDINGS.md)): 1 critical, 6 high, 7 medium, 9 low. All are fixed, each with a regression test:

- C1 — host git trusted whatever `.git` an agent left in its checkout. Git now runs with an explicit git-dir and hardened config; a planted `.git`, an edited mirror config or a nested repository is restored and parks the task.
- H1/H2 — "ready for merge review" now needs positive CI evidence for the head commit and is taken back when it changes.
- H3 — commits CraftOps did not make on its own branch are re-validated and re-reviewed read-only, never built on.
- H4/H5 — "Fixes #N" counts only from a maintainer's open PR; eligibility is re-decided on every pass.
- H6 — Codex spend is priced from list prices (`CRAFTOPS_CODEX_PRICES` overrides them); an unknown model is charged at a deliberately high fallback.
- M1–M7, L1–L9 — gate re-checked at publish time, untrusted text delimited in prompts, model output redacted before storage and neutralised before GitHub, usage of cancelled runs charged, and smaller items.

A regression introduced by that pass was caught in the demo and fixed: a ready task whose check re-ran was sent back through the queue and re-implemented. It now returns to "Waiting for CI".

**UX** ([QA-CHECKLIST.md](../design-system/craftops/QA-CHECKLIST.md)): 0 blocker, 8 major, 26 minor, 14 polish. All majors and most minors are fixed on both clients. Open: the task detail pane refetches the policy each time it opens.

## Security model in one paragraph

The control plane is deterministic code; models never decide what is published. Agents work in an isolated worktree with a filtered environment and a tool policy. Publication goes through one gate that fails closed and can only push `agent/…` branches and open draft PRs. Community PR code is not executed on the host. Clients hold a revocable per-device token (OS keychain on desktop, SecureStore on iOS); provider and GitHub credentials stay on the server. Details and the list of what is a guard rail rather than a boundary: [security.md](security.md).

## Known limitations

- The implement role's shell filter is text matching, not a sandbox. The git-dir hardening and mirror-config check are what stop its effects; use container isolation for untrusted repositories.
- The diff shown in the apps masks credentials, but the commit is not rewritten and publication is not refused when a diff matches a secret pattern.
- A cancelled run's slot is released after 8 seconds even if its process is still exiting.
- A repository whose validation leaves untracked, non-ignored files is parked by the clean-tree check.
- Mutual scope-wait detection is pairwise.
- Codex `maxTurns` is not enforced (the SDK has no option); its cost cap is checked at turn end and one turn can overshoot.
- Service git ignores system and user git config, so proxies, custom CAs and SSH remotes do not apply.
- Migration 2 rebuilds the tasks table on first start of an existing database. Back up first (`backup` command).
- In demo mode the simulated GitHub is in memory: after a restart on an existing demo database some ready tasks wait for CI again until the script replays.
- The app-drawn title bar was checked on Windows 11 only. Its maximize button does not show the Windows 11 snap-layout flyout on hover (Win+Z and Win+arrows still work). Linux is unbuilt, so resizing an undecorated window there is unverified.
- No `craftops://` deep links. No GitHub Actions workflows, by decision; the planned matrix is in [desktop-build.md](desktop-build.md).

## Before going live

1. Sign in on the server's computer: `gh auth login`, `claude`, `codex login`. For a shared server use a GitHub App and API keys instead ([github-app.md](github-app.md), [providers.md](providers.md)).
2. Check the Codex list prices in `packages/agent-adapters/src/codex.ts` are current, or set `CRAFTOPS_CODEX_PRICES` (costs are estimates on CLI logins either way).
3. Start in live mode: repositories start disabled, read-only and on "You pick", so nothing runs until you start a task.
4. Run one repository in read-only mode and read the eligible-task preview before switching it to draft PR mode.
5. Install Docker and enable container isolation if any repository runs code you do not fully trust.
6. Sign the installers and generate the updater key pair ([desktop-build.md](desktop-build.md)).
7. Build the iOS app with EAS under your Apple Developer account ([mobile-ios.md](mobile-ios.md)).
