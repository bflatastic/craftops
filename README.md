<p align="center">
  <img src="apps/desktop/src-tauri/icons/128x128@2x.png" width="112" alt="CraftOps app icon">
</p>

<h1 align="center">CraftOps</h1>

<p align="center">
  A self-hosted engineering operations service.<br>
  AI agents take on your GitHub issues and pull requests, build, validate and review the work, then hand you a pull request.
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#features">Features</a> ·
  <a href="#mobile">Mobile</a> ·
  <a href="#going-live">Going live</a> ·
  <a href="#documentation">Docs</a> ·
  <a href="#license">License</a>
</p>

![Overview](docs/screenshots/desktop-overview-dark.jpg)

## Why CraftOps

- **Service-owned.** Jobs run in the orchestrator. Close the desktop app or turn off your phone, and the work goes on.
- **Deterministic control plane.** Scheduling, limits, locks, budgets and publishing are plain code and SQLite. Models only triage, implement and review.
- **Safe by design.** A human merges unless you turn on merging. CraftOps pushes only to its own `agent/` branches, and to a contributor's branch only when you allow it. Evidence is tied to the commit it was produced on. See [security](docs/security.md).
- **Desktop and phone.** A Tauri desktop app (Windows, macOS, Linux) and a native Expo companion for iOS.

## Quick start

The demo needs no credentials. It requires Node 24+ and pnpm 9.

```sh
pnpm install
pnpm demo            # orchestrator in demo mode on http://127.0.0.1:7420
pnpm dev:desktop     # second terminal: desktop UI at http://localhost:1420
```

Open http://localhost:1420 and choose **Try the demo → Connect to the demo**.

- The demo runs the real scheduler, state machine and publication gate on fictional data with simulated agents.
- Nothing is sent to GitHub and no tokens are spent.
- Pause, resume, cancel, retry, reprioritize and rule edits act on real server state.

| Want | Do |
|---|---|
| The native desktop window | `pnpm --filter @craftops/desktop tauri dev` (needs Rust, see [desktop build](docs/desktop-build.md)) |
| The phone app | [docs/mobile-ios.md](docs/mobile-ios.md) |

## How it works

```
discovered → triaged → queued → planning → implementing → validating → reviewing → draft PR → waiting for CI → ready for merge review → completed
                                                              ▲              │
                                                              └── revising ◀─┘  (at most 2 loops by default)
```

| Step | What happens |
|---|---|
| **1. Discover** | Webhooks and periodic syncs list issues and PRs in the repositories you enabled. Issues need a trusted label by default (`eligibility.issuesNeedLabel`). |
| **2. Triage** | Each issue is checked first. Discussions and wishes with no concrete change are **set aside**. Issues missing key facts can ask the reporter (`publishing.askReporters`). |
| **3. Schedule** | A pure function decides what may start: slots, file locks, dependencies, budgets and provider backoff. Every waiting task says why. |
| **4. Implement** | Claude works in an isolated git worktree on an `agent/…` branch, following the rule files you write in **Rules**. |
| **5. Validate** | CraftOps runs your lint, typecheck, test and build commands on its own changes. |
| **6. Review** | An independent reviewer checks the diff, the surrounding code and the check results in a checkout of the commit. |
| **7. Publish** | If the gate passes, CraftOps pushes the branch and opens the pull request, then marks it ready so CI and review bots run. Otherwise the task is parked with the reasons. |
| **8. Merge** | CraftOps follows merges made on GitHub. With auto-merge on, it merges with a merge commit that keeps the original commits and authors. |

Architecture details: [docs/architecture.md](docs/architecture.md).

## Features

### Overview

Everything that needs you, in one place: blocked work, PRs ready to merge, what to pick next, agent slots, queue counts and what your Claude plan has left.

![Overview in light mode](docs/screenshots/desktop-overview-light.jpg)

### Workspace

A live diagram from the orchestrator through repositories down to tasks and their runs. Click a task to chat, check tests, inspect files or review the PR.

