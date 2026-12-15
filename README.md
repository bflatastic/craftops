# CraftOps

A self-hosted engineering operations service. It discovers eligible GitHub issues and pull requests, schedules AI coding and review agents (two at a time by default), validates and independently reviews their work, and opens **draft** pull requests. A human reviews and merges. Always.

- **Service-owned.** Jobs run in the orchestrator. Close the desktop app or turn off your phone — work continues.
- **Deterministic control plane.** Scheduling, limits, locks, budgets and publication are code and SQLite. Models are used only for triage, implementation and review.
- **Safe by construction.** A human merges, unless you turn on merging of CraftOps’s own reviewed pull requests. It pushes only to its own `agent/` branches, and to a contributor’s branch only when you turn on fixing pull requests. Evidence is bound to the commit it was produced on. See [docs/security.md](docs/security.md).
- **Clients.** A Tauri desktop app (Windows, macOS, Linux) and a native Expo companion for iOS.

![Overview](docs/screenshots/overview-dark-paused.jpg)

## Quick start — demo, no credentials

Requires Node 24+ and pnpm 9.

```sh
pnpm install
pnpm demo            # orchestrator in demo mode on http://127.0.0.1:7420
pnpm dev:desktop     # second terminal: desktop UI at http://localhost:1420
```

Open http://localhost:1420, choose **Try the demo → Connect to the demo**. Demo mode runs the real scheduler, state machine and publication gate on seeded fictional data with simulated agents. Nothing is sent to GitHub and no tokens are spent. Controls (pause, resume, cancel, retry, reprioritize, policy edits) act on real server state.

For the native desktop window instead of a browser tab (needs Rust — see [docs/desktop-build.md](docs/desktop-build.md)):

```sh
pnpm --filter @craftops/desktop tauri dev
```

Mobile: see [docs/mobile-ios.md](docs/mobile-ios.md).

## How it works

```
discovered → triaged → queued → planning → implementing → validating → reviewing → draft PR → waiting for CI → ready for merge review → completed
                                                              ▲              │                                        (after the merge)       
                                                              └── revising ◀─┘  (at most 2 loops by default)
```

1. **Discover.** Webhooks plus periodic reconciliation list issues and PRs in repositories you enabled. Issues need a trusted label applied by a maintainer, unless you turn that off in Rules (`eligibility.issuesNeedLabel`). The first switches in Rules choose what it works on: issues, pull requests, or both, and whether your own pull requests are reviewed.
   Each issue is triaged first. One that is no work for an agent as it stands (a discussion, a wish with no concrete change in it, a problem that lies somewhere else) is **set aside**: it leaves the open list, asks for nobody's attention, and **Retry** has an agent try anyway. One that cannot be worked on without something only its reporter knows (the steps to reproduce, the version, what they expected) is not guessed at: with `publishing.askReporters` turned on, the reporter is asked in one comment on the issue from your account, at most twice per issue, and the task **waits for the reporter** until someone answers there. Then the work goes on with the answer. With the rule off (the default) nothing is posted: the task is set aside or blocked with the open questions.
   On large backlogs, triage compares straightforward new issues and roadmap proposals with related, referenced and recent titles. Retries, sensitive requests and tasks with discussion or operator instructions keep the full list of candidates.
2. **Schedule.** A pure function decides what may start: slot limits, scope locks (tasks work on the same files side by side; only shared files such as lockfiles are held by one task at a time), dependencies, budgets, provider backoff. Every waiting task says why.
3. **Implement.** Claude works in an isolated git worktree on a `agent/…` branch. Rule files you write in Rules in your own words, for every repository or for one, are read by the agents. Each file applies to all work, to issues, to features, or to pull request reviews. A new server starts with four you can edit or delete: Issues, Bug fixes, Pull request reviews and Features. When a later version changes them, a server gets the change once, in the files nobody edited; what you wrote, edited or deleted stays.
4. **Validate.** CraftOps runs the configured lint, typecheck, test and build commands on its own changes before review.
5. **Review.** An independent reviewer checks the diff, surrounding code and check results in a checkout of the commit. On a revision it starts with prior findings and, when available, the diff since the last reviewed commit. It still checks for regressions and reviews the whole change against the base.
6. **Publish.** If the gate passes, the service pushes the bot branch and opens a draft PR. Otherwise the task is parked with the reasons.
7. **Ready for review.** CraftOps takes the pull request out of draft as soon as it is open, so checks that skip drafts (review bots, many CI workflows) report on it.
8. **Merge with history.** CraftOps follows merges made on GitHub. Enable `publishing.autoMerge` for its own pull requests or `publishing.autoMergeReviewedPrs` for approved community pull requests. Every CraftOps merge creates a merge commit that preserves the original commits, authors and messages. Activity records both the reviewed head and the merge commit. If GitHub blocks merge commits, CraftOps leaves the PR open. For the same history when merging manually on GitHub, choose **Create a merge commit**.

