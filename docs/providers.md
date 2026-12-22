# AI providers

CraftOps runs agents through two adapters in `packages/agent-adapters`: **Claude** (the Claude Agent SDK) and
**Codex** (the OpenAI Codex SDK). Both drive the provider's own CLI, which ships inside the SDK package, so the
server does not need a separate CLI install.

## Authentication

`CRAFTOPS_AGENT_AUTH` chooses how agents sign in. It is never guessed from what happens to be in the environment.

| Value | What is used | Setup |
|---|---|---|
| `cli` (default) | The logins the provider CLIs saved on this computer: Claude Code (`~/.claude`, or `CLAUDE_CONFIG_DIR`) and Codex (`~/.codex`, or `CODEX_HOME`) | Sign in once as the user that runs CraftOps: run `claude`, and `codex login`. Nothing to configure in CraftOps. |
| `api-key` | Metered keys from the server's environment: `ANTHROPIC_API_KEY` for Claude; `CODEX_API_KEY`, or `OPENAI_API_KEY` if that is not set, for Codex | Set the keys in the service's environment (systemd unit, container secret, `.env` that is not committed). |

The setup checklist reports each provider without spending tokens: under `cli`, whether a saved login was found
(on macOS it lives in the Keychain and cannot be checked before the first run); under `api-key`, whether a key is set.

Things to know:

- **`cli` runs on your subscription.** Usage counts against the plan limits of the account that is signed in, and
  the cost CraftOps shows is an estimate of what the API would have charged, not a bill. Whether a subscription may
  be used for automated runs is set by each provider's terms: check them for the account you use.
- **The two never mix.** Under `cli` no key is passed to the CLI, even if one is set in the environment, so a run
  can never be billed to a key by accident. Under `api-key` a missing key fails the run with an `auth` error instead
  of falling back to a saved login.
- **A rejected key or an expired login fails the run** as `auth`; an unpaid or exhausted account is reported as `quota`. Rate limits
  and overload are reported as `rate_limit`, with the provider's retry delay when it gives one. The CLIs retry
  transient errors themselves first, so a `rate_limit` failure means those retries were already used up.
- Keys are never logged. The adapters mask the key in log lines, tool summaries and error details.
- Codex keeps its session files under `CODEX_HOME` (default `~/.codex`); set `CODEX_HOME` to move them. Claude
  keeps sessions under `~/.claude`. Sessions are what lets a revision continue the implementer's earlier run.

## Models and reasoning effort

### Model settings and routing

Change models globally or for an individual repository in **Rules → Models**. The shipped settings apply to new installations and repositories without overrides.

```yaml
models:
  triage:           { provider: claude, model: claude-haiku-5-5, reasoningEffort: medium }
  plan:             { provider: codex, model: gpt-6.2-astra, reasoningEffort: high }
  implement:        { provider: claude, model: claude-opus-5-5, reasoningEffort: medium }
  implementComplex: { provider: claude, model: claude-opus-5-5, reasoningEffort: high }
  revise:           { provider: codex, model: gpt-6.2-astra, reasoningEffort: medium }
  review:           { provider: codex, model: gpt-6.2-sol, reasoningEffort: medium }
  reviewComplex:    { provider: codex, model: gpt-6.3-astra, reasoningEffort: high }
  trial:            { provider: codex, model: gpt-6.3-astra, reasoningEffort: medium }
  allowComplexEscalation: true
  adaptive: true
  reviewReservePercent: 20
  trialPercent: 10
review:
  escalateComplexReview: true
```

- `provider` is `claude` or `codex`.
- `model` is passed to the provider unchanged. Model ids change over time: set the ids your account has access to
  when you set the server up, and update them here when the provider retires one.
- `model: default` means "do not name a model": the provider CLI picks its own default. This works for both
  providers. Note that the default can change when the SDK packages are updated.
