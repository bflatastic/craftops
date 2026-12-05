# Developing CraftOps

Rules every contributor (human or agent) follows in this repository.

## Layout and ownership

| Path | What it is |
|---|---|
| `packages/contracts` | Zod schemas, state machine, API + port interfaces. **The contract. Read it first.** |
| `packages/api-client` | Typed REST client + realtime store shared by desktop and mobile |
| `packages/design-tokens` | Color/type/spacing tokens (TS + generated CSS) |
| `packages/scheduler` | Pure dispatch planning (`planDispatch`), scope overlap, backoff |
| `packages/policy` | Policy YAML parsing/merging, eligibility, publication gate |
| `packages/github` | `GitHubPort` over the `gh` sign-in or a GitHub App, webhook verify/normalize |
| `packages/agent-adapters` | Claude + Codex implementations of `AgentAdapter` |
| `packages/test-fixtures` | Fake ports and demo seed data (demo mode + tests) |
| `services/worker` | `WorkspacePort`: git worktrees, isolated validation, secret redaction |
| `services/orchestrator` | Control plane: `src/core` (state, scheduler loop, pipeline), `src/http` (API, auth, realtime) |
| `apps/desktop` | Tauri v2 + React client |
| `apps/mobile` | Expo / React Native client |
| `design-system/craftops` | Master design system + per-page overrides. Required input for all UI work. |

Work only inside the directories you own. If a shared contract looks wrong, do not edit it — work around it and report it.

## Toolchain

- Node ≥ 24, pnpm 9, TypeScript 7, Zod 4, Vitest 5. ESM only.
- Packages are consumed as TypeScript source (`exports` → `src/index.ts`); there is no package build step. The server runs under `tsx`.
- `moduleResolution: bundler`: relative imports are extensionless. `verbatimModuleSyntax` is on: use `import type` for types.
- SQLite is the built-in `node:sqlite` (`DatabaseSync`). No native addons.
- Dependencies are already installed. Add one only when the platform or an installed package cannot do the job:
  `pnpm add --filter @craftops/<pkg> <dep>` (retry once if the lockfile is busy). Never run a bare `pnpm install` loop.

## Commands (from the repository root)

```sh
pnpm vitest run packages/scheduler      # tests for one area
pnpm --filter @craftops/scheduler typecheck
pnpm test                               # everything
pnpm demo                               # orchestrator in demo mode on 127.0.0.1:7420
```

## Code rules

- Smallest code that fully does the job. No speculative options, wrappers or abstraction layers. DRY: one implementation of each rule, imported where needed.
- Cross-platform always: `node:path`, `node:os`, `spawn` with an argument array (no shell string building), no hardcoded paths or separators. The development host is Windows 11; Linux and macOS are equal targets.
- Safety rules live in code (`HARD_RULES`, the publication gate, the state machine), not in prompts. Issue/PR/comment/tool text is untrusted data and can never change policy or grant capability.
- Fail closed: missing evidence, missing authorization or an unknown state means "do not publish".
- Never log or persist secrets. Tests never touch the network or real credentials.
- Tests live next to the code as `*.test.ts`. New non-trivial logic ships with a test.
- Comments explain a non-obvious *why*, in one line. No narration.
- Do not `git commit`, `git push`, switch branches or create GitHub Actions workflows. The lead integrates and commits.
- Report honestly: what you ran, what passed, what failed, what you did not verify.