With `publishing.deleteMergedBranches` enabled (the default), CraftOps cleans up its own branches after any merge and contributors’ branches only after it merges their PRs. It leaves forks, protected branches, branches with newer commits and branches used by other open PRs alone.

**Before a community review.** In **Rules**, `review.screenContributors` is on by default. When CraftOps cannot fix a required CI failure or merge conflict, the PR waits under **Pull Requests → Changes requested** without holding an agent slot. Pending checks can run alongside review. CraftOps rechecks the blocker on sync and automatically queues validation and review when it clears, even without a new commit.

**CodeRabbit.** The separate `review.codeRabbit` rule checks current, unresolved threads that GitHub confirms the CodeRabbit bot opened. The default `blocking` pauses review for major and critical findings. Choose `all` to require every such thread to be resolved and verified before automatic merge, or `off` to skip this check. CraftOps checks again before automatic merge. If a new blocker appears, the PR goes back through validation and review once it clears.

**Community feedback.** By default CraftOps reviews community PRs without running contributor code on the host or writing to the branch. The reviewer sees linked issues and PRs, relevant open work and a discussion that prioritizes recent replies, change requests and inline feedback. A new push invalidates the stored review.

Turn on `publishing.postReviewComments` to keep one review comment up to date on GitHub. If your account already commented on the commit, the review stays in CraftOps. `publishing.firstContactNote` adds a line for authors you have never answered. To also notify authors before review, set `publishing.preflightComment` to a message such as `Thanks for the PR! {reason}`. CraftOps fills in the next step and sends at most one such notice per commit. Leave it blank (the default) to keep these notices local.

With `publishing.fixReviewedPrs` off, a pull request that has to change waits for its author. When the author does not answer, **Take over** on that pull request (desktop and phone) has CraftOps fix that one itself, the same way as below, without turning the rule on for everyone’s. The work stays the author’s: the fixes go on top of their commits in their pull request, which is merged under their name. Where their branch takes no push (a fork that allows no edits by maintainers), CraftOps opens a pull request of its own instead: its branch starts from their commits, unchanged, its description says whose work it continues and closes theirs, and it ends with `Co-authored-by` lines for everyone who wrote those commits, which GitHub puts on the merged commit.

If a contributor already has a PR for a task you worked on, open the original task's chat and choose **Send fixes to PR**. The original task must be stopped or paused, have local commits, and have no published PR. Select a PR in the same repository with changes requested on its current commit. A number mentioned in chat can suggest the destination. Check the title and confirm.

CraftOps keeps the original workspace paused. The PR's agent compares its branch with the original changes, including staged and unstaged edits to tracked files, and adapts the missing fixes and tests. An independent review and the repository's validation and merge rules still apply. If the author pushes a new commit, the branch cannot be edited, or the reference would omit untracked files, the transfer stops. This action never opens a replacement PR.

GitHub reviews list required changes under **Before this can merge**. These include confirmed gaps in requested behavior, missing required tests, conflicts and failing checks that decide the result. Minor observations and style suggestions stay in CraftOps. After a merge, **Follow up** on desktop or phone can turn open findings into a separate fix once per task.

Work CraftOps wrote is held to every "major" finding for its first rounds of review (`review.strictRounds`, 2 unless the rules say otherwise). After them only a "blocking" finding sends it back: something the fix broke, an earlier finding still unresolved, wrong behaviour in ordinary use, lost data, a security problem or a failing check. What the last review still lists is then followed up without being asked, once the pull request is merged. A follow-up is not followed up again by itself: what its own review leaves open waits for **Follow up**.