- Roadmap discovery uses `plan`. An implementation run can plan and write code in the same session.
- Large tasks use the complex model when escalation is enabled. Community PRs skip triage, so CraftOps uses GitHub's counts of changed files and lines. At least 20 files or 800 added and deleted lines trigger complex review.
- Codex prefers the ready account with the lowest maximum usage across current windows. Known usage takes priority over missing readings. Ties follow registration order.
- On Windows, a registered Codex login without a config.toml gets the unelevated Windows sandbox for each run. Existing configuration and the desktop login are left alone. A mid-run account switch starts a fresh thread with the same prompt, workspace and remaining time budget.
- Adaptive routing reads the active account's usage windows. At 90% usage it prefers a healthy alternate. A rate limit or exhaustion can move work sooner. A configured `secondary` gets first consideration for blocked work. Without subscription data, fixed assignments and explicit fallback apply.
- By default, at 70% Codex usage at most two background jobs can run there alongside reviews. At 80% new background jobs move to Claude or wait. Quota figures are snapshots, so running jobs can cross the threshold. Changing providers or models starts a fresh session. The checkout, checks and independent review requirements stay with the task.
- When quota is healthy, a stable sample of non-complex implementations runs on the trial model. Each task goes to one model. Set `trialPercent` to zero to disable the comparison. With adaptive routing off, the role assignments and any explicit secondary remain in effect.
- Every five minutes at most, the scheduler compares 14 days of results for each repository, separately for new implementations and revisions. Each model needs at least 20 reviewed commits. It considers first-review approval, successful runs, median duration and input plus output tokens per run. A model with a lower approval rate cannot win on speed. Task difficulty and timing can affect the comparison. The run start event records the routing reason when an assignment changes.
- `reasoningEffort` is optional: `low`, `medium` or `high`. It maps to the Claude SDK's `effort` and to Codex's
  `modelReasoningEffort`. Leave it out to use the model's default.
- Turn, time and cost limits for a run come from `budgets` (`perRunTurns`, `perRunMinutes`, `perTaskUsd`).

## Limits on a run

| Limit | Claude | Codex |
|---|---|---|
| Time | Enforced by CraftOps: the run is aborted at the deadline | Same |
| Turns | Passed to the CLI (`maxTurns`); reported as a `budget` failure | **Not enforced.** The Codex SDK has no turn limit option; only the time and cost limits bound a Codex run |
| Cost | Passed to the CLI (`maxBudgetUsd`), which stops the run; reported as a `budget` failure | Checked **when the turn ends**, because that is the only moment Codex reports tokens. A run over the limit is reported as a `budget` failure with its spend recorded, but the turn has already been paid for: one turn can overshoot the limit |

Because a Codex turn cannot be stopped on cost while it is running, keep `perRunMinutes` tight for Codex roles: the
time limit is what bounds a turn in progress.

## How cost is measured

| | Claude | Codex |
|---|---|---|
| Tokens | Reported by the provider, summed over every model the run used | Reported by the provider when the turn ends |
| Cost | **Reported**: the CLI's own total for the run (`estimated: false`) | **Estimated**: tokens × list prices (`estimated: true`) |

Claude's figure is the CLI's own calculation from list prices. It is an estimate of the bill, not an invoice;
reconcile against the Anthropic Console.

Codex reports token counts only, so CraftOps multiplies them by OpenAI's list prices (`CODEX_PRICES` in
`packages/agent-adapters/src/codex.ts`, read from the pricing page on 2026-12-06). The model id `default` is priced
as the model your Codex settings name (`model` in `~/.codex/config.toml`). To use other prices, supply a table in
the environment, in USD per million tokens, keyed by the same model id you use in policy; its entries win:

```sh
# placeholder numbers: copy the current prices from the provider's pricing page
CRAFTOPS_CODEX_PRICES='{"default":{"inputPerMTok":0.00,"outputPerMTok":0.00,"cachedInputPerMTok":0.00}}'
```

- Cached input tokens are billed at `cachedInputPerMTok` when it is set, otherwise at `inputPerMTok`. Reasoning
  tokens are part of the output tokens.
- A model with **no known price is charged at a fallback price** (`CODEX_FALLBACK_PRICE` in
  `packages/agent-adapters/src/codex.ts`: $20 per million input tokens, $80 per million output tokens, no cache
  discount). It is deliberately high and is not any model's real price: spend on an unpriced model is over-counted
  so the budget caps stop it early, and each such run logs one line saying the fallback was used. Add an entry for
  such a model to get realistic figures.
- The higher rates OpenAI charges for a request over 272k input tokens are not applied: a turn reports one sum
  over all its requests.
