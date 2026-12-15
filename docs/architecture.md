# Architecture

CraftOps is one long-running service (the **orchestrator**) plus thin clients. The service is the single source of truth; closing the desktop or mobile app never stops a job.

```
 GitHub ──webhooks──▶ ┌───────────────────────── orchestrator (trusted control plane) ─────────────────────────┐
        ◀─narrow API─ │  http/      REST + WebSocket, device auth, pairing, push                               │
                      │  core/      SQLite (WAL) · state machine · scheduler loop · pipeline · reconcile       │
                      │  policy     eligibility + publication gate (pure)      scheduler  planDispatch (pure)  │
                      └───────┬───────────────────────────┬───────────────────────────────┬────────────────────┘
                              │ GitHubPort                │ AgentAdapter                  │ WorkspacePort
                       packages/github            packages/agent-adapters           services/worker
                       (GitHub App, Octokit)      (Claude Agent SDK, Codex SDK)     (git worktrees, isolated validation)

 desktop (Tauri + React)  ─┐
 mobile  (Expo / RN)      ─┴─▶ packages/api-client ─▶ REST snapshot + WebSocket change feed
```

## Packages

| Package | Role | Trust |
|---|---|---|
| `packages/contracts` | Zod schemas, task state machine, REST/WS contract, port interfaces | shared |
| `packages/scheduler` | `planDispatch` — pure, deterministic dispatch planning. No LLM. | control plane |
| `packages/policy` | Policy YAML parse/merge, eligibility, **publication gate** | control plane |
| `packages/github` | `GitHubPort` over the `gh` sign-in or a dedicated GitHub App; webhook verify + normalize | control plane (holds credentials) |
| `packages/agent-adapters` | `AgentAdapter` for Claude and Codex; the Claude accounts runs are spread over (`claude-accounts.ts`); `ScreenPort`, the screen of the server's computer lent to one run at a time (`screen.ts`, with a small Windows helper it compiles as it starts) | boundary — runs untrusted-input models |
| `services/worker` | `WorkspacePort`: per-task worktrees, validation runner, redaction | boundary — touches untrusted code |
| `services/orchestrator` | Core + HTTP. The only writer of durable state. | control plane |
| `packages/test-fixtures` | Fake ports + demo seed. Powers demo mode and tests. | — |
| `packages/api-client` | Typed REST client and realtime store used by both apps | client |
| `packages/design-tokens` | Colors, type, spacing, `STATE_META` (state → label/icon/tone) | client |

## Task lifecycle

```
discovered → triaged → queued → planning → implementing → validating → reviewing ─┬─▶ draft_pr → waiting_ci → ready_for_merge → completed
                                                              ▲            │       │                                   (only after the merge)
                                                              └─ revising ◀┘ (bounded, default 2)
pr_review tasks:  queued → validating (read-only) → reviewing → waiting_ci → ready_for_merge | changes_requested
                  (waiting_ci only when the rules require CI; a failed required check is fixed like a review finding where the rules allow it, otherwise the task stays there and the comment names the check)
                  with publishing.fixReviewedPrs: reviewing → revising → validating → reviewing, then the fix is pushed on top of
                  the author's commits (bounded by review.maxRevisions; given up → reviewed once more as it is, changes_requested; a retry of the operator's own starts the rounds over)
roadmap tasks:    discovered → closed   (one read-only run reads the planning documents; every entry it finds becomes a feature task)
feature tasks:    the first line, from discovered; started by a person only
side states:      waiting_dependency · waiting_scope_lock · rate_limited · paused · blocked · waiting_reporter · set_aside · failed · cancelled · superseded · closed
```

