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
| `packages/github` | `GitHubPort` over a dedicated GitHub App; webhook verify + normalize | control plane (holds credentials) |
| `packages/agent-adapters` | `AgentAdapter` for Claude and Codex | boundary — runs untrusted-input models |
| `services/worker` | `WorkspacePort`: per-task worktrees, validation runner, redaction | boundary — touches untrusted code |
| `services/orchestrator` | Core + HTTP. The only writer of durable state. | control plane |
| `packages/test-fixtures` | Fake ports + demo seed. Powers demo mode and tests. | — |
| `packages/api-client` | Typed REST client and realtime store used by both apps | client |
| `packages/design-tokens` | Colors, type, spacing, `STATE_META` (state → label/icon/tone) | client |

## Task lifecycle

```
discovered → triaged → queued → planning → implementing → validating → reviewing ─┬─▶ draft_pr → waiting_ci → ready_for_merge → completed
                                                              ▲            │       │                                   (only after a human merge is observed)
                                                              └─ revising ◀┘ (bounded, default 2)
pr_review tasks:  queued → validating (read-only) → reviewing → ready_for_merge | changes_requested
side states:      waiting_dependency · waiting_scope_lock · rate_limited · paused · blocked · failed · cancelled · superseded · closed
```

- The legal edges live in `packages/contracts/src/task.ts` (`canTransition`). One store function performs every transition and writes the audit event in the same transaction.
- Each stage consumes exactly one **run**. A run is claimed in an `IMMEDIATE` SQLite transaction that re-checks slot limits and scope locks, so the concurrency limit is transactional, not advisory.
- Runs heartbeat. A run whose lease goes stale is marked `lease_lost`; its task stays in its stage and is re-dispatched. Results carry a **fencing token** and are discarded if the run was superseded.
- Scope locks (path prefixes) are held from first claim until the task leaves the pipeline — including while its draft PR awaits merge — so overlapping work waits instead of colliding. Worktree separation alone is not treated as conflict prevention: the actual changed files are checked after implementation.
- Publication is a control-plane step, never a worker capability: gate → record intent (`pending`, unique per task + head SHA) → push bot branch → find-or-create draft PR → record `done`. A crash anywhere in that sequence is reconciled on restart without a second PR.

## Scheduling rules

- Default **2** concurrent AI runs globally, counting triage and review. Per-repo and per-provider caps are optional. Deterministic validation has its own limit.
- Budgets (per task, daily, monthly) are enforced by the scheduler: at the cap, no new AI run starts.
- A rate-limited or unavailable provider backs off on its own; other providers and tasks continue.
- Models never schedule, poll, or read status. They are used for triage, implementation and review only.

## Realtime

- `GET /snapshot` is authoritative. The WebSocket sends `change` batches with a strictly increasing `seq`.
- A client that sees a gap discards its copy and refetches the snapshot. After a server restart every client resyncs.
- The device token travels in the first WebSocket frame, never in a URL.

## Demo mode

Demo mode is the same core, scheduler, gate and pipeline running on fake ports and seeded fictional data (`packages/test-fixtures`). It is the default; live mode requires explicit configuration and starts paused.

## Relation to OpenAI Symphony

Symphony's issue-driven orchestration (poll tracker → isolated per-issue workspace → agent run → hand-off states) informed the shape of the loop. CraftOps differs deliberately: durable SQLite state instead of in-memory tracking, GitHub issues **and** pull requests as sources, provider-independent adapters, an explicit publication gate with human-only merge, transactional concurrency with scope locks, and no prototype components reused.
