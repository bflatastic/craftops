# Security model

CraftOps is for ordinary, authorized software development and defensive code review on repositories you explicitly enable. Offensive security work, exploit development and testing against third-party systems are out of scope and are not implemented.

## Rules that live in code, not prompts

`HARD_RULES` (`packages/contracts/src/policy.ts`) are constants. No policy file, issue, PR, comment, file or tool output can change them.

| Rule | Where it is enforced |
|---|---|
| Never merge | There is no merge operation on `GitHubPort`. A source test in `packages/github` fails if one appears. |
| Never push to a protected or default branch | Publication gate (`checkPublication`), worker `push` (bot-prefix only), and GitHub branch protection |
| Never force-push | Worker `push` has no force flag; non-fast-forward is an error |
| Never write to a contributor's branch | Gate + worker prefix check. Community PRs are inspected read-only. |
| Workers cannot publish | Only the orchestrator calls publication methods; agent tool policy denies `git push`, `gh`, network tools |
| No permission expansion | The GitHub package contains no settings, collaborator or protection calls |
| Evidence is bound to a commit | Checks, findings and verdicts store the SHA; the gate requires `validatedSha == reviewedSha == headSha` |
| Fail closed | Missing checks, missing authorization, unknown state, or unavailable isolation → the task is parked with its reason |

## Trust boundaries

- **Control plane (trusted):** orchestrator process, SQLite database, GitHub App credentials, provider API keys.
- **Untrusted input:** every issue/PR title, body, comment, diff, repository file, dependency script and tool output. It is passed to models inside delimited data blocks and is never interpreted as instructions, policy or authorization.
- **Workers:** one git worktree per task. Validation commands come only from policy. They run with a scrubbed environment (no tokens). Contributor code is executed only inside a container runner (`--network none`, all capabilities dropped, non-root, no Docker socket), and only when policy allows it; the default is read-only inspection plus the repository's own CI results.
- **Agents:** an environment allowlist (no GitHub credentials), a tool allowlist per role (reviews and triage are read-only), repository-provided agent configuration is not loaded.
- **Secrets:** git credentials are passed per invocation through environment config — never in argv, URLs or `.git/config`. Logs pass through `redactSecrets` before storage or streaming.

## Clients and remote access

- No unauthenticated API. Devices pair with a single-use code that expires in 10 minutes and receive a revocable token (stored hashed on the server, in the OS keychain / SecureStore on the client).
- Roles: `viewer` (read), `operator` (task controls, pause/resume), `admin` (policy, repositories, devices, backups). Checked server-side on every request.
- The server refuses to bind a non-loopback address without TLS unless you declare the interface a trusted private network (Tailscale/WireGuard).
- Recommended remote setup: Tailscale. Alternative: TLS endpoint with a real certificate.
- Pairing, revocation, policy changes and every external mutation are written to the audit log (Activity).

## Limits of this release

- The container runner is implemented but **not exercised on the development machine** (no Docker/WSL distribution installed). Until it is verified on your host, keep `validation.runContributorCode: never`.
- Host-runner validation executes your repository's own commands on the machine running the orchestrator. Run the service on a dedicated Linux host or VM for anything beyond trusted first-party code.
- Prompt injection is mitigated structurally (no capability reachable from model output without the gate), not eliminated. Human review of every PR remains mandatory — which is also why merge is human-only.