- Roadmap tasks run the read-only `plan` role. A document scan (`POST /repos/:id/roadmap`) can link a feature to an open issue. CraftOps tracks that issue through the feature and adds its closing reference to the resulting PR. A reference comparison (`POST /repos/:id/compare`) requires real searches and matching public citations. It cannot assign issues. Both scans use the open issue and PR index for duplicate detection without loading each PR diff or head.
- A repository admin can set `parity` through `PATCH /repos/:id` with a public product, optional focus, open gap target and automatic start preference. The scheduler stores discovered workflow areas and progress in `parityStatus`. It replenishes the backlog one pass at a time while the repo is healthy, live, enabled, under target and allowed to use the web. The rolling daily limit survives restarts. Removing the setting cancels the scheduled scan and preserves existing features.
- Document scans and one-time comparisons produce proposals for a person to start. Scheduled proposals can enter the regular pipeline automatically only with explicit opt-in on an automatic repository that permits draft PRs. They receive low priority. The normal stages include triage, implementation, validation, review and publication. A completed feature represents a merged pull request.
- The legal edges live in `packages/contracts/src/task.ts` (`canTransition`). One store function performs every transition and writes the audit event in the same transaction.
- Before each scheduler pass the engine reads the free space on the drive with the worktrees (`watchDisk`). The scheduler starts a run only while `DISK_PER_RUN_BYTES` (5 GB) are free for every run in progress and one more. When that fails, `WorkspacePort.reclaim` runs `git clean -X` in the worktrees of idle tasks, at most every ten minutes; those tasks are marked busy meanwhile so no run starts in a worktree that is being cleaned. The same cleaning runs once for a task that comes to rest in `waiting_ci`, `ready_for_merge`, `changes_requested`, `blocked` or `failed`, and after a restart once for every task resting then. A task in a terminal state has its whole worktree removed (`removeWorkspace`). With `storage.locations` (global rules only) a worktree may be in `<location>/worktrees/<task id>` as well: `prepare` makes a new one where the most space is free and records its path with the task's state file; one on a drive with less than 50 GB free is made again in a location with at least twice the room when its checkout holds nothing its branch or commit does not (`movable`). The free space the scheduler sees is that of the roomiest location.
- `prepare` takes a branch over from another worktree of ours that still holds it: that worktree was left by a task that is gone (deleted, then found again under a new id), and git would refuse the checkout.
- Each stage consumes exactly one **run**. A run is claimed in an `IMMEDIATE` SQLite transaction that re-checks slot limits and scope locks, so the concurrency limit is transactional, not advisory. A stopped run keeps its slot until its worker process has exited, or for 8 seconds at most.
- Runs heartbeat. A run whose lease goes stale is marked `lease_lost`; its task stays in its stage and is re-dispatched. A silent worker costs the task one of its attempts. A restart of the service does not: every run that was working then is picked up again, however often the app is closed. Results carry a **fencing token** and are discarded if the run was superseded.
- `concurrency.shareFiles` defaults to true. The scheduler prefers separate file paths within a priority group and fills remaining slots with overlapping tasks. Coarse file locks cover active writes, including worker exit grace. A revision reacquires the necessary locks. With sharing off, full path-prefix locks persist through merge or closure. Changes outside the initial scope are checked after implementation.
- Claude's command hooks queue heavy builds under `concurrency.builds`. For ceilings above two, admission also considers CPU load, core count and free memory. The queue samples pressure again while waiting. Codex has no blocking command hook. The engine counts each such writer alongside the Claude build capacity when splitting Cargo compiler jobs.
- The adapter, subscription retries and outer watchdog share a monotonic run clock. Local queue waits earn up to `min(perRunMinutes, 60)` extra minutes in total. Cancellations remain immediate. Finished and failed run events record actual wait time in `buildWaitMs`, including time beyond the credit limit.
- Two tasks that each wait for files the other holds are detected (pairwise): the lower-priority one is parked `blocked` with both named.
- Publication is a control-plane step, never a worker capability: gate → record intent (unique per task + head SHA) → push bot branch → find-or-create draft PR by branch → record `done`. A crash anywhere in that sequence leaves the task in `reviewing`; it runs again and finds the branch or the PR that already exists, so there is no second PR. Review comments record a `pending` intent that is replayed at startup and on resume, and the comment is found by its marker before posting, so there is no second comment either. A later review of the same pull request updates that comment where it is, unless a person has written below it since: then it is posted as a new comment below theirs, and that one is kept up to date from there on. Before the first one is created, a comment the account itself wrote after the head commit (its owner, or another tool of theirs) counts as the answer to that commit: nothing is posted.
- A check that fails on a reviewed pull request whose commit the review approved is acted on once its other checks have finished, once per set of failed checks (`resolveFailedCi`, `ci_failed` note), right after its CI was read. Where `mayFix` allows it (what the pull request itself changes does not decide: restricted paths are checked on the fix's own commits, `fixPaths`) the task goes to the fixer (`revising`, counted against `review.maxRevisions`), which is given the failed checks and the end of the log of up to three of them (`GitHubPort.getCheckLog`); its commit is validated, reviewed and pushed like any fix. Otherwise the one comment on the pull request is written again with the checks named, and once more without them when they stop failing.
- `blocked` is for what a decision of the user's unblocks. Two parked states ask nothing of them (`PARKED_STATES`; like `blocked` they release locks and can be retried): `set_aside` for an issue triage turned down, and `waiting_reporter` for one whose reporter was asked for what is missing. The triage and implement outputs carry `askReporter`, the comment to post; `questionFor` decides whether it may be put (rule on, a person other than this account, fewer than `MAX_QUESTIONS` asked), the intent is an `ask_reporter` publication, and `askReporter` posts it through the gate. Reconciliation posts what could not be posted and sends the task back to `queued` when a person comments after the question (`reporterAnswers`); issue prompts carry the issue's comments, so the next run reads the answer. A task without a scope is triaged again from `queued`.
- A merged pull request's branch is deleted when `publishing.deleteMergedBranches` is on (`deleteMergedBranch`): the intent is recorded as a `delete_branch` publication when CraftOps merges (`autoMerge`) or sees its own pull request merged (`reconcile`), and carried out through the gate at the end of that repository's pass. A refusal is recorded once; a failure that may pass is tried again.
- A pull request in `waiting_ci` or `ready_for_merge` is asked about on GitHub every five minutes (`checkConflict`), and at once when GitHub refuses its merge (`autoMerge`): `mergeable: false` means its base branch moved on and the two conflict (`resolveConflict`). The bot's own goes back to the implementer (`revising`, not counted against `review.maxRevisions`: `revise` with `exhausted: null`) with the base branch merged into the checkout and the conflicted files named; the merge is committed with the resolution and pushed as a plain fast-forward. A head someone else pushed, or an agent that says it cannot bring the branch up to date, parks it `blocked` (“Not merged by CraftOps …”). A reviewed pull request goes back to `queued` and is reviewed again: an approval sends it to the fixer for the conflict alone (`PublicationRequest.upToDate`, no `publishing.fixReviewedPrs` needed), anything else asks its author. When the fixer gives up, the pull request ends in `ready_for_merge` with the refused merge as its reason. Each commit is acted on once (`conflict` note, which a review that itself sees the conflict also sets).
- A reviewed pull request is reviewed again when its head moves, and when its author answers a review that asked for changes with a comment and no commit (`reviewAnswers`): the new review is given the discussion, so it reads the answer. Only the author's own comments on the pull request count, written after the review; all waiting pull requests are looked at once after a start, then those that changed on GitHub.
- The bot's own pull request is opened as a draft and marked ready for review on the next pass, while it waits for CI (`markReady`): checks that skip drafts would never report on it.
- A closed issue or PR that is reopened is admitted again as a new task (`…-r2`, issues on a new branch `…-r2`). Cancelled tasks and triage duplicates stay finished. An item that stops matching the rules is parked and continues by itself when it matches again.

## Scheduling rules

- Default **2** concurrent AI runs globally, counting triage and review. Per-repo and per-provider caps are optional. Deterministic validation has its own limit.
- Budgets (per task, daily, monthly) are enforced by the scheduler: at the cap, no new AI run starts. A run that is cancelled or loses its lease is still charged what its provider last reported. Codex cost is its tokens × list prices, which `CRAFTOPS_CODEX_PRICES` can override ([providers.md](providers.md)).
- Each provider waits on its own account and refusal deadlines. Explicit refusal hints are capped at one hour and task backoffs at `retries.backoffMaxSeconds`. A reading showing every account out holds that provider until its earliest account returns. A quota reset preserves unrelated rate limits. A configured, available `models.secondary` can take over in a fresh session. Other stages and providers continue.
- With the Claude Code login, Claude runs on **accounts** (`AccountsPort`, `packages/agent-adapters/src/claude-accounts.ts`): the computer's own login (`default`) and every folder under `<data dir>/claude-accounts/`, each a Claude Code configuration folder (`CLAUDE_CONFIG_DIR`) the CLI signed in to itself (`claude auth login`, started by `POST /accounts/sign-in`; the page it names is passed on as `signInUrl`, a code pasted on another device goes to its input). The adapter asks `pick()` for the first account that is signed in and not out. A run refused for quota, a rate limit or a failed sign-in marks its account out for the time the provider names and starts again on the next one, inside the same run and its one time limit; an overloaded service is nobody's fault and changes nothing. So the engine sees a refusal, and backs the provider off, only when no account is left. A session that is not kept under the login a run lands on is started afresh. Every five minutes, and at start, each account is asked who is signed in and what its plan has left (the Agent SDK's account and usage requests on a session that is never prompted: no tokens); the list goes out in the snapshot (`accounts`) and as an `accounts` change when it differs. A sign-in that answers for an account already registered is signed out again and says so.
- The scheduler selects models using account snapshots, configured effort and cached per-repository outcomes. Agents handle triage, roadmap discovery, implementation, revisions and independent review. Scheduling, polling and publication remain deterministic.

## Realtime

- `GET /snapshot` is authoritative. The WebSocket sends `change` batches with a strictly increasing `seq`.
- A client that sees a gap discards its copy and refetches the snapshot. After a server restart every client resyncs: `seq` restarts above every value the previous process issued, and a position from before the restart is answered with "refetch".
- The live log of a running task is kept in memory (last 500 lines) and saved with the task every 3 seconds while lines arrive, so it survives a reconnect and, up to the last save, a crash.
- The device token travels in the first WebSocket frame, never in a URL.
- The inbox is not stored on its own: it is the `task.transition` events into the states of `NOTICES` (`GET /events?notices=1`), the table the push notifier words its messages from. Each app keeps the time of the newest entry it has shown; what happened later counts as new.

## Demo mode

Demo mode is the same core, scheduler, gate and pipeline running on fake ports and seeded fictional data (`packages/test-fixtures`). It is the default; live mode requires explicit configuration. There a task runs only once someone starts it (`Task.startedAt`), unless its repository is set to start work by itself (`Repo.autoStart`); the scheduler holds everything else. The global pause is stored and survives restarts; the startup banner prints the actual state.

## Relation to OpenAI Symphony

Symphony's issue-driven orchestration (poll tracker → isolated per-issue workspace → agent run → hand-off states) informed the shape of the loop. CraftOps differs deliberately: durable SQLite state instead of in-memory tracking, GitHub issues **and** pull requests as sources, provider-independent adapters, an explicit publication gate with human-only merge, transactional concurrency with scope locks, and no prototype components reused.
