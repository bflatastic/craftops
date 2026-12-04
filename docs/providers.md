# AI providers

CraftOps runs agents through two adapters in `packages/agent-adapters`: **Claude** (the Claude Agent SDK) and
**Codex** (the OpenAI Codex SDK). Both drive the provider's own CLI, which ships inside the SDK package, so the
server does not need a separate CLI install.

## Authentication for unattended use

The server authenticates with **API keys set in its own environment**. Nothing is read from a browser session or
an interactive login.

| Provider | Environment variable | Where the key comes from |
|---|---|---|
| Claude | `ANTHROPIC_API_KEY` | An API key from the Anthropic Console |
| Codex | `CODEX_API_KEY`, or `OPENAI_API_KEY` if that is not set | An API key from the OpenAI platform |

Set them in the service's environment (systemd unit, container secret, `.env` that is not committed), then check
the setup checklist: each adapter reports whether its key is present without spending tokens.

Things to know:

- **Consumer chat subscriptions may not cover this.** A personal ChatGPT or Claude subscription is a different
  product from metered API access, and its terms may not allow automated or unattended use. CraftOps does not
  decide this for you: before you run it, check each provider's current terms of service and billing pages and make
  sure the account you use is one that permits, and bills for, automated API usage.
- **No silent fallback to a personal login.** If the key is missing or empty, the adapter fails the run with an
  `auth` error instead of starting the CLI. This is deliberate: the CLIs would otherwise use whatever login is
  stored in the service user's home directory (`~/.claude`, `~/.codex`).
- **A rejected key fails the run** as `auth`; an unpaid or exhausted account is reported as `quota`. Rate limits
  and overload are reported as `rate_limit`, with the provider's retry delay when it gives one. The CLIs retry
  transient errors themselves first, so a `rate_limit` failure means those retries were already used up.
- Keys are never logged. The adapters mask the key in log lines, tool summaries and error details.
- Codex keeps its session files under `CODEX_HOME` (default `~/.codex`); set `CODEX_HOME` to move them. Claude
  keeps sessions under `~/.claude`. Sessions are what lets a revision continue the implementer's earlier run.

## Models and reasoning effort

Models are policy, not code. Each role has an entry under `models` in the policy (global, or per repository):

```yaml
models:
  triage:           { provider: claude, model: claude-haiku-5-5 }
  implement:        { provider: claude, model: claude-sonnet-5-5 }
  implementComplex: { provider: claude, model: claude-opus-5-5 }
  review:           { provider: codex, model: default, reasoningEffort: medium }
  reviewComplex:    { provider: codex, model: default, reasoningEffort: high }
  allowComplexEscalation: false
```

- `provider` is `claude` or `codex`.
- `model` is passed to the provider unchanged. Model ids change over time: set the ids your account has access to
  when you set the server up, and update them here when the provider retires one.
- `model: default` means "do not name a model": the provider CLI picks its own default. This works for both
  providers. Note that the default can change when the SDK packages are updated.
- `reasoningEffort` is optional: `low`, `medium` or `high`. It maps to the Claude SDK's `effort` and to Codex's
  `modelReasoningEffort`. Leave it out to use the model's default.
- Turn, time and cost limits for a run come from `budgets` (`perRunTurns`, `perRunMinutes`, `perTaskUsd`).
  Codex has no turn limit option, so only the time limit bounds a Codex run.

## How cost is measured

| | Claude | Codex |
|---|---|---|
| Tokens | Reported by the provider, summed over every model the run used | Reported by the provider per turn |
| Cost | **Reported**: the CLI's own total for the run (`estimated: false`) | **Estimated**: tokens × your price table (`estimated: true`) |
| Cost limit | Passed to the CLI (`maxBudgetUsd`), which stops the run; reported as a `budget` failure | Cost is known only when the turn ends, so it cannot stop a turn in progress |

Claude's figure is the CLI's own calculation from list prices. It is an estimate of the bill, not an invoice;
reconcile against the Anthropic Console.

Codex reports token counts only, so CraftOps multiplies them by a price table you supply to the Codex adapter
(`prices`), in USD per million tokens, keyed by the same model id you use in policy:

```ts
createCodexAdapter({
  prices: {
    default: { inputPerMTok: 0, outputPerMTok: 0, cachedInputPerMTok: 0 }, // fill in your provider's current prices
  },
});
```

- Cached input tokens are billed at `cachedInputPerMTok` when it is set, otherwise at `inputPerMTok`. Reasoning
  tokens are part of the output tokens.
- A model with **no entry costs 0** in the ledger, still marked as estimated. Budgets cannot protect you from spend
  they cannot see: add an entry for every Codex model you configure, including `default`.
- Prices are not shipped with CraftOps because they change. Take them from the provider's pricing page.

## What a run can touch

Both adapters start the provider CLI with an allowlisted environment (`PATH`, home and temp directories, locale,
and that provider's key). GitHub tokens and every other secret of the service stay out of the agent's reach.

| Run | Claude | Codex |
|---|---|---|
| Triage (no workspace) | No tools; empty temporary directory | Read-only sandbox, no network; empty temporary directory |
| Review (read-only) | `Read`, `Grep`, `Glob` inside the workspace | Read-only sandbox, no network, no web search |
| Implement | Adds `Edit`, `Write`, `Bash`, each call checked by `checkToolUse` | Workspace-write sandbox, no network, no web search |

Configuration from the checkout is not loaded: no `CLAUDE.md`, settings, hooks, plugins or MCP servers for Claude;
no `AGENTS.md` for Codex. The orchestrator's instructions are the only system prompt.

For Claude, `checkToolUse` denies `git push`/`remote`/`config`/`credential` and every git command that talks to a
remote, `gh`, `curl`, `wget`, `ssh`, `scp`, `nc`, `sudo`, package publishing, and any path outside the workspace.
It is a deny list over command text: a strong guard rail, not a sandbox. Code from people you do not trust belongs
in the container runner (see the validation settings), and nothing an agent produces is published without the
publication gate and a human merge.

After a timeout or cancellation the Claude CLI can take a few seconds to exit (the SDK shuts it down gracefully).
