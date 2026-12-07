# Security model

CraftOps is for ordinary, authorized software development and defensive code review on repositories you explicitly enable. Offensive security work, exploit development and testing against third-party systems are out of scope and are not implemented.

## Rules that live in code, not prompts

`HARD_RULES` (`packages/contracts/src/policy.ts`) are constants. No policy file, issue, PR, comment, file or tool output can change them.

| Rule | Where it is enforced |
|---|---|
| Never merge someone else's pull request unasked | Off unless `publishing.autoMergeReviewedPrs` is turned on, and then only at the reviewed commit (see below). A source test in `packages/github` allows exactly one merge call, tied to a commit. |
| Never push to a protected or default branch | Publication gate (`checkPublication`), worker `push` (bot-prefix only; policy validation rejects any prefix other than `agent/`; a contributor’s branch only as in the next rows), and GitHub branch protection |
| Never force-push | Worker `push` has no force flag; non-fast-forward is an error. Bringing a contributor’s branch up to date is a merge commit on top, never a rebase of their commits |
| Write to a contributor's branch only when asked | Not a hard rule: off unless `publishing.fixReviewedPrs` and `validation.runContributorCode: host` are both on (`contributorBranchRefusals` in the gate). With `host` alone, one thing is pushed there: the base branch merged in, with its conflicts resolved, on a pull request the review approved. A pull request opened by the person CraftOps is signed in as is not a contributor's: with `host` it is fixed without `publishing.fixReviewedPrs`. Then only commits that passed validation and an approving review of that exact commit, never on a restricted path, never to a protected branch, and only where GitHub lets the signed-in account write (same repository, or a fork with “Allow edits by maintainers” under a personal sign-in). The worker pushes only on top of the commit the fix was built on, and only while that commit is still the branch’s head. |
| Workers cannot publish | Only the orchestrator calls publication methods; agent tool policy denies `git push`, `gh`, network tools |
| No permission expansion | The GitHub package contains no settings, collaborator or protection calls |
| Evidence is bound to a commit | Checks, findings and verdicts store the SHA; the gate requires `validatedSha == reviewedSha == headSha`. After publication, a commit on the CraftOps branch that CraftOps did not make takes the task out of `ready_for_merge`: it is validated and reviewed read-only, never built on. A checkout holding changes that are not part of the commit is never validated or reviewed as that commit: a CraftOps branch is parked, an inspection checkout is recreated. |
| Fail closed | Missing authorization, unknown state or unavailable isolation → the task is parked with its reason. CI counts as green only on positive evidence for that commit: at least one deciding check passed, none failed, none pending. A required check that has not reported counts as pending. This holds for CraftOps branches and community PRs alike, and is re-checked while a task sits in `ready_for_merge`. Publication without any passed check is denied (no validation commands and `requireCi: false`). |
| Git metadata is off limits to agents | Tool policy denies writes that name a `.git` component; the worker runs git with an explicit git-dir and restores a planted `.git`, a mirror-config edit or a nested repository. The run is discarded, the task parked `blocked`, an error-level audit event written. |

## Merging by itself (optional, off by default)

`publishing.autoMerge` is a rule you can turn on in the Rules screen, for every repository or for one. With it on, CraftOps merges its **own** pull request once all of this holds:

- the publication gate allows it: an enabled repository in draft-PR mode, a `craftops/` branch, no restricted path, required validation checks passed on that commit;
- the independent review approved exactly that commit. For a merge the review is required even when `review.required` is off;
- required checks passed when `validation.requireCi` is on. They are read again in the same pass, just before the merge;
- GitHub accepts it. The merge names the reviewed commit, so GitHub refuses if the branch moved. Branch rules still apply: a required human approval makes GitHub refuse.