![Workspace](docs/screenshots/desktop-workspace-dark.jpg)

- Drag to pan, scroll or pinch to zoom, `0` to fit. Arrow keys move between cards and Enter opens one.
- **Focus task** opens a task's dependencies and run history. Amber links are confirmed blockers.
- Open it with **Workspace** or `g` `f`.

### Tasks and chat

Every task CraftOps works on has a chat. Write to the agent, attach photos or files, and watch each file it reads, command it runs and edit it makes as it happens.

![Task chat](docs/screenshots/desktop-task-chat-dark.jpg)

- A message sent while the agent works waits for the end of its turn. **Send now** interrupts the turn.
- Lists show every task's cause, so you always know why something is waiting.
- Switch between a table, a board and a workflow tree (`g` `w`) that shows agent handoffs, dependencies and runs.

![Workflow tree](docs/screenshots/desktop-tasks-tree-dark.jpg)

### Changes and review

Inspect the diff, checks and review findings for any task before it reaches GitHub.

![Task diff](docs/screenshots/desktop-task-diff-light.jpg)

### Pull requests

A review queue for everything waiting on you, with filters by repository, source and text.

![Pull request queue](docs/screenshots/desktop-pull-requests-dark.jpg)

- Press `j` or `k` in the inspector to move through the queue, `Esc` to close it.
- **Merged** shows every recorded merge and progress toward the daily goal of 100 distinct merges in 24 hours.
- Select **before ready** to find PRs merged on GitHub before CraftOps marked them ready.

![Merged pull requests](docs/screenshots/desktop-merged-dark.jpg)

### Agents, models and usage

See every running and recent run, which model did it and what it cost. Compare models per repository under **Usage → Model performance**.

![Agents](docs/screenshots/desktop-agents-dark.jpg)

![Usage](docs/screenshots/desktop-usage-dark.jpg)

### Rules

Global policy plus per-repository overrides, in typed YAML or a structured editor. Validated by the server, versioned and audited.

![Rules](docs/screenshots/desktop-rules-light.jpg)

### Everything else

