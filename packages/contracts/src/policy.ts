import { z } from 'zod';

/**
 * Enforced in code, never configurable, and never influenced by issue/PR/tool content.
 * The policy engine and the publication gate assert these on every mutation.
 */
export const HARD_RULES = {
  pushToProtectedBranch: false,
  forcePush: false,
  squashOrRebasePrs: false,
  workerCanPublish: false,
  expandRepositoryPermissions: false,
  maxConcurrentAgents: 50,
  /** revision loops can be lowered by policy but never raised above this */
  maxRevisionsCeiling: 20,
} as const;

/**
 * Models offered in the Rules editors. Codex choices follow its visible model list (2026-12-15).
 * `default` is the model the provider's own app is set to. Any other id can still be written in the YAML.
 */
export const MODEL_IDS: Readonly<Record<string, readonly string[]>> = {
  claude: ['default', 'claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
  codex: ['default', 'gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-luna'],
};

const RoleModel = z.object({
  provider: z.enum(['claude', 'codex', 'mock']),
  model: z.string().describe('The model this role runs on. "default" is the one the provider’s own app is set to.'),
  reasoningEffort: z.enum(['low', 'medium', 'high']).optional(),
});
export type RoleModel = z.infer<typeof RoleModel>;

/** Every field has a default so `Policy.parse({})` is the shipped preset. `.describe()` text is shown in the Rules editor. */
export const Policy = z.object({
  // first, so the Rules editors open on it: what CraftOps works on is the first thing to decide
  eligibility: z
    .object({
      workflows: z
        .object({
          issues: z.boolean().default(true).describe('Work on issues: plan, implement and open a pull request for every issue that is picked up.'),
          communityPrs: z.boolean().default(true).describe('Review pull requests that people open. With issues also on, CraftOps does both at the same time.'),
          myPrs: z.boolean().default(true).describe('When reviewing pull requests, also review the ones you opened yourself. Only matters when CraftOps is signed in to GitHub as you.'),
        })
        .prefault({}),
      issuesNeedLabel: z.boolean().default(true).describe('Pick up an issue only when it carries a trusted label. Off = every open issue is picked up, whoever wrote it. On a public repository anyone can then give the agents work, so turn it off only where you watch what they open.'),
      trustedLabels: z.array(z.string()).default(['agent']).describe('While issues need a label, they are only picked up when they carry one of these. GitHub lets only people with triage access apply labels.'),
      blockedLabels: z.array(z.string()).default(['wontfix', 'needs-discussion', 'security']).describe('Work carrying any of these labels is never picked up.'),
      prioritizeCommunityPrs: z.boolean().default(true).describe('Review contributor pull requests before starting new issue work of the same priority.'),
      priorityLabels: z.record(z.string(), z.number().int().min(0).max(3)).default({ 'priority: urgent': 0, 'priority: high': 1, 'priority: low': 3 }).describe('Label → priority (0 urgent … 3 low). Unlabelled work is Medium.'),
    })
    .prefault({}),
  concurrency: z
    .object({
      global: z.number().int().min(1).max(HARD_RULES.maxConcurrentAgents).default(2).describe('Maximum AI agents running at once across all repositories, including triage and review.'),
      perRepo: z.number().int().min(1).max(HARD_RULES.maxConcurrentAgents).default(2).describe('Maximum AI agents running at once in a single repository.'),
      perProvider: z.record(z.string(), z.number().int().min(0)).default({}).describe('Optional cap per provider, e.g. { codex: 1 }.'),
      validation: z.number().int().min(1).max(8).default(1).describe('Deterministic validation jobs (build/test) running at once. These use CPU, not AI slots.'),
      builds: z.number().int().min(1).max(16).default(2).describe('Build and test commands the agents themselves run at once, across all repositories. The others wait their turn before they start, so a few finish quickly instead of many starving each other. One build is also held to its share of the processor cores.'),
      buildCommands: z
        .array(z.string())
        .default(['cargo build', 'cargo test', 'cargo check', 'cargo clippy', 'cargo run', 'cargo bench', 'cargo doc', 'cargo nextest', 'cargo xtask', 'npm test', 'npm run', 'pnpm test', 'pnpm build', 'pnpm run', 'yarn test', 'yarn build', 'tsc', 'vitest', 'jest', 'go build', 'go test', 'make', 'gradle', 'gradlew', 'mvn', 'dotnet build', 'dotnet test', 'pytest', 'xcodebuild'])
        .describe('What counts as a build or test command of an agent: a command that starts with one of these waits for a build slot.'),
      shareFiles: z.boolean().default(true).describe('Tasks that touch the same files work at the same time. A pull request that then conflicts with its base branch gets the base merged in and the conflict resolved. When off, a task waits until the other one is merged or closed. The files under paths.coarseLock are changed by one task at a time either way.'),
    })
    .prefault({}),
  budgets: z
    .object({
      perTaskUsd: z.number().min(0).default(5).describe('A task is parked when its spend reaches this amount.'),
      dailyUsd: z.number().min(0).default(25).describe('No new AI runs start once today’s spend reaches this amount.'),
      monthlyUsd: z.number().min(0).default(300).describe('No new AI runs start once this month’s spend reaches this amount.'),
      alertAtFraction: z.number().min(0).max(1).default(0.8).describe('Send a cost alert when spend crosses this fraction of a limit.'),
      perRunMinutes: z.number().min(1).default(30).describe('Active minutes per agent run. Waiting in the local build queue can add up to the same duration, capped at 60 extra minutes.'),
      perRunTurns: z.number().int().min(1).default(60).describe('Hard turn limit for a single agent run.'),
    })
    .prefault({}),
  branches: z
    .object({
      protected: z.array(z.string()).default(['main', 'master', 'release/*']).describe('Branches the service can never push to. The repository default branch is always protected.'),
      botPrefix: z.string().default('agent/').describe('Prefix for branches the service owns. Its own work is only ever pushed to branches with this prefix.'),
    })
    .prefault({}),
  paths: z
    .object({
      restricted: z.array(z.string()).default(['.github/', '**/*.pem', '**/.env*', 'infra/secrets/']).describe('A change touching these paths is parked for a human instead of published. A pull request that changes one itself can still be fixed by commits that change none, and is never merged by CraftOps. The agent setup of a repository (CLAUDE.md, .claude, .mcp.json) is always treated this way, listed here or not.'),
      coarseLock: z.array(z.string()).default(['package.json', 'pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'Cargo.lock', '**/migrations/']).describe('Shared files only one task may change at a time, also where tasks otherwise work on the same files side by side (concurrency.shareFiles).'),
    })
    .prefault({}),
  validation: z
    .object({
      commands: z
        .array(z.object({ name: z.string(), run: z.string(), required: z.boolean().default(true), timeoutMinutes: z.number().min(1).default(15) }))
        .default([])
        .describe('Commands run in the isolated workspace before any review tokens are spent. Empty = no local validation; publishing then depends on the repository’s required CI passing.'),
      requireCi: z.boolean().default(true).describe('Wait for the repository’s required CI checks before marking a PR ready for merge review.'),
      runContributorCode: z
        .enum(['never', 'container_only', 'host'])
        .default('never')
        .describe(
          'Whether code from other people’s pull requests may be executed. "never" = their pull requests are only read. "container_only" = the validation commands run on them inside a container. "host" = a pull request that CraftOps fixes (publishing.fixReviewedPrs) or brings up to date with its base branch is built and checked directly on this computer, under your account, whoever wrote it: its code can then run anything here. It is read and reviewed first, and one the review hands to a human is never run.',
        ),
    })
    .prefault({}),
  review: z
    .object({
      required: z.boolean().default(true).describe('Require an independent review before a draft PR is opened.'),
      screenContributors: z.boolean().default(true).describe('Before spending review tokens, wait for the author to clear failed CI or conflicts CraftOps cannot fix. Pending checks run alongside review.'),
      codeRabbit: z.enum(['off', 'blocking', 'all']).default('blocking').describe('Wait for unresolved CodeRabbit threads on community PRs. Blocking covers major and critical findings. All requires verified thread status before merging.'),
      maxRevisions: z.number().int().min(0).max(HARD_RULES.maxRevisionsCeiling).default(10).describe('How many times the implementer may revise after review findings, or a failing check, before the task is blocked and waits for you.'),
      strictRounds: z.number().int().min(1).max(HARD_RULES.maxRevisionsCeiling + 1).default(2).describe('How many rounds of review hold a change CraftOps wrote to every "major" finding. After them only a "blocking" finding sends it back: what is left is fixed in a follow-up task once the pull request is merged. Set it above the revision limit to never let a major finding through.'),
      escalateComplexReview: z.boolean().default(true).describe('Use the complex-review model for large changes.'),
    })
    .prefault({}),
  retries: z
    .object({
      maxAttempts: z.number().int().min(1).max(10).default(3).describe('Dispatch attempts per task before it is marked failed.'),
      backoffBaseSeconds: z.number().min(1).default(30).describe('First retry delay; doubles each attempt.'),
      backoffMaxSeconds: z.number().min(1).default(1800).describe('Upper bound for retry and rate-limit backoff.'),
      staleLeaseSeconds: z.number().min(10).default(120).describe('A run with no heartbeat for this long is considered dead and its task is re-queued.'),
    })
    .prefault({}),
  models: z
    .object({
      triage: RoleModel.default({ provider: 'claude', model: 'claude-haiku-5-5', reasoningEffort: 'medium' }),
      plan: RoleModel.default({ provider: 'codex', model: 'gpt-6.2-astra', reasoningEffort: 'high' }),
      implement: RoleModel.default({ provider: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'medium' }),
      implementComplex: RoleModel.default({ provider: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'high' }),
      revise: RoleModel.default({ provider: 'codex', model: 'gpt-6.2-astra', reasoningEffort: 'medium' }),
      review: RoleModel.default({ provider: 'codex', model: 'gpt-6.2-sol', reasoningEffort: 'medium' }),
      reviewComplex: RoleModel.default({ provider: 'codex', model: 'gpt-6.3-astra', reasoningEffort: 'high' }),
      allowComplexEscalation: z.boolean().default(true).describe('Use higher effort for large implementations within the task budget.'),
      adaptive: z.boolean().default(true).describe('Route new work between signed-in subscriptions using quota and recent results in this repository. Turn off for fixed assignments and the explicit secondary only.'),
      reviewReservePercent: z.number().int().min(0).max(90).default(20).describe('Reserve this percentage of Codex quota for reviews. New background work switches to Claude or waits when the reserve is reached. Active runs finish normally.'),
      trial: RoleModel.default({ provider: 'codex', model: 'gpt-6.3-astra', reasoningEffort: 'medium' }),
      trialPercent: z.number().int().min(0).max(50).default(10).describe('Share of new, non-complex implementations to try on the comparison model when quota is healthy. Each task runs once. Set to zero to disable the comparison.'),
      secondary: z
        .object({
          provider: z
            .enum(['none', 'claude', 'codex', 'mock'])
            .default('none')
            .describe('Where the work of every role goes while its own provider is out: the subscription’s quota is used up, or it is rate limited. "none" = the work waits. It goes back to the usual provider by itself once that answers again. The secondary has to be signed in on the server too.'),
          model: z.string().default('default').describe('The model used on the secondary provider. "default" is the one the provider’s own app is set to.'),
        })
        .prefault({}),
    })
    .prefault({}),
  publishing: z
    .object({
      commitFormat: z.string().default('{type}: {summary} (#{issue})').describe('Commit message template.'),
      prTitle: z.string().default('{summary} (#{issue})').describe('Draft PR title template.'),
      prBodyTemplate: z.string().default('Closes #{issue}\n\n{summary}\n\n## Validation\n{validation}\n\n## Review\n{review}').describe('Draft PR body template.'),
      autoMerge: z
        .boolean()
        .default(false)
        .describe('Merge CraftOps pull requests after independent approval and required checks on the exact commit. Every merge keeps the original commits and authors. If GitHub blocks merge commits, the PR stays open.'),
      autoMergeReviewedPrs: z
        .boolean()
        .default(false)
        .describe(
          'Merge community pull requests with a merge commit that keeps the original history. The exact commit needs review approval and any required CI checks. Without required CI, review alone decides, so leave this off for repositories that accept outside contributions. Restricted files always require a human.',
        ),
      deleteMergedBranches: z
        .boolean()
        .default(true)
        .describe('Delete the branch of a pull request once it is merged: CraftOps’s own branch after any merge, someone else’s only when CraftOps merged the pull request itself. Never a branch in a fork, a protected branch, one that got new commits since, or one an open pull request still builds on. Off = branches stay.'),
      fixReviewedPrs: z
        .boolean()
        .default(false)
        .describe(
          'Fix someone else’s pull request itself: what its review says must change, and a CI check that fails on a commit the review approved. The fix is reviewed like any change, then pushed as new commits on top of theirs, never as a force push. Only works with validation.runContributorCode set to "host", because building and checking the fix runs the pull request’s code on this computer. Off = the author is told what to change, and which check failed, and you can still have one pull request fixed with Take over on its task. A pull request the review approved that only conflicts with its base branch is brought up to date either way, the same way and under the same condition. So is a pull request you opened yourself, when CraftOps is signed in to GitHub as you: it is fixed either way, because there is no other author to ask.',
        ),
      postReviewComments: z.boolean().default(false).describe('Post review feedback on contributor PRs as a single comment. Off = feedback stays in CraftOps.'),
      preflightComment: z.string().max(1500).default('').describe('Optional GitHub message when a community PR needs attention before review. Use {reason} for the next step. Blank keeps these notices local. Requires posting review comments.'),
      askReporters: z
        .boolean()
        .default(false)
        .describe(
          'When an issue cannot be worked on without something only its reporter knows (steps to reproduce, the version, what they expected), ask them in one comment on the issue, at most twice per issue. The task waits for the reporter and continues when someone answers there. Off = such a task is blocked, or set aside, with the open questions.',
        ),
      firstContactNote: z.string().default('').describe('A line added to the posted review of a pull request whose author you have never replied to before, for example an invitation to your community chat. Empty = nothing is added.'),
    })
    .prefault({}),
  features: z
    .object({
      documents: z
        .array(z.string())
        .default([])
        .describe(
          'Repository paths for the planning model to read, such as ROADMAP.md or docs/parity.md. Leave empty to discover roadmap, parity, TODO and plan documents automatically. Each scan lists its sources.',
        ),
    })
    .prefault({}),
  screen: z
    .object({
      control: z
        .boolean()
        .default(false)
        .describe(
          'Let agents see the screen and use the mouse and keyboard of the computer the server runs on, so they can open the software they work on and check it themselves (a server on Windows, Claude runs). One task at a time: a glowing border around the screen shows that an agent has control. Press Esc or push the mouse into the top-left corner to take control back; that pauses the task. Browsers can only be looked at, and terminals, editors and this app cannot be typed into. What an agent opens runs on this computer as you, so leave this off for repositories that take pull requests from strangers.',
        ),
    })
    .prefault({}),
  web: z
    .object({
      access: z
        .boolean()
        .default(true)
        .describe(
          'Agents search the web and open public web pages by themselves, to read documentation, release notes or an error message they have to look up (runs that have a workspace; Claude searches and opens pages, Codex searches). Addresses on this computer or its network are refused, and so are shell commands that reach the network. What you give up: a page, an issue or a file can tell an agent to send what it can read to a web address. Turn it off for a private repository that takes issues or pull requests from strangers. Off = an agent that needs something from the web asks you for it in the task’s chat.',
        ),
    })
    .prefault({}),
  storage: z
    .object({
      locations: z
        .array(z.string().regex(/^([A-Za-z]:[\\/]|\/)/, 'Give the whole path of the folder, for example D:\\CraftOps'))
        .default([])
        .describe(
          'More folders for the working copies of tasks, one per line, on other drives of the computer the server runs on (for example D:\\CraftOps). A new working copy goes where the most space is free, and one on a drive that is nearly full moves there before its next run, unless it holds work that is not committed yet. Empty = everything stays in the server’s own data folder. Only the global rules are read for this.',
        ),
    })
    .prefault({}),
  notifications: z
    .object({
      prReady: z.boolean().default(true),
      blocker: z.boolean().default(true),
      failure: z.boolean().default(true),
      merged: z.boolean().default(true),
      costThreshold: z.boolean().default(true),
      health: z.boolean().default(true),
      minIntervalSeconds: z.number().min(0).default(60).describe('Minimum gap between two pushes of the same kind for the same task.'),
    })
    .prefault({}),
});
export type Policy = z.infer<typeof Policy>;
export const DEFAULT_POLICY: Policy = Policy.parse({});

export const PolicyVersion = z.object({
  version: z.number().int(),
  /** null = global policy */
  repoId: z.string().nullable(),
  yaml: z.string(),
  author: z.string(),
  createdAt: z.string(),
  note: z.string().nullable(),
});
export type PolicyVersion = z.infer<typeof PolicyVersion>;

export const PolicyIssue = z.object({ path: z.string(), message: z.string() });
export type PolicyIssue = z.infer<typeof PolicyIssue>;

/** every file goes into the agents' instructions on each run, so the total stays bounded */
export const RULE_FILE_LIMITS = { files: 10, name: 80, text: 10_000 } as const;
/** Which work a rule file is read for: all of it, or one kind of task (the other values are task kinds). */
export const RuleFileScope = z.enum(['all', 'issue', 'pr_review', 'feature']);
export type RuleFileScope = z.infer<typeof RuleFileScope>;
export const RULE_FILE_SCOPE_LABELS: Record<RuleFileScope, string> = { all: 'All work', issue: 'Issues', pr_review: 'Pull request reviews', feature: 'Features' };
/**
 * Instructions an admin writes in their own words, for every repository (the global policy) or for one.
 * The agents working on a task read every file that applies to it.
 */
export const RuleFile = z.object({ name: z.string().max(RULE_FILE_LIMITS.name), text: z.string().max(RULE_FILE_LIMITS.text), appliesTo: RuleFileScope.default('all') });
export type RuleFile = z.infer<typeof RuleFile>;
export const RuleFiles = z.array(RuleFile).max(RULE_FILE_LIMITS.files);
/** An empty rule file under a name no other file has, so adding one never blocks saving. */
export function newRuleFile(files: readonly RuleFile[]): RuleFile {
  const taken = new Set(files.map((file) => file.name.trim().toLowerCase()));
  let n = files.length + 1;
  while (taken.has(`rules ${n}`)) n += 1;
  return { name: `Rules ${n}`, text: '', appliesTo: 'all' };
}

/** What a list of rule files is for, as the editors say it. `global`: the global policy's list, otherwise one repository's. */
export const ruleFilesHelp = (global: boolean) =>
  global
    ? 'Your own rules for every repository, in plain words. The agents read every file that applies to their task.'
    : 'Your own rules for this repository, in plain words. The agents working here read every file that applies to their task, after the global ones.';

/** Why these rule files cannot be saved, or null. One check for the server and both editors. */
export function ruleFilesProblem(files: readonly RuleFile[]): string | null {
  const seen = new Set<string>();
  for (const { name } of files) {
    const key = name.trim().toLowerCase();
    if (!key) return 'Every rule file needs a name.';
    if (seen.has(key)) return `Two rule files are named "${name.trim()}". Give each its own name.`;
    seen.add(key);
  }
  return null;
}