- A table that is not valid JSON in this shape stops the server at startup rather than being ignored.
- Prices change. When the shipped ones are out of date, take the current ones from the provider's pricing page.
- A provider's "try again in …" hint is honoured up to one hour; a longer one is capped and the original is logged.

## What a run can touch

Both adapters start the provider CLI with an allowlisted environment (`PATH`, home and temp directories, locale,
and that provider's key). GitHub tokens and every other secret of the service stay out of the agent's reach.

| Run | Claude | Codex |
|---|---|---|
| Triage (no workspace) | No tools; empty temporary directory | Read-only sandbox, no network; empty temporary directory |
| Review (read-only) | Claude Code with `Read`, `Grep`, `Glob` inside the workspace, the task-list tools (its own list of steps), `Agent` (subagents, with the same tools and the same checks) and `Skill` | Read-only sandbox, no network, no web search |
| Implement | Adds `Edit`, `Write`, `NotebookEdit`, `Bash`, each call checked by `checkToolUse` | Workspace-write sandbox, no network, no web search |

With the `screen.control` rule on, a Claude run that has a workspace also gets the screen tools (`mcp__screen__*`), served
by the orchestrator itself and checked action by action ([security.md](security.md#screen-control-optional-off-by-default)).
Codex runs do not get them: the Codex SDK takes no tools from the process that starts it.

With the `web.access` rule on, as it is unless you turn it off, a run that has a workspace can use the web ([security.md](security.md#web-access-on-by-default)):
a Claude run gets `WebSearch` and `WebFetch` (a page is opened by a subagent), a Codex run gets its web search. Shell commands that reach the network
stay refused, and the Codex sandbox stays without a network. Every run with a workspace is told which it is, so an
agent without the web asks for what it is missing instead of offering a setting that does not exist.

A Claude run that has a workspace is Claude Code itself: Claude Code's own instructions come first, then the
orchestrator's, which say that they win where the two disagree. It is started with:

- **The operator's setup**, from the Claude Code folder of the login the run uses: `CLAUDE.md`, settings, hooks,
  skills and plugins. Skill and plugin files can be read, never written. A role that names no model or effort of its
  own takes them from these settings. A run on a registered extra sign-in uses that sign-in's folder, which has no setup.
- **The checkout's setup** (`CLAUDE.md`, `.claude`, `.mcp.json` at any depth), only while it is exactly what the
  base branch has: the worker compares the working tree, ignored and uncommitted files included, with the commit the
  checkout left the base branch at. A pull request, or what an earlier run was talked into writing, therefore cannot
  hand a run instructions, hooks or skills. The run's log says when it was left out, and which files differ.
- **No MCP server** from either: what one can do cannot be checked call by call.

Every tool call still passes `checkToolUse`, a subagent's included. Triage has no workspace and stays a plain question
to the model. Codex loads no `AGENTS.md`.

For Claude, `checkToolUse` denies `git push`/`remote`/`config`/`credential`/`init`/`worktree` and every git command
that talks to a remote, `gh`, `curl`, `wget`, `ssh`, `scp`, `nc`, `sudo`, package publishing, any path outside the
workspace, and writing a `.git` entry at any depth (`Write`, `Edit`, and any Bash command that names one).
It is a deny list over command text: a strong guard rail, not a sandbox. Code from people you do not trust belongs
in the container runner (see the validation settings), and nothing an agent produces is published without the
publication gate and a merge (by a human, unless `publishing.autoMerge` is on).

The service does not rely on that guard rail for its own git commands. They never look for a repository inside the
checkout: git is pointed at the service's own mirror outside the worktree, with hooks, fsmonitor, ssh, `ext::`
transports, credential helpers, and the system and per-user git configuration switched off (so SSH remotes do not
work: use HTTPS). Before it commits, diffs or pushes, the service checks that the worktree's `.git` entry and the mirror's
configuration are exactly what it wrote, and that the checkout holds no nested repository. If not, it puts them
back (or removes the nested `.git`) and stops the task with `WorktreeTamperedError` instead of continuing. The
container runner mounts the worktree only, never the mirror.

After a timeout or cancellation the Claude CLI can take a few seconds to exit (the SDK shuts it down gracefully).