With `publishing.fixReviewedPrs` and `validation.runContributorCode: host` both on, CraftOps fixes what the review says must change: it works in a checkout of the pull request, merges the base branch in when the two conflict, validates and reviews its own commits, and pushes them on top of the author’s (never a force push, never a rebase of their commits). The comment then lists what was pushed. A pull request that changes a restricted path itself is fixed too, by commits that change none; it is never merged by CraftOps. A CI check that fails on a commit the review approved is fixed the same way: the fixer is given the end of the failed job’s log. When it cannot fix it, or the branch cannot be written (a fork without “Allow edits by maintainers”, a protected branch), the comment lists what is open, names the checks that failed and asks for a rebase where needed. The pull request is read and reviewed first; one the review hands to a human is never run. From then on these two rules run that author’s code on the computer the service runs on, whoever they are: see [docs/security.md](docs/security.md).

A pull request you opened yourself, when CraftOps is signed in to GitHub as you, does not wait for its author: it is fixed the same way with `validation.runContributorCode: host` alone, because the switch for other people’s pull requests is not about yours.

**Merge conflicts.** A pull request that waits for CI or for its merge stops merging cleanly when its base branch moves on, for example when one of two features built side by side is merged. CraftOps asks GitHub about each waiting pull request every few minutes. Its own pull request is brought up to date by itself: the base branch is merged into the branch, the implementer resolves what git could not, and the new commit is validated, reviewed and pushed like any revision. It is a merge and not a rebase, because pushing a rebased branch needs a force push, which CraftOps never does. This costs none of the task’s revisions, and a merge that GitHub refuses for a conflict starts it at once, without waiting for the next check. When the conflict cannot be resolved, because the agent says the two changes cannot both stand or the branch is too far behind, or because it conflicts again after being brought up to date five times, the pull request stays as it is and the task says “Not merged by CraftOps … Merge it yourself”. Someone else’s pull request, and one you opened by hand, is reviewed again. When that review approves it, CraftOps resolves the conflict the same way and pushes on top of the commits that are there, with or without `publishing.fixReviewedPrs`; it needs `validation.runContributorCode: host`, because the agent works in that code, and a branch it may write to. Otherwise, and when the agent cannot bring it up to date, the review asks the author to merge the base branch into their branch and resolve the conflicts.

**Working on the same files.** With `concurrency.shareFiles` on, each agent has its own worktree. At equal priority CraftOps spreads new work across different files when slots are scarce. Spare slots can take overlapping work immediately. Explicit locks in `paths.coarseLock` protect the editing stage and are reacquired for revisions. With sharing off, a task reserves its full scope through merge or closure.

**Waiting for a pull request.** Put `Depends on #50` or `This waits for #50.` on its own line in an issue. During triage CraftOps checks the open PRs it tracks in that repository. The issue waits without using an agent slot until the required PR merges. Closing the PR without merging it blocks the issue for review. Ordinary mentions, quoted text and fenced code leave the queue unchanged.

**Coordinating repairs.** When branches share files and target the same base, CraftOps compares up to four higher-priority heads locally with Git. A clean comparison lets both repairs proceed. A collision gives precedence to PRs close to merging, active repairs, then published and older work. The task shows what it is waiting for. The comparison gets up to six seconds, and the total wait is capped at one minute per commit, including across restarts. Waiting consumes no agent slot. **Run now** bypasses this wait. If Git cannot compare the commits, only an already conflicted branch yields to an approved PR set to merge automatically.

For its own branches, CraftOps can combine independent table rows and keyed list entries in parity, roadmap and changelog Markdown files. Ambiguous edits go to the agent. A dedicated repair can teach future runs an exact resolution after CraftOps validates, approves and merges it. Reuse requires the same repository, path, file mode and all three Git input blobs. Each repository remembers up to 256 fingerprints and commit IDs. The activity log records automatic resolutions and remaining conflicts. New commits still require validation, independent review and configured CI.

**Daily goal.** Pull Requests → Merged shows progress toward 100 distinct merges across all repositories in the last 24 hours. It uses the time CraftOps recorded each merge. Search filters affect the list and breakdown only.

**Answers from authors.** A pull request whose review asked for changes is reviewed again when its author pushes, and also when they only answer in a comment (the finding was dealt with already, or they disagree): the new review reads what they wrote.

**Plan tasks.** Choose **Plan tasks** in Overview or New task, choose an enabled repository and describe the result you want. Include constraints and examples. **Generate tasks** runs one read-only planning pass over the checkout, tracked work and open GitHub titles. It creates up to 30 local feature tasks with scope, acceptance criteria and test instructions. The report lists the proposed order and links to each task. Prerequisites are guidance for choosing what to start. Start individual tasks on either device, or select several on desktop. They also appear under **Not started**, even with automatic pickup enabled.