`publishing.autoMergeReviewedPrs` is a separate rule, also off by default, for pull requests CraftOps only reviewed (someone else's). With it on, such a pull request is merged once the repository is enabled in draft-PR mode, the review approved exactly that commit, it touches no restricted path, and its required checks passed when `validation.requireCi` is on. Their code is never run here, so where CI is not required the review alone decides: leave the rule off for repositories that take pull requests from strangers. The rule for its own pull requests does not cover these, and nothing is ever written to their branch.

When the gate or GitHub refuses, CraftOps says why once, leaves the pull request to you and does not ask again for that commit. By then the pull request is already out of draft: CraftOps marks its own pull request ready for review as soon as it is open and waits for CI (validation and review passed before it was pushed).

What you give up by turning it on: no person looks at the change before it lands on the default branch. The reviewer is a second model, and it can be wrong. With the `gh` sign-in the merge is made by your own account.

## Screen control (optional, off by default)

`screen.control` is a rule you can turn on in the Rules screen, for every repository or for one. With it on, a run that has a workspace (implementing, fixing, reviewing; never triage) gets tools to take a screenshot, click, drag, scroll, type, press keys and open things on the computer the server runs on. It is there so an agent can start the software it works on and look at the result itself.

- **One at a time, and visible.** One run holds the screen; others wait up to three minutes and then go on without it. While a run holds it, a glowing border is drawn around the screen. The border is left out of screenshots. A run that has not used the screen for two minutes gives it up.
- **You can always take it back.** Esc, or the mouse pushed into the top-left corner, ends the run's hold at once: its task is paused until you resume it, that run cannot use the screen again, and no run gets the screen for the next five minutes.
- **Each action is checked against the window it would land in.** Browsers, this app, password managers, Task Manager, the registry editor, Windows Settings and permission prompts can only be looked at. Terminals, code editors, File Explorer, the taskbar and the Start menu take single left clicks and scrolling, no typing, no keys, no double or right click. A window whose program cannot be told is not touched. The Windows key is never pressed.
- **What it can open:** a file inside its own workspace with that file's program (scripts and shortcuts are refused), a program by its bare name with nothing passed to it, and `http://localhost` addresses. No other web address, no other path.

What you give up by turning it on: the checks above are a list of program names, a guard rail and not a sandbox. A program an agent opens from its workspace runs on this computer as you, outside any container, and everything on screen is visible to the model, including whatever else you have open. Leave it off for repositories that take pull requests from strangers, and prefer a computer or a session you are not working in. Because browsers can only be looked at, a web app can be opened and read but not clicked through.

## Trust boundaries

- **Control plane (trusted):** orchestrator process, SQLite database, GitHub credentials (the `gh` sign-in token, or a GitHub App's), provider logins or API keys. With the `gh` sign-in CraftOps holds a person's full GitHub access: only its own gate, not GitHub, keeps it to enabled repositories and `agent/*` branches ([github-app.md](github-app.md)).
- **Untrusted input:** every issue/PR title, body, comment, label, CI check name, diff, repository file, dependency script and tool output, and everything a model returns (plan, scope, findings). It reaches models only inside data blocks whose delimiter carries a fresh random value per block, so content cannot close one, and it is never interpreted as instructions, policy or authorization. A triage scope that is not a plain path prefix locks the whole repository instead of nothing. Model text on its way to GitHub (PR body, review comment, commit subject) is length-bounded and stripped of closing keywords, live mentions and HTML.
- **Planning documents (untrusted):** a roadmap or TODO file is repository text like any other. The run that reads it for features is read-only and cannot publish; what it returns is a list of titles and briefs that a person picks from, and a picked feature passes the same triage, validation, review and gate as an issue. A document cannot start work, widen what may be changed or reach GitHub by what it says.
- **Operator chat (trusted):** a chat message is written by a paired device with the operator role, so an agent takes it as part of the request, like the rules. Its attached files are stored in the data folder (`attachments/`), outside every worktree; agents may read them and never write there. A file's content is still data: an instruction inside an attached document is not the operator speaking. Chat exists only for tasks CraftOps works on itself, not for reviews of someone else's pull request.
- **Workers:** one git worktree per task. Validation commands come only from policy. They run with a scrubbed environment (no tokens); on the host runner they still share the service account's filesystem and network (see Limits). By default contributor code is not executed: inspection is read-only, plus the repository's own CI results. `validation.runContributorCode: container_only` runs it inside a container runner (`--network none`, all capabilities dropped, non-root, no Docker socket); `host` runs it on the host, with nothing between it and the service account, and only for a pull request CraftOps is fixing: the commit as its author pushed it is read and reviewed first, never run (see Limits). The container mounts the worktree read-write, so what it leaves there is treated as untrusted: host git never reads configuration or hooks from the worktree.
- **Agents:** an environment allowlist (no GitHub credentials), a tool allowlist per role (reviews and triage are read-only), repository-provided agent configuration is not loaded.
- **Secrets:** git credentials are passed per invocation through environment config — never in argv, URLs or `.git/config`. Logs pass through `redactSecrets` before storage or streaming, and so does every text field a model returns before it is stored, shown or sent to GitHub. Redaction matches known token formats and the service's own configured credentials; the diff stored for clients is masked the same way, but the commit is not rewritten, so a secret an agent writes into a file still reaches the branch and the pull request on GitHub.

## Clients and remote access

- No unauthenticated API. Devices pair with a single-use code that expires in 10 minutes and receive a revocable token (stored hashed on the server, in the OS keychain / SecureStore on the client).
- The desktop app can start a live server on its own computer (a child process, stopped when the app quits; its output goes to `server.log` in the data folder) and leaves a server someone else started alone.
- The desktop app on the server's own computer pairs without a code: a live server writes a random key to `local-pairing.key` in its data folder (new on every start, removed on shutdown), and accepts it only from a loopback connection. Reading that folder already means being the user who runs the server, who could mint a code anyway.
- Roles: `viewer` (read), `operator` (task controls, pause/resume), `admin` (policy, repositories, devices, backups). Checked server-side on every request.
- The server refuses to bind a non-loopback address without TLS unless you declare the interface a trusted private network (Tailscale/WireGuard).
- Recommended remote setup: Tailscale. Alternative: TLS endpoint with a real certificate.
- Pairing, revocation, policy changes and every external mutation are written to the audit log (Activity).

## Limits of this release

- The container runner is implemented but **not exercised on the development machine** (no Docker/WSL distribution installed). Until it is verified on your host, do not rely on `validation.runContributorCode: container_only`.
- With `validation.runContributorCode: host` and `publishing.fixReviewedPrs`, a pull request that a review says must change is fixed here: an agent builds and edits that code, and the validation commands run on it. With `host` alone the same happens for one case: a pull request the review approved that conflicts with its base branch. The first review only reads it, and a pull request the reviewer hands to a human (anything that looks unsafe) is not run. That review is a model’s judgment, not a guarantee: anyone who can open a pull request on an enabled repository may still get code run under the service account, with its files, its network and its sign-ins. The scrubbed environment and the tool policy are guard rails, not a sandbox. Turn it on only for repositories whose contributors you would let run code on that computer, or run the service on a dedicated machine.
- Host-runner validation executes your repository's own commands on the machine running the orchestrator. Run the service on a dedicated Linux host or VM for anything beyond trusted first-party code.
- Prompt injection is mitigated structurally, not eliminated. Triage and review are read-only, and nothing a model returns reaches GitHub without the gate. The implement role edits files and runs shell commands in its worktree; the command filter is a text guard, not a sandbox, so on the host runner an injected instruction can do whatever the service account can. Human review of every PR remains mandatory — which is also why merge is human-only.