| Feature | What it does |
|---|---|
| **Global pause** | Top bar on desktop, Overview on mobile. Stops running agents and keeps every task in place. |
| **Starting work** | Each repository is on **You pick** (press Start per task) or **Automatic** (every eligible item is taken on). |
| **Plan tasks** | Describe a result and one read-only planning pass turns it into up to 30 detailed tasks that wait for you to start them. |
| **Find features** | Reads the roadmap, parity, TODO and plan documents (or `features.documents`) and proposes up to 30 missing features, skipping existing work. Each started one gets its own `agent/feature-…` branch. |
| **Compare reference app** | Compares your app with a public product and keeps a backlog of cited gaps. See [In depth](#in-depth). |
| **Screen control** | Off by default. An agent can see and use the server's screen to check what it built. Press **Esc** to take control back. [Details](docs/security.md#screen-control-optional-off-by-default). |
| **Claude Code runs** | Code runs are full Claude Code with your own CLAUDE.md, settings, hooks, skills and plugins. Repository setup loads only when it matches the base branch. [Details](docs/providers.md#what-a-run-can-touch). |
| **Web access** | On by default. Agents can search and read public pages. [What you give up](docs/security.md#web-access-on-by-default). |
| **Several accounts** | Add more Claude or Codex subscriptions in Settings. A run that one account refuses continues on the next. |
| **Budgets** | Per-task, daily and monthly caps. At the cap, no new AI run starts. |
| **Inbox** | Ready, merged, blocked and failed work, newest first, on both apps. |
| **Activity** | Every transition, rule change, pairing and change made on GitHub. |
| **Devices** | Pairing codes with a role (viewer, operator, admin). Revoke any device. |
| **Delete a task** | Admin only. Removes the task, its runs, chat and cost from the app. GitHub is untouched. |

## Mobile

The phone app pairs with the same server and covers the daily loop: what needs you, task chat, starting work, pausing, and rules for admins.

| Overview | Tasks | Chat |
|:-:|:-:|:-:|
| <img src="docs/screenshots/mobile-overview.jpg" width="250" alt="Mobile overview"> | <img src="docs/screenshots/mobile-tasks.jpg" width="250" alt="Mobile task list"> | <img src="docs/screenshots/mobile-chat.jpg" width="250" alt="Mobile task chat"> |
| **Workspace** | **Inbox** | **Merged PRs** |
| <img src="docs/screenshots/mobile-workspace.jpg" width="250" alt="Mobile workspace"> | <img src="docs/screenshots/mobile-inbox.jpg" width="250" alt="Mobile inbox"> | <img src="docs/screenshots/mobile-merged.jpg" width="250" alt="Mobile merged pull requests"> |

- Queue counts on Overview jump straight to work that needs you, ready PRs, running agents or CI.
- Open a linked blocker, then swipe back to the original task.
- **Overview → Merged PRs** and **Overview → Spend → Model performance** mirror the desktop views.
- A device paired as admin edits the same rules and turns repositories on and off under **Settings → Automation**.

## In depth

<details>
<summary><b>Triage and eligibility</b></summary>

- The first switches in **Rules** choose what CraftOps works on: issues, pull requests or both, and whether your own PRs are reviewed.
- An issue with no work for an agent (a discussion, a wish, a problem elsewhere) is **set aside**. It asks nobody for attention, and **Retry** has an agent try anyway.
- An issue missing something only its reporter knows is not guessed at. With `publishing.askReporters` on, the reporter is asked once in a comment, at most twice per issue, and the task waits for the answer. With it off (the default) nothing is posted.
- On large backlogs, triage compares straightforward issues with related, referenced and recent titles. Retries, sensitive requests and discussed tasks keep the full candidate list.
- **Waiting for a PR:** put `Depends on #50` or `This waits for #50.` on its own line in an issue. It waits without using a slot until that PR merges.

</details>

<details>
<summary><b>Rule files</b></summary>

- Rule files you write in **Rules**, in your own words, are read by the agents. Each applies to all work, issues, features or PR reviews, globally or per repository.
- A new server starts with four you can edit or delete: Issues, Bug fixes, Pull request reviews and Features.
- When a later version changes them, only the files nobody edited get the update. What you wrote, edited or deleted stays.

</details>

<details>
<summary><b>Reviewing community pull requests</b></summary>

- By default CraftOps reviews community PRs without running contributor code or writing to the branch.
- The reviewer sees linked issues and PRs, related open work and the discussion, with recent replies and change requests first. A new push invalidates the stored review.
- `review.screenContributors` (on by default) parks a PR under **Changes requested** when CraftOps cannot fix a required CI failure or conflict. It is rechecked on every sync.
- `review.codeRabbit` checks unresolved CodeRabbit threads: `blocking` (default) pauses for major and critical findings, `all` requires every thread to be resolved, `off` skips it.
- `publishing.postReviewComments` keeps one review comment up to date on GitHub. `publishing.firstContactNote` greets new authors. `publishing.preflightComment` (blank by default) notifies authors before review.
- GitHub reviews list only what blocks the merge under **Before this can merge**. Minor notes stay in CraftOps. **Follow up** turns open findings into a separate fix after the merge.
- An author who answers in a comment instead of pushing gets a fresh review that reads their reply.

</details>

<details>
<summary><b>Fixing pull requests</b></summary>

- With `publishing.fixReviewedPrs` and `validation.runContributorCode: host` both on, CraftOps fixes what the review says must change and pushes on top of the author's commits. It never force-pushes or rebases their work.
- A CI failure on an approved commit is fixed the same way, using the end of the failed job's log.
- When it cannot fix the PR or write to the branch, the comment lists what is open and which checks failed.
- These two rules run the author's code on the server machine. Read [security](docs/security.md) first.
- **Take over** fixes one PR whose author went quiet, without turning the rule on for everyone. If the branch takes no push, CraftOps opens its own PR from their commits with `Co-authored-by` lines.
- **Send fixes to PR** moves fixes from a paused task of yours into a contributor's PR with changes requested. It never opens a replacement PR.
- Your own PRs (when CraftOps signs in as you) need only `validation.runContributorCode: host`.
- CraftOps's own work is held to every "major" finding for the first `review.strictRounds` rounds (2 by default). After that only blocking findings send it back, and leftovers are followed up after the merge.

</details>

<details>
<summary><b>Merging and branches</b></summary>

- `publishing.autoMerge` merges CraftOps's own PRs. `publishing.autoMergeReviewedPrs` merges approved community PRs.
- Every merge is a merge commit that keeps the original commits, authors and messages. If GitHub blocks merge commits, the PR stays open. Choose **Create a merge commit** on GitHub for the same history.
- `publishing.deleteMergedBranches` (on by default) cleans up CraftOps's branches after any merge and contributors' branches only after CraftOps merged them. Forks, protected branches and branches with newer commits are left alone.

</details>

<details>
<summary><b>Merge conflicts and repairs</b></summary>

- CraftOps checks waiting PRs every few minutes. Its own PR is brought up to date by merging the base branch in, resolving conflicts, then validating, reviewing and pushing like any revision. It never rebases, because that needs a force push.
- Repairs do not use up the task's revisions. After five failed attempts, or when the changes cannot both stand, the task says to merge it yourself.
- Other people's PRs are reviewed again and, once approved, repaired the same way when the rules allow writing to the branch.
- **Coordinating repairs:** when branches share files and target the same base, CraftOps compares up to four higher-priority heads locally. Near-merge PRs and active repairs go first. The wait is capped at one minute per commit. **Run now** skips it.
- For its own branches, CraftOps combines independent table rows and list entries in parity, roadmap and changelog Markdown files. A validated, merged resolution is remembered (up to 256 per repository) and reused only for an identical conflict.

</details>

<details>
<summary><b>Scheduling, capacity and shared files</b></summary>

- **Sharing writers:** every repository with ready work gets a share. Each priority step doubles it, so with nine writers a High and a Medium repository get six and three. Unused capacity goes to the others.
- Within a repository, revisions come first, but at least one in three starts goes to new or resumed work. Every 15 minutes of waiting adds one priority step.
- **Same files:** with `concurrency.shareFiles` on, each agent has its own worktree and new work is spread across different files. Locks in `paths.coarseLock` still hold during editing.
- **Conflict-prone files:** after two conflicts on a shared file within 24 hours, active writers on it take turns. The list refreshes every five minutes. **Run now** can bypass this.
- **Builds and reviews:** with eight or more slots on a live server, two stay free for reviews. The scheduler admits three writers per two available builds, and two writers waiting for builds limit fresh starts in that repository.
- With at least four builds allowed, sustained spare CPU, memory and build slots admit up to two more Claude writers. Rising load slows new starts without stopping running agents.
- `concurrency.builds` caps Claude's build queue. CPU and memory can lower it. Waiting for a build can extend a run by at most one hour.
- Codex has no blocking command hook, so its writers count toward the scheduler and Cargo thread limits separately.
- **Waiting for agent** means no worker yet. **Build queued** means a live agent is waiting for a build and still holds its slot.

</details>

<details>
<summary><b>Models and routing</b></summary>

- **Rules → Models** sets the model and effort separately for triage, roadmap research, implementation, revisions and review.
- Adaptive routing uses your active subscriptions and recent outcomes per repository. It reserves the last 20% of Codex quota for reviews, can use the revision model for small fixes and low effort for small first reviews.
- Set `models.adaptive: false` to keep fixed assignments. Thresholds and overrides: [providers](docs/providers.md#model-settings-and-routing).
- A task that changes provider or model starts a fresh session with its checkout and review evidence.

</details>

<details>
<summary><b>Accounts and plan usage</b></summary>

- With the Claude Code login, Overview shows what the plan has left (5-hour window, week, per-model week) and when each resets. It refreshes every five minutes at no token cost.
- **Settings → Claude accounts** adds more subscriptions. Each keeps its login in its own folder, so your own Claude Code stays signed in.
- **Settings → Codex accounts** does the same for ChatGPT subscriptions with a one-time sign-in code.
- Work runs on the first account with room left. A refused run continues on the next account, and accounts already used up are skipped until they reset. Only when all are out does the secondary provider or the wait apply.
- Adding another provider: an entry in `ACCOUNT_PROVIDERS` (contracts) and an `AccountsProvider` in `packages/agent-adapters`.

</details>

<details>
<summary><b>Disk space</b></summary>

- Every task builds in its own worktree. A finished task loses its worktree.
- On drives with 128 GiB or more free, build output is kept for up to 45 minutes while a task waits for CI or merge, so a quick retry reuses it.
- New runs need 5 GB free per active run. Under pressure, idle worktrees are cleaned at most every ten minutes.
- Add folders under `storage.locations` (for example `D:\CraftOps`) to use another drive. New worktrees go where the most space is free.
- Before a run, a clean worktree on a drive with less than 50 GB free can move to a folder with twice the room. It then builds from scratch once.

</details>

<details>
<summary><b>Feature parity with a reference app</b></summary>

- Fill in **Reference app** when enabling a repository, or open **Compare reference app** later. A public product name is enough, with an optional version and focus.
- **Start comparison** runs one read-only scan against public sources, local code, plans, issues and PRs. Every gap needs at least two searches and two HTTPS sources.
- **Keep finding gaps** keeps a backlog up to the **Open gap target** (10 to 500, default 100), at most 24 scans per day.
- **Start new proposals automatically** (optional) needs **Automatic** work and **Draft PRs**. One-time scans always wait for you.
- **Draft roadmap update** turns a report into a documentation task that goes through the usual review.
- Comparisons need a live server and web access. They use the planning model from Rules.

</details>

## Going live

Live mode never starts by accident: it needs `CRAFTOPS_MODE=live`. It then uses what is already signed in on the computer.

| Needs | How |
|---|---|
| **GitHub** | The GitHub CLI sign-in (`gh auth login`). CraftOps acts as you. A [GitHub App](docs/github-app.md) is optional, for a shared server. |
| **Agents** | The Claude Code and Codex logins on the computer (`claude`, `codex login`). API keys are optional, see [providers](docs/providers.md). |

In the desktop app, choose **Local server**. The app starts the server, pairs with it and stops it when you quit. (This works for an app built from this checkout; installers do not bundle the server yet.)

To run the server yourself, for example on another machine:

```sh
CRAFTOPS_MODE=live pnpm --filter @craftops/orchestrator start
# PowerShell: $env:CRAFTOPS_MODE = 'live'; pnpm --filter @craftops/orchestrator start
# other settings: infra/env.example

# a one-time code for another device (a phone, another computer):
pnpm --filter @craftops/orchestrator start pair-code --role operator
```

**First run**

1. Pair, then enable a repository. It starts **read-only** and on **You pick**.
2. Its open issues and PRs appear under **Pick what to work on**. Press **Start** on the ones you want.
3. Set budgets and validation commands in **Rules**.
4. Switch the repository to **draft PR** mode when ready.

Nothing runs, and nothing is spent, for a task you did not start. The server checklist lives in **Settings**.

- Example repository override: [infra/examples/figcraft.policy.yaml](infra/examples/figcraft.policy.yaml). Adding another repository needs no code changes.
- Service install, remote Linux/VPS, Tailscale, TLS, backups and updates: [docs/deployment.md](docs/deployment.md).

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| "The server cannot be reached" | The orchestrator is not running or the URL is wrong. Run `pnpm demo`, or check `GET /api/v1/health`. |
| Demo code rejected | `DEMO-DEMO` works only against a demo server on loopback, from the same machine. Use a pairing code for a phone. |
| "non-loopback bind without TLS" | Set `CRAFTOPS_TLS_CERT` and `CRAFTOPS_TLS_KEY`, or `CRAFTOPS_TRUSTED_PRIVATE_NETWORK=1` for a Tailscale address. |
| Live mode refuses to start | The message lists what is missing, usually `gh auth login`. |
| Task is **Blocked** | Read its cause, fix it, then **Retry**. Common causes: a restricted path, the revision limit, rejected credentials. |
| Task is **Set aside** | Triage found no agent work in the issue. **Retry** or a chat message has an agent try anyway. |
| **Needs your approval** | A repository rule file leaves this kind of work to you. **Approve** sends it to work, **Cancel** ends it. |
| **Waiting for the reporter** | The reporter was asked on the issue. It continues when someone answers there, or when you **Retry** or write in its chat. |
| Task waits on scope | Another writer holds a shared file. With sharing off, the whole scope stays reserved until merge or close. |
| PR stuck in **Waiting for CI** | A required check has not reported. **Skip CI** on the task continues for that commit only. |
| "CI failed on … not fixed by CraftOps" | A check failed on an approved commit and the rules do not allow a fix. Push a fix or rerun the check. |
| "Revision limit reached" | The review kept sending the change back after `review.maxRevisions` rounds. **Retry** starts the rounds over. |
| "Waiting for #… is blocked and needs you first" | The task it waits for is blocked. Settle that one and this one continues. |
| Agents idle, queue not empty | Paused, budget cap reached or provider backoff. The top bar and each task say which. |
| Unauthorized after it worked | The device was revoked or its token expired (90 days). Pair again. |

## Development

```sh
pnpm test         # unit and integration tests (no network, no credentials)
pnpm typecheck    # every package
pnpm lint         # oxlint
pnpm check        # all three
pnpm throughput   # rolling 24-hour merges, tokens and waits from the live database (read-only)
```

Tests use fake ports, temporary SQLite files and real temporary git repositories. They never touch GitHub or a provider. Conventions: [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

GitHub Actions workflows are not included yet. The planned build matrix is in [docs/desktop-build.md](docs/desktop-build.md).

<details>
<summary><b>Repository layout</b></summary>

```
apps/desktop            Tauri v2 + React + Base UI + Tailwind
apps/mobile             Expo / React Native (iOS first, Android-compatible)
services/orchestrator   control plane: core (state, scheduler loop, pipeline) + http (API, auth, realtime)
services/worker         git worktrees, isolated validation, secret redaction
packages/contracts      Zod schemas, state machine, API + port interfaces
packages/scheduler      pure dispatch planning
packages/policy         policy YAML, eligibility, publication gate
packages/github         GitHub integration (gh sign-in or GitHub App)
packages/agent-adapters Claude Agent SDK + Codex SDK adapters
packages/api-client     typed client + realtime store shared by both apps
packages/design-tokens  colors, type, spacing, state → label/icon mapping
packages/test-fixtures  fake ports and demo seed
design-system/craftops  master design system, page overrides, QA checklist
infra/                  env example, systemd unit, launchd agent, Windows task, worker image, example policy
docs/                   architecture, security, deployment, GitHub App, providers, desktop + iOS builds, report
```

</details>

## Documentation

| Topic | Doc |
|---|---|
| Architecture | [docs/architecture.md](docs/architecture.md) |
| Security model | [docs/security.md](docs/security.md) |
| Deployment | [docs/deployment.md](docs/deployment.md) |
| AI providers and models | [docs/providers.md](docs/providers.md) |
| GitHub App | [docs/github-app.md](docs/github-app.md) |
| Desktop build | [docs/desktop-build.md](docs/desktop-build.md) |
| Mobile (iOS) | [docs/mobile-ios.md](docs/mobile-ios.md) |
| Development | [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) |
| Status and known limits | [docs/REPORT.md](docs/REPORT.md) |

## License

CraftOps is free and open source under the [GNU Affero General Public License v3.0](LICENSE).

- You can use, study, change and share it, including for commercial use.
- If you share a changed version, or run one as a service for other people, you must release your source code under the same license.

Copyright © 2026 bflatastic