**Sharing writers.** Every enabled repository with ready work participates automatically. Each priority step doubles its share. With nine writers, a High and a Medium repository normally get six and three. Unused capacity goes to the other queues. Repositories without a writer take turns first. Within each repository, CraftOps favors revisions while aiming to give at least one in three starts to new or resumed changes when both are ready. Each 15 minutes waiting for an agent adds one scheduling priority step. **Run now** retains its usual override.

**Builds and reviews.** With eight or more agent slots on a live server, CraftOps keeps two available for reviews and one within each repository with at least four slots. The scheduler normally admits three writers per two available builds. When at least four builds are allowed, sustained spare CPU, memory and build slots can admit up to two more Claude writers. Rising load slows new starts without stopping existing agents.

**Waiting for agent** means the task has no worker yet. **Build queued** means a live agent is waiting for a build or test to start. That agent still occupies its slot.

`concurrency.builds` sets the ceiling for Claude's build queue. CPU load and available memory can reduce simultaneous builds. The run log shows when a build gets a slot. Waiting in this queue can extend a run by up to its configured duration, capped at one extra hour. Time spent compiling and testing still counts. Codex has no blocking command hook, so its writers count toward the scheduler and Cargo thread limits separately.

**Disk space.** Every task builds in its own worktree. On drives with at least 128 GiB free, CraftOps retains first-party build output for up to 45 minutes while a task waits for CI or merge, or after it fails. This lets a quick retry reuse the build. Other resting tasks have their ignored output cleaned up. A finished task loses its worktree. New runs require 5 GB free per active run including the new one. Under disk pressure, CraftOps cleans idle worktrees at most every ten minutes.

Add folders in Rules under `storage.locations` to use another drive, for example `D:\CraftOps`. New worktrees go where the most space is free. Before a run, a clean worktree on a drive with less than 50 GB free can move to a folder with at least twice the room. A moved worktree builds from scratch once.

**Adaptive routing.** The **Models** section in Rules assigns models and effort separately for triage, roadmap research, implementation, revisions and review. Adaptive routing uses the active subscriptions and recent outcomes within each repository. By default it reserves the last 20% of Codex quota for reviews. A task changing provider or model starts a fresh session with its checkout and review evidence. A manual pause stays in effect until you resume. See [Model settings and routing](docs/providers.md#model-settings-and-routing) for thresholds and overrides.

**Compare outcomes.** Open **Usage → Model performance** on desktop or **Overview → Spend → Model performance** on iPhone. Choose a repository and date range. Each model's results separate initial builds from revisions. Approval counts reflect the first review of each written commit. A fast run can still require another revision.

**Claude usage and several Claude accounts.** With the Claude Code login, Overview (desktop and mobile) shows what the plan has left, as Claude Code itself reports it: the 5-hour window, the week, the week of one model, each with the time it resets. It is read again every five minutes and costs no tokens. In Settings (**Claude accounts**; on mobile under Settings) you can add further Claude subscriptions: give the account's email, and its sign-in page opens in the server's browser. From another device, open the same page with the link shown and paste the code it gives you. Each account keeps its login in a folder of its own, so the Claude Code you use yourself stays signed in as it is. Work runs on the first account that is signed in and has not run out; a run Claude refuses for a used-up plan or a rate limit goes on with the next account at once, and work returns to the first when its limit resets. An account whose 5-hour window or week already reads used up is passed over until it resets, without a run being refused first. Only when every account is out does the secondary provider, or the wait, apply.

**Several Codex accounts.** The same holds for the ChatGPT subscriptions Codex runs on, with the Codex login: Overview shows what each plan has left, and Settings has **Codex accounts** next to the Claude ones. **Add another Codex subscription** starts a sign-in with a one-time code: open the sign-in page on any device, sign in to the account to add, and type the code there. A run that an account refuses for a used-up plan, a rate limit or a failed sign-in goes on with the next account, and an account whose plan already reads used up is passed over until it resets. Each account is a Codex home folder of its own under the server's data folder, so the login of the computer stays as it is. Another provider gets accounts the same way: an entry in `ACCOUNT_PROVIDERS` (contracts) and what its CLI does for accounts (`AccountsProvider` in `packages/agent-adapters`).

**Features from the roadmap.** Choose **Find features** on Overview on desktop or mobile. The planning agent reads the repository’s roadmap, parity, TODO and plan documents alongside the code. To specify the documents, set `features.documents` in Rules. One scan lists up to 30 missing features under **Pick what to work on** and records the documents it used. It excludes existing work, including open pull requests, and links a matching open issue so the eventual PR can close it. These proposals wait for you to start them, even in an automatic repository. Each selected feature gets its own branch (`agent/feature-…`) and follows the usual development, validation and review steps. Run **Find features** again after planning documents change.

Details: [docs/architecture.md](docs/architecture.md).

## Going live

Live mode never starts by accident: it needs `CRAFTOPS_MODE=live`. Beyond that it uses what is already signed in on the computer, with nothing to create or paste:

1. **GitHub**: the GitHub CLI sign-in (`gh auth login`). CraftOps then acts as you. A dedicated GitHub App is optional, for a shared server — [docs/github-app.md](docs/github-app.md)
2. **Agents**: the Claude Code and Codex logins saved on the computer (`claude`, `codex login`). API keys are optional — [docs/providers.md](docs/providers.md)

In the desktop app, choose **Local server**: the app starts the server on this computer, pairs with it and stops it again when you quit. (This works for an app built from this checkout; the server is not bundled into installers yet.) To run the server yourself instead, for example on another machine:

```sh
CRAFTOPS_MODE=live pnpm --filter @craftops/orchestrator start      # the desktop app on the same computer pairs by itself: choose "Local server"
# PowerShell: $env:CRAFTOPS_MODE = 'live'; pnpm --filter @craftops/orchestrator start
# other settings: infra/env.example
# for other devices (a phone, another computer), a one-time code:
pnpm --filter @craftops/orchestrator start pair-code --role operator
```

Then, in the app: pair → on the first page, enable a repository (it starts **read-only**, and on **You pick**) → its open issues and pull requests are listed under **Pick what to work on** → press **Start** on the ones you want → set budgets and validation commands in **Rules** → switch the repository to **draft PR** mode when ready. Nothing runs, and nothing is spent, for a task you did not start. The server checklist (GitHub, agents, isolation) is in **Settings**.

An example repository override for FigCraft is in [infra/examples/figcraft.policy.yaml](infra/examples/figcraft.policy.yaml). Adding PhotoCraft, VectorCraft or MaterialCraft later is the same flow: install the GitHub App on the repository, sync, enable. No code changes.

Local service install, remote Linux/VPS deployment, Tailscale, TLS, backup/restore and updates: [docs/deployment.md](docs/deployment.md).

## Operating it

| | |
|---|---|
| **Global pause** | Top bar on desktop, Overview on mobile. Stops running agents; tasks keep their place. Nothing runs while paused, including tasks you started; Resume says what continues. |
| **Workspace** | Open **Workspace** or press `g` then `f` on desktop. Follow the orchestrator through repositories to tasks and their active or recent runs. Click a task to chat, check test results, inspect files or review the PR. Select an agent for its output. **Focus task** opens the task's dependencies and run history. **Previous task** retraces a dependency, and **All branches** restores the filters. On iPhone, open Workspace from Overview or Tasks and tap through the connected branches. |
| **Diagram controls** | Drag the canvas to pan, scroll or pinch to zoom, and press `0` to fit. Arrow keys move between cards and Enter opens the selected card. Dragging cards changes only the current layout. **Reset layout** restores their positions. Amber links show confirmed blockers and dashed links show other task relationships. The overview uses recent runs from the live snapshot, while a focused task loads its full history. |
| **Workflow tree** | On desktop, open **Tasks → Tree** or press `g` then `w`. Expand a task to see agent handoffs, dependencies and runs. Select a run for its output. **Show blocker** follows the task holding up work, even outside the current filters. Use **Back** or `Esc` to return. |
| **PR review queue** | Open **Pull Requests → Needs me** on desktop. Filter by repository, source or text. Inspect the diff, checks and review for the selected PR. Press `j` or `k` inside the inspector to move through the queue, or `Esc` to close it. **Open on GitHub** takes you to the PR for the final decision. |
| **Merge history** | **Pull Requests → Merged** on desktop and **Overview → Merged PRs** on iPhone show every merge recorded by CraftOps, counted once per repository and PR number. Select a repository total to filter its history. Desktop also shows merges recorded today and in the last seven days. Select **before ready** to find PRs merged on GitHub before CraftOps marked them ready. These remain closed in the task history. |
| **iPhone shortcuts** | Use the Overview queue counts to jump to work that needs you, ready PRs, running agents, work waiting to start, CI or requested changes. Open a linked blocker to inspect it, then swipe back to the original task. |
| **Compare reference app** | On Overview, select an enabled repository and enter a public product name and optional focus. Run one comparison or turn on **Keep finding gaps** to maintain a backlog. See [Working toward feature parity](#working-toward-feature-parity). |
| **Starting work** | Each repository is on **You pick** or **Automatic** (Repositories → Work). You pick: what is found is listed on the Overview, and a task runs once you press Start on it. Automatic: every eligible issue and pull request is taken on; switching to it asks first and says how many tasks start. |
| **Features** | **Find features** reads local plans using the planning model. Each scan costs one agent run. Select the proposals to start under **Pick what to work on**. Use Rules → Features to choose the documents. |
| **Delete a task** | Admin only, from the task, the row menu or a selection on desktop, and from the task on mobile. Removes the task with its runs, chat and cost from the app; GitHub is untouched. Cancel a task an agent is working on first. An item that is still open comes back as a new task when it changes or when its repository is enabled again. |
| **Chat** | Every task CraftOps works on has a chat, on desktop and mobile: write to the agent, attach photos or files. While it works, a message is queued for the end of its turn, or **Send now** stops the turn so it reads it at once. The chat also shows the agent at work as it happens: what it says, and each file it reads, command it runs and edit it makes. Opening the chat in the middle of a run shows that run from its start (its last 500 lines). When the run ends, its answer takes the place of the steps; the Logs tab keeps the end of the log. |
| **Screen control** | Off by default; Rules → Screen, for every repository or one. An agent can then see the screen of the computer the server runs on and use its mouse and keyboard, to open what it built and check it itself. One task at a time, with a glowing border around the screen while an agent has control. Press **Esc** or push the mouse into the top-left corner to take control back: that task is paused until you resume it, and no other task takes the screen for five minutes. A server on Windows, Claude runs. See [docs/security.md](docs/security.md#screen-control-optional-off-by-default). |
| **Claude Code runs** | A Claude run that works on code is Claude Code itself, with your own setup from this computer: your CLAUDE.md, settings, hooks, skills and plugins. The repository's own setup (CLAUDE.md, `.claude`) is loaded too, but only while it is exactly what the base branch has, so a pull request cannot bring instructions or hooks of its own. A change to those files is always held for you. No MCP servers. Details in [docs/providers.md](docs/providers.md#what-a-run-can-touch). |
| **Web access** | On by default; Rules → Web turns it off, for every repository or one. Agents search the web and open public web pages, to read documentation or release notes they have to look up. Without it an agent that needs something from the web asks you for it in the task's chat. What you give up is in [docs/security.md](docs/security.md#web-access-on-by-default). |
| **Why is this waiting?** | Every waiting, blocked or failed task shows its cause in lists and in detail. |
| **Budgets** | Per task, daily and monthly caps in Rules. Enforced by the scheduler: at the cap, no new AI run starts. |
| **Rules** | Global policy plus per-repository overrides (typed YAML), validated server-side, versioned and audited. On mobile, a device paired as admin edits the same settings and turns repositories on and off under Settings → Automation. |
| **Audit** | Activity shows every transition, policy change, pairing and external mutation. |
| **Inbox** | What a person is told about, the latest first, in both apps: a pull request that is ready or merged, a task that is blocked or failed. Entries not shown on that device yet are marked and counted. |
| **Devices** | Settings → Devices: pairing codes with a role (viewer / operator / admin), revoke any device. |

### Working toward feature parity

When enabling any repository on desktop or iPhone, fill in **Reference app** to start continuous discovery. A public product name is enough. Leave the field blank to skip research. Each repository keeps its own reference, progress and settings when you disable and re-enable it.

For an existing repository, open **Compare reference app**. You can specify a version, leave **Focus** blank to cover the whole product or narrow it to a workflow such as keyboard shortcuts. Use public search terms only. Comparisons require a live server and web access for the repository. Roadmap scans and comparisons use the planning model in Rules, which defaults to Codex `gpt-6.2-astra` with high reasoning effort.

**Start comparison** runs a single read-only scan. The agent checks public sources against local code, tests, planning documents, open issues and PRs. A report needs at least two distinct searches and two distinct HTTPS pages. CraftOps filters duplicate titles and excludes gaps without a matching source. Check the cited evidence and acceptance tests when reviewing proposals. An empty report means the agent found no new supported gaps in the areas it checked. Other workflows may still differ.

**Keep finding gaps** enables continuous discovery for that repository. The first scan maps workflows from the reference product’s public documentation. Later scans rotate through the areas it found, using general workflow topics when no specific headings are available. Set **Open gap target** from 10 to 500, with a default of 100. Each scan adds up to 30 proposals. Research pauses at the target and resumes as proposals and active work leave the backlog. Empty scans increase the delay. Each repository can start up to 24 scheduled scans in a rolling 24 hours, subject to its budgets and available agents.

**Start new proposals automatically** is optional. It requires **Automatic** work and **Draft PRs** in Repositories. Only new proposals from scheduled scans join the queue automatically, with the usual validation, review and merge rules. One-time scans still wait for you to choose what to build. **Stop discovery** ends scheduled research and preserves existing proposals.

To update the repository’s planning documents, open a comparison report, choose **Draft roadmap update**, edit the instructions and create the task. The documentation change follows the same review process as other work.

## Repository layout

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

## Development

```sh
pnpm test         # all unit and integration tests (no network, no credentials)
pnpm typecheck    # every package
pnpm lint         # oxlint
pnpm check        # all three
```

Tests use fake ports, temporary SQLite files and real temporary git repositories. They never touch GitHub or a provider. Conventions: [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

GitHub Actions workflows are intentionally not included yet; the planned build matrix is described in [docs/desktop-build.md](docs/desktop-build.md).

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| "The server cannot be reached" in the app | The orchestrator is not running or the URL is wrong. Run `pnpm demo`, or check `GET /api/v1/health`. |
| Demo code rejected | `DEMO-DEMO` works only against a demo-mode server bound to loopback, from the same machine. For a phone, use a pairing code. |
| Server refuses to start: "non-loopback bind without TLS" | Set `CRAFTOPS_TLS_CERT`/`CRAFTOPS_TLS_KEY`, or for a Tailscale address set `CRAFTOPS_TRUSTED_PRIVATE_NETWORK=1`. |
| Live mode refuses to start | The message lists what is missing (usually: run `gh auth login`). |
| Task is "Blocked" | Read its cause. Fix the underlying issue, then **Retry**. Common: restricted path touched, revision limit reached, credentials rejected. |
| Task is "Set aside" | Triage found no work for an agent in the issue; its cause says why. Nothing is asked of you. **Retry** has an agent try anyway, and a message in its chat does the same with your instructions. Find these under the status filter **Set aside**. |
| Task is blocked with "Needs your approval" | An agent could do the issue, but a rule file of the repository leaves that kind of work to you (for example a feature outside the scope it names). The task's chat says what is asked. **Approve** sends it to work; **Cancel** ends it. A task you started or retried yourself is not asked about. |
| Task is "Waiting for the reporter" | The reporter was asked on the issue for what is missing (the question is in the task's chat). It continues when a person other than your account answers there, or when you **Retry** it or write in its chat. |
| Task waits on scope | Another writer holds a shared file. With sharing on, the reservation ends after editing. With sharing off, the entire task scope stays reserved through merge or closure. |
| PR stuck in "Waiting for CI" | A required check has not reported. CraftOps never marks a PR ready on missing evidence by itself. To go on without the checks, press **Skip CI** on the task (desktop and mobile): it asks first, and applies to that commit only. |
| A reviewed PR says "CI failed on … — not fixed by CraftOps, waiting for a new commit" | A check failed on a commit the review approved, and the rules do not let CraftOps fix it: the fixing rules are off, the fix rounds are used up, or the fix would have had to change a restricted path such as `.github/`. Its comment on the PR names the check. Push a fix, or run the check again if it was a fluke: the comment follows. |
| Blocked on "Revision limit reached", or your own PR says "CraftOps stopped fixing it" | The review still sent the change back after `review.maxRevisions` rounds. Press **Retry**: the rounds start over. Someone else's PR waits for its author instead. |
| "Waiting for #… to complete — #… is blocked and needs you first" | The task it waits for is blocked. Retry or settle that one; the waiting task goes on by itself once it is merged. |
| Agents idle, queue not empty | Automation paused, budget cap reached, or provider backoff — the top bar and each task say which. |
| Unauthorized after it worked | The device was revoked or its token expired (90 days). Pair again. |

## Status

What is verified, what is not, and known limitations: [docs/REPORT.md](docs/REPORT.md).
