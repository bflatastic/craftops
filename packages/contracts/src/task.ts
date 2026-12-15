import { z } from 'zod';
import { MAX_PARITY_AREAS } from './coverage';

/** Durable task lifecycle. The orchestrator is the only writer; every change goes through `canTransition`. */
export const TASK_STATES = [
  'discovered',
  'triaged',
  'queued',
  'planning',
  'implementing',
  'validating',
  'reviewing',
  'revising',
  'draft_pr',
  'waiting_ci',
  'ready_for_merge',
  'changes_requested',
  'completed',
  'waiting_dependency',
  'waiting_scope_lock',
  'paused',
  'rate_limited',
  'blocked',
  'waiting_reporter',
  'set_aside',
  'failed',
  'cancelled',
  'superseded',
  'closed',
] as const;
export const TaskState = z.enum(TASK_STATES);
export type TaskState = z.infer<typeof TaskState>;

/** States in which a worker (AI agent or deterministic validation) is executing for the task. */
export const ACTIVE_STATES = ['planning', 'implementing', 'validating', 'reviewing', 'revising'] as const satisfies readonly TaskState[];
/** States that need nothing further from the service. `failed` is retryable, so it is not terminal. */
export const TERMINAL_STATES = ['completed', 'cancelled', 'superseded', 'closed'] as const satisfies readonly TaskState[];
/** States that need a human to look. */
export const ATTENTION_STATES = ['blocked', 'failed', 'ready_for_merge'] as const satisfies readonly TaskState[];
/**
 * States in which nothing runs or is lined up for a task until someone acts: you retry it, or the reporter of its issue
 * answers. `waiting_reporter`: the reporter was asked on the issue for what is missing. `set_aside`: not something the
 * agents take on (a discussion, a wish list, a defect somewhere else), so it does not ask for your attention either.
 */
export const PARKED_STATES = ['blocked', 'failed', 'waiting_reporter', 'set_aside'] as const satisfies readonly TaskState[];

const includes = (list: readonly TaskState[], s: TaskState) => list.includes(s);
export const isActive = (s: TaskState) => includes(ACTIVE_STATES, s);
export const isTerminal = (s: TaskState) => includes(TERMINAL_STATES, s);
export const isParked = (s: TaskState) => includes(PARKED_STATES, s);

/** Reachable from every non-terminal state (operator action, policy park, an agent that stops, upstream close, crash budget). */
const UNIVERSAL: readonly TaskState[] = ['paused', 'blocked', 'waiting_reporter', 'set_aside', 'failed', 'cancelled', 'superseded', 'closed'];

/**
 * Forward edges. Active states may also fall back to `queued`: that is the recovery edge used when a
 * lease expires or a run is cancelled, so interrupted work is re-dispatched rather than lost.
 */
const EDGES: Record<TaskState, readonly TaskState[]> = {
  discovered: ['triaged'],
  triaged: ['queued', 'waiting_dependency'],
  // issue tasks go to planning; pr_review tasks go straight to validating (read-only inspection)
  queued: ['planning', 'validating', 'waiting_dependency', 'waiting_scope_lock', 'rate_limited'],
  planning: ['implementing', 'queued', 'rate_limited'],
  implementing: ['validating', 'waiting_scope_lock', 'queued', 'rate_limited'],
  validating: ['reviewing', 'revising', 'queued', 'changes_requested'],
  // pr_review tasks end a review at ready_for_merge (approved) or changes_requested (waiting for the author)
  reviewing: ['revising', 'draft_pr', 'ready_for_merge', 'changes_requested', 'queued', 'rate_limited'],
  revising: ['validating', 'waiting_scope_lock', 'queued', 'rate_limited'],
  draft_pr: ['waiting_ci', 'ready_for_merge'],
  waiting_ci: ['ready_for_merge', 'revising', 'queued'],
  // queued again when the head SHA moves and the stored review no longer matches; back to waiting_ci when a check of the same commit is re-run
  ready_for_merge: ['completed', 'queued', 'waiting_ci', 'changes_requested'],
  // A confirmed transfer can revise the exact commit that was just reviewed.
  changes_requested: ['queued', 'revising'],
  waiting_dependency: ['queued'],
  waiting_scope_lock: ['queued'],
  rate_limited: ['queued'],
  // resume never re-enters an active state directly: the run was cancelled, so it is re-dispatched.
  // A task that waited for its reporter or was set aside goes back to that: resuming is not a retry.
  paused: ['discovered', 'triaged', 'queued', 'draft_pr', 'waiting_ci', 'ready_for_merge', 'changes_requested', 'waiting_dependency', 'waiting_scope_lock', 'waiting_reporter', 'set_aside'],
  blocked: ['queued'],
  waiting_reporter: ['queued'],
  set_aside: ['queued'],
  failed: ['queued'],
  completed: [],
  cancelled: [],
  superseded: [],
  closed: [],
};

export function canTransition(from: TaskState, to: TaskState): boolean {
  if (from === to || isTerminal(from)) return false;
  return EDGES[from].includes(to) || UNIVERSAL.includes(to);
}

/** Where `resume` sends a paused task, given the state it was paused from. */
export function resumeTarget(pausedFrom: TaskState | null): TaskState {
  if (!pausedFrom || isActive(pausedFrom) || !EDGES.paused.includes(pausedFrom)) return 'queued';
  return pausedFrom;
}

/**
 * `issue` and `pr_review` come from GitHub. A `roadmap` task reads a repository's planning documents and lists what is still
 * to build; each entry becomes a `feature` task, which exists only here until its pull request opens. A person can also
 * write a `feature` themselves, or a `fix`: a defect described in their own words, worked on by the rules for issues.
 */
export const TaskKind = z.enum(['issue', 'pr_review', 'feature', 'fix', 'roadmap']);
export type TaskKind = z.infer<typeof TaskKind>;
/** Work with no item on GitHub until its pull request opens: what it is to do is kept with the task (`brief`, and its chat). */
export const madeHere = (task: { kind?: TaskKind }): boolean => task.kind === 'feature' || task.kind === 'fix';
/** Work that is implemented here and gets its own pull request, as opposed to looking at someone else's. */
export const ownWork = (task: { kind: TaskKind }): boolean => task.kind === 'issue' || madeHere(task);
export const KIND_LABELS: Record<TaskKind, string> = { issue: 'Issue', pr_review: 'PR review', feature: 'Feature', fix: 'Bug fix', roadmap: 'Roadmap' };
/** What a task's `url` opens on GitHub. */
export const KIND_SOURCE: Record<TaskKind, string> = { issue: 'Issue', pr_review: 'Pull request', feature: 'Source', fix: 'Repository', roadmap: 'Repository' };
/** How a task is named in a line of text: GitHub's number for what comes from there, its own count for the rest. */
export const taskRef = (task: { kind: TaskKind; number: number }): string => (madeHere(task) || task.kind === 'roadmap' ? `${KIND_LABELS[task.kind]} ${task.number}` : `#${task.number}`);

/** 0 = urgent … 3 = low. */
export const Priority = z.number().int().min(0).max(3);
export const PRIORITY_LABELS = ['Urgent', 'High', 'Medium', 'Low'] as const;

export const Usage = z.object({
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  cacheReadTokens: z.number().int().nonnegative().default(0),
  cacheWriteTokens: z.number().int().nonnegative().default(0),
  costUsd: z.number().nonnegative().default(0),
  /** true when cost was derived from a price table instead of reported by the provider */
  estimated: z.boolean().default(false),
});
export type Usage = z.infer<typeof Usage>;
export const ZERO_USAGE: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, estimated: false };
export const addUsage = (a: Usage, b: Usage): Usage => ({
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
  cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
  costUsd: a.costUsd + b.costUsd,
  estimated: a.estimated || b.estimated,
});

export const Task = z.object({
  id: z.string(),
  repoId: z.string(),
  kind: TaskKind,
  /** GitHub issue or PR number this task tracks; a feature or roadmap task counts for itself within its repository */
  number: z.number().int(),
  title: z.string(),
  /** Feature or fix instructions, or the public reference product and optional focus on a comparison roadmap. */
  brief: z.string().nullable(),
  /** Private goal of a manual task breakdown. Kept separate from public reference searches. */
  planRequest: z.string().nullable().optional(),
  /** the open issue a feature answers, when there is one: its pull request closes that issue; null for everything else */
  closesIssue: z.number().int().nullable(),
  url: z.string(),
  author: z.string(),
  /** true when the source PR's head branch is owned by someone other than the bot */
  contributorOwned: z.boolean(),
  labels: z.array(z.string()),
  state: TaskState,
  /** plain-language cause of the current state; always set for waiting/blocked/failed */
  stateReason: z.string().nullable(),
  pausedFrom: TaskState.nullable(),
  /** when someone started the task, or its first work run began; null = nothing has been asked for yet (see `awaitsStart`) */
  startedAt: z.string().nullable(),
  priority: Priority,
  /** set by triage; drives optional model escalation */
  complexity: z.enum(['small', 'medium', 'large']).nullable(),
  /** path prefixes reserved while the task is active, e.g. ["src/canvas/", "package.json"]; ["*"] = whole repo */
  scope: z.array(z.string()),
  /** task ids that must reach a terminal/merge-ready state first */
  dependsOn: z.array(z.string()),
  plan: z.string().nullable(),
  baseRef: z.string().nullable(),
  baseSha: z.string().nullable(),
  /** bot-owned working branch (issue tasks) or the contributor head ref (pr_review tasks) */
  branch: z.string().nullable(),
  headSha: z.string().nullable(),
  /** commit the stored validation evidence was produced on */
  validatedSha: z.string().nullable(),
  /** commit the stored review verdict applies to */
  reviewedSha: z.string().nullable(),
  reviewVerdict: z.enum(['approve', 'request_changes', 'needs_human']).nullable(),
  prNumber: z.number().int().nullable(),
  prUrl: z.string().nullable(),
  /** completed implement→review revision loops */
  revision: z.number().int(),
  /** dispatch attempts consumed (crash/retry budget) */
  attempts: z.number().int(),
  usage: Usage,
  policyVersion: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** when the issue or pull request was opened on GitHub. Null for work that exists only here, and for a task from before this was kept until GitHub is asked */
  openedAt: z.string().nullable(),
  /** when the task reached the state it ended in: merged, closed, cancelled */
  finishedAt: z.string().nullable(),
  /** bumped on every write; clients drop older copies */
  version: z.number().int(),
});
export type Task = z.infer<typeof Task>;
/** Since when the work exists: opened on GitHub, or made here. */
export const openedAtOf = (task: Pick<Task, 'openedAt' | 'createdAt'>): string => task.openedAt ?? task.createdAt;

// Reconciliation records a merge observed before ready_for_merge as closed. Existing rows keep this reason.
const MERGED_EARLY = 'was merged before CraftOps had marked it ready';
export const mergedEarlyReason = (prNumber: number) => `Pull request #${prNumber} ${MERGED_EARLY}`;
export const mergedEarly = (task: Pick<Task, 'state' | 'stateReason'>): boolean =>
  task.state === 'closed' && (task.stateReason?.endsWith(MERGED_EARLY) ?? false);
export const isMergedPullRequest = (task: Pick<Task, 'kind' | 'prNumber' | 'state' | 'stateReason'>): boolean =>
  (task.kind === 'pr_review' || task.prNumber !== null) && (task.state === 'completed' || mergedEarly(task));

/** Count the merged PR rows in full history or any filtered view of it. */
export function mergedCountsByRepo(tasks: readonly Task[], repos: readonly { id: string; enabled: boolean }[] = []): Map<string, number> {
  const counts = new Map<string, number>();
  for (const repo of repos) if (repo.enabled) counts.set(repo.id, 0);
  for (const task of tasks) {
    if (isMergedPullRequest(task)) counts.set(task.repoId, (counts.get(task.repoId) ?? 0) + 1);
  }
  return counts;
}

export const AgentRole = z.enum(['triage', 'implement', 'review', 'validate', 'plan']);
export type AgentRole = z.infer<typeof AgentRole>;
/** Roles that occupy a global AI slot. `validate` is deterministic and has its own limit. */
export const AI_ROLES = ['triage', 'implement', 'review', 'plan'] as const satisfies readonly AgentRole[];

export const Provider = z.enum(['claude', 'codex', 'mock', 'none']);
export type Provider = z.infer<typeof Provider>;

export const FailureClass = z.enum(['rate_limit', 'quota', 'auth', 'timeout', 'budget', 'invalid_output', 'provider_error', 'validation', 'policy', 'cancelled', 'lease_lost']);
export type FailureClass = z.infer<typeof FailureClass>;

export const Run = z.object({
  id: z.string(),
  taskId: z.string(),
  repoId: z.string(),
  role: AgentRole,
  /** lifecycle stage the run executes */
  stage: TaskState,
  provider: Provider,
  model: z.string().nullable(),
  status: z.enum(['running', 'succeeded', 'failed', 'cancelled', 'timeout']),
  failureClass: FailureClass.nullable(),
  failureDetail: z.string().nullable(),
  /** commit the run operated on, when known */
  sha: z.string().nullable(),
  /** monotonically increasing fencing token; writes from a stale token are rejected */
  fencingToken: z.number().int(),
  sessionRef: z.string().nullable(),
  lastActivity: z.string().nullable(),
  usage: Usage,
  startedAt: z.string(),
  heartbeatAt: z.string(),
  endedAt: z.string().nullable(),
});
export type Run = z.infer<typeof Run>;

export const Severity = z.enum(['blocking', 'major', 'minor', 'nit']);
export const Finding = z.object({
  id: z.string(),
  taskId: z.string(),
  runId: z.string(),
  sha: z.string(),
  severity: Severity,
  file: z.string().nullable(),
  line: z.number().int().nullable(),
  title: z.string(),
  rationale: z.string(),
  suggestion: z.string().nullable(),
  /** open until a later revision's review no longer reports it, or a follow-up task takes it on */
  status: z.enum(['open', 'addressed', 'dismissed']),
});
export type Finding = z.infer<typeof Finding>;

export const Check = z.object({
  id: z.string(),
  taskId: z.string(),
  /** evidence is only valid for this exact commit */
  sha: z.string(),
  name: z.string(),
  source: z.enum(['local', 'ci']),
  required: z.boolean(),
  status: z.enum(['pending', 'passed', 'failed', 'skipped']),
  command: z.string().nullable(),
  durationMs: z.number().nullable(),
  outputTail: z.string().nullable(),
  url: z.string().nullable(),
  finishedAt: z.string().nullable(),
});
export type Check = z.infer<typeof Check>;

export const ChangedFile = z.object({
  path: z.string(),
  status: z.enum(['added', 'modified', 'deleted', 'renamed']),
  additions: z.number().int(),
  deletions: z.number().int(),
});
export type ChangedFile = z.infer<typeof ChangedFile>;

export const Actor = z.object({
  kind: z.enum(['system', 'user', 'agent', 'github']),
  id: z.string(),
});
export type Actor = z.infer<typeof Actor>;

/** Append-only audit/timeline record. */
export const ActivityEvent = z.object({
  id: z.string(),
  seq: z.number().int(),
  ts: z.string(),
  /** dotted type, e.g. task.transition, run.started, policy.updated, github.webhook, publication.created, server.paused */
  type: z.string(),
  level: z.enum(['info', 'warn', 'error']),
  repoId: z.string().nullable(),
  taskId: z.string().nullable(),
  runId: z.string().nullable(),
  actor: Actor,
  message: z.string(),
  /** structured payload: from/to/reason for transitions, evidence ids, etc. */
  data: z.record(z.string(), z.unknown()),
  correlationId: z.string().nullable(),
});
export type ActivityEvent = z.infer<typeof ActivityEvent>;

/** The state changes a person is told about: each is a push notification and an inbox entry. `pull`: worded by its pull request. */
export const NOTICES: Partial<Record<TaskState, { kind: 'prReady' | 'merged' | 'blocker' | 'failure'; title: string; pull?: true }>> = {
  ready_for_merge: { kind: 'prReady', title: 'PR ready for your review', pull: true },
  // a task completes only on a merge, by CraftOps or by someone on GitHub
  completed: { kind: 'merged', title: 'Pull request merged', pull: true },
  blocked: { kind: 'blocker', title: 'Task blocked' },
  failed: { kind: 'failure', title: 'Task failed' },
};
export const NOTICE_STATES = Object.keys(NOTICES) as TaskState[];
export function noticeOf(state: TaskState, task: Pick<Task, 'number' | 'prNumber' | 'title'>, reason: string | null) {
  const notice = NOTICES[state];
  if (!notice) return null;
  return { kind: notice.kind, title: notice.title, body: notice.pull ? `#${task.prNumber ?? task.number} ${task.title}` : reason ? `${task.title}: ${reason}` : task.title };
}
/** The state an event told a person about, when it is such a transition. */
export const noticeState = (event: Pick<ActivityEvent, 'type' | 'data'>): TaskState | null =>
  event.type === 'task.transition' && NOTICE_STATES.includes(event.data.to as TaskState) ? (event.data.to as TaskState) : null;
/** The inbox entries among these events. */
export const noticesIn = (events: ActivityEvent[]) => events.filter((event) => event.taskId !== null && noticeState(event) !== null);
/** `seen`: when the newest entry a device has shown happened (ms). A time, not an event number, so it holds for any server. */
export const noticeIsNew = (event: Pick<ActivityEvent, 'ts'>, seen: number) => Date.parse(event.ts) > seen;
export const unreadNotices = (events: ActivityEvent[], seen: number) => noticesIn(events).reduce((n, event) => n + (noticeIsNew(event, seen) ? 1 : 0), 0);

const searchTerm = z.string().trim().regex(/^[^\p{Cc}\p{Cf}]*$/u, 'Use a single line of public search terms.');
export const ReferenceApp = z.strictObject({
  product: searchTerm.min(2, 'Enter a public product name.').max(100),
  focus: searchTerm.max(180).optional(),
});
export type ReferenceApp = z.infer<typeof ReferenceApp>;

export const ParitySettings = ReferenceApp.extend({
  target: z.number().int().min(10).max(500),
  autoStart: z.boolean(),
});
export type ParitySettings = z.infer<typeof ParitySettings>;
export const ParityStatus = z.object({
  round: z.number().int().nonnegative(),
  taskId: z.string(),
  nextAt: z.string().nullable(),
  quietRounds: z.number().int().nonnegative(),
  areas: z.array(z.string().max(75)).max(MAX_PARITY_AREAS).optional(),
});
export type ParityStatus = z.infer<typeof ParityStatus>;

/** Proposed and in-progress gaps for this product. Keep the final reference line
 * authoritative, even if the agent's description also includes a reference. */
export function parityBacklog(tasks: readonly Task[], repoId: string, product: string, focus?: string): Task[] {
  const needle = product.trim().toLowerCase();
  const scope = focus?.trim().toLowerCase();
  return tasks.filter((t) => {
    if (t.repoId !== repoId || t.kind !== 'feature' || !t.brief || isTerminal(t.state) || isParked(t.state) || t.state === 'paused') return false;
    const marker = '\n\nReference: ';
    const start = t.brief.lastIndexOf(marker);
    if (start < 0) return false;
    const line = t.brief.slice(start + marker.length).split('\n', 1)[0]!.trim().toLowerCase();
    return scope ? line === needle + ' · ' + scope : line === needle || line.startsWith(needle + ' · ');
  });
}

export const Repo = z.object({
  id: z.string(),
  owner: z.string(),
  name: z.string(),
  defaultBranch: z.string(),
  /** nothing is discovered or run until a repo is explicitly enabled */
  enabled: z.boolean(),
  /** read_only: inspect and report only. draft_pr: may push bot branches and open draft PRs. */
  mode: z.enum(['read_only', 'draft_pr']),
  /** false ("you pick"): a task starts only when someone starts it. true ("automatic"): every eligible issue and pull request is taken on. */
  autoStart: z.boolean(),
  parity: ParitySettings.nullable().optional(),
  parityStatus: ParityStatus.nullable().optional(),
  priority: Priority,
  /** YAML policy override, merged over the global policy */
  policyOverride: z.string().nullable(),
  health: z.enum(['ok', 'degraded', 'unreachable', 'unknown']),
  healthDetail: z.string().nullable(),
  lastSyncedAt: z.string().nullable(),
});
export type Repo = z.infer<typeof Repo>;

export const REPO_MODE_LABELS: Record<Repo['mode'], string> = { read_only: 'Read only', draft_pr: 'Draft PRs' };
/** Exactly what the service may do in a repository in each mode; shown before anything is enabled. */
export const repoGrants = (mode: Repo['mode']): string[] => [
  'read issues, pull requests and code, and pick up eligible work',
  'run AI agents and validation in isolated workspaces (this spends budget)',
  mode === 'draft_pr' ? 'push branches that carry the bot prefix and open DRAFT pull requests' : 'report its findings here — it does not push branches or open pull requests',
];
export const REPO_LIMITS = 'It never pushes to protected branches and never force-pushes. It writes to a contributor’s branch only when you turn on fixing pull requests in Rules, or take one pull request over yourself. A human merges, on GitHub, unless you let CraftOps merge pull requests in Rules.';

/** Shown by both apps before a task is deleted. */
export const DELETE_NOTE =
  'Deleting removes the runs, findings, chat and cost from this app. Nothing on GitHub is changed. An issue or pull request that is still open comes back as a new task when it next changes, or when its repository is enabled again.';

/** Shown by both apps before CI is skipped for a task. */
export const SKIP_CI_NOTE =
  'CraftOps stops waiting for the checks on this commit and treats the pull request as ready. If the rules let CraftOps merge, it is merged without them. A new commit waits for CI again, and checks that GitHub itself requires still apply.';

/** Shown by both apps before someone else's pull request is taken over. */
export const TAKE_OVER_NOTE =
  'CraftOps stops waiting for the author and fixes what the review asked for itself. It reviews the pull request again, then pushes the fixes as new commits on top of theirs, never as a force push, so the pull request and its commits stay the author’s. Where their branch takes no push (a fork that allows no edits), CraftOps opens a pull request of its own that starts from their commits, names them, and credits them as co-author. If the rules let CraftOps merge, the pull request is merged once a review approves it and its checks pass.';

export const WORK_LABELS = { pick: 'You pick', automatic: 'Automatic' } as const;
/** Why the scheduler leaves a task alone in a repository where the user picks the work. */
export const HELD_REASON = 'Waiting for you to start it';
const NEEDS_MORE_THAN_START: readonly TaskState[] = ['paused', ...PARKED_STATES];
/**
 * A task nobody has asked for yet, in a repository where the user picks the work: nothing runs for it, and both apps list
 * it to be started. A paused or parked one is resumed or retried instead, which also starts it.
 * A feature waits in every repository: one reading of a roadmap lists many, and each of them is a pull request.
 */
export const awaitsStart = (task: Pick<Task, 'state' | 'startedAt'> & { kind?: TaskKind }, repo: Pick<Repo, 'autoStart'> | null | undefined): boolean =>
  (repo?.autoStart === false || task.kind === 'feature') && task.startedAt === null && !isTerminal(task.state) && !includes(NEEDS_MORE_THAN_START, task.state);

/** How the scheduler's reason for a task begins while every agent slot is taken. Validation has a slot of its own. */
export const waitsForAgent = (reason: string | null) => /^Waiting for a free (?!validation slot)/.test(reason ?? '');
export const BUILD_WAIT = 'Waiting for a build slot';
export type TaskWait = 'agent' | 'build';
/** Keep the workflow stage intact while showing what currently prevents progress. */
export function taskWait(task: Pick<Task, 'stateReason'> | null, run?: Pick<Run, 'status' | 'lastActivity'>): TaskWait | undefined {
  if (run?.status === 'running') return run.lastActivity === BUILD_WAIT ? 'build' : undefined;
  return task && waitsForAgent(task.stateReason) ? 'agent' : undefined;
}
/**
 * Only its turn keeps the task from running: nobody started it yet, or the agents allowed at once are all busy.
 * Such a task can be run now, ahead of that limit.
 */
export const canRunNow = (task: Pick<Task, 'state' | 'startedAt' | 'stateReason'> & { kind?: TaskKind }, repo: Pick<Repo, 'autoStart' | 'enabled'> | null | undefined): boolean =>
  !!repo?.enabled && (awaitsStart(task, repo) || waitsForAgent(task.stateReason));

/** Starts the reason of a task that an agent could do, but that the repository's rules leave to a person to decide on first. */
export const NEEDS_APPROVAL = 'Needs your approval: ';
/** A task that waits for that decision. Approving it sends it to work with the scope triage gave it; cancelling it ends it. */
export const awaitsApproval = (task: Pick<Task, 'state' | 'stateReason'>): boolean => task.state === 'blocked' && (task.stateReason?.startsWith(NEEDS_APPROVAL) ?? false);

/**
 * Whether a person can send the task back to work: it is parked, or it is a pull request of the person CraftOps acts as
 * that was given back to them. A retry starts the fix rounds over.
 */
export const canRetry = (task: Pick<Task, 'state'> & Partial<Pick<Task, 'kind' | 'contributorOwned'>>): boolean =>
  isParked(task.state) || (task.state === 'changes_requested' && task.kind === 'pr_review' && task.contributorOwned === false);

/**
 * Whether a person can have someone else's pull request fixed here instead of waiting for its author: its review asked
 * for changes, and the author is the one it waits for. It is fixed as under `publishing.fixReviewedPrs`, for this one only.
 */
export const canTakeOver = (task: Pick<Task, 'state'> & Partial<Pick<Task, 'kind' | 'contributorOwned'>>): boolean =>
  task.state === 'changes_requested' && task.kind === 'pr_review' && task.contributorOwned === true;

export const FIXES_SENT = 'Fixes sent to PR #';
/** Only unpublished work that has stopped can supply a stable reference for another branch. */
export const canSendFixes = (task: Task): boolean =>
  ownWork(task) && task.prNumber === null && !!task.branch && !!task.baseSha && !!task.headSha &&
  (task.state === 'blocked' || task.state === 'failed' || task.state === 'set_aside' || (task.state === 'paused' && !task.stateReason?.startsWith(FIXES_SENT)));

export function fixTargets(source: Task, tasks: readonly Task[]): Task[] {
  if (!canSendFixes(source)) return [];
  return tasks.filter((t) => t.repoId === source.repoId && t.id !== source.id && t.kind === 'pr_review' &&
    t.state === 'changes_requested' && !!t.branch && !!t.headSha && t.validatedSha === t.headSha && t.reviewedSha === t.headSha && t.reviewVerdict === 'request_changes');
}

/** A mention can suggest a destination in the picker. Only a confirmed selection sends work. */
export function suggestedFixTarget(targets: readonly Task[], messages: readonly { text: string }[]): Task | undefined {
  if (targets.length < 2) return targets[0];
  const byNumber = new Map(targets.map((t) => [t.number, t]));
  for (let i = messages.length - 1; i >= 0; i--) {
    const mentioned = new Set<Task>();
    for (const match of messages[i]!.text.matchAll(/(?:#|\b(?:pr|pull request)\s+|\/pull\/)(\d+)\b/gi)) {
      const task = byNumber.get(Number(match[1]));
      if (task) mentioned.add(task);
    }
    if (mentioned.size) return mentioned.size === 1 ? [...mentioned][0] : undefined;
  }
  return undefined;
}

export const SEND_FIXES_NOTE =
  'CraftOps pauses the original task and keeps its files. An agent compares its changes, including tracked edits, with the PR and adapts the missing fixes and tests. The normal validation, review and merge rules apply. If the branch cannot be updated, CraftOps stops without opening a second PR.';

/**
 * Whether what a review left open can be done in a task of its own: the pull request is merged, and findings that were
 * not needed for the merge are still open. Following up closes them here, so it is offered once.
 */
export const canFollowUp = (task: Pick<Task, 'state'>, findings: ReadonlyArray<Pick<Finding, 'status'>>): boolean =>
  task.state === 'completed' && findings.some((finding) => finding.status === 'open');

/** Shown by both apps before the open findings of a merged pull request become a task. */
export const FOLLOW_UP_NOTE =
  'CraftOps starts a task of its own for what the review left open on this merged pull request, and opens a new pull request for it. That work is reviewed like anything else CraftOps does. The findings are closed here and go with the new task.';

/** Shown with the grants when a repository is enabled: what starts, and what does not. */
export const enableNote = (repo: Pick<Repo, 'autoStart'>): string =>
  repo.autoStart
    ? `This repository is set to ${WORK_LABELS.automatic}: work on every eligible issue and pull request starts as soon as it is enabled.`
    : 'Nothing starts by itself. CraftOps lists the issues and pull requests it finds, and you pick what it works on.';
/** Shown before a repository is set to work by itself. */
export const automaticNote = (repo: Pick<Repo, 'id' | 'autoStart'>, tasks: ReadonlyArray<Pick<Task, 'state' | 'startedAt' | 'repoId'> & { kind?: TaskKind }>): string => {
  // features go on waiting to be picked
  const waiting = tasks.filter((task) => task.repoId === repo.id && task.kind !== 'feature' && awaitsStart(task, repo)).length;
  return `CraftOps takes on every eligible issue and pull request here by itself${waiting ? `, starting with the ${counted(waiting, 'task')} waiting now` : ''}, and spends budget until you switch it back to “${WORK_LABELS.pick}” or pause.`;
};

const counted = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What resuming sets in motion: asked by both apps before automation is resumed. */
export function resumeSummary(tasks: ReadonlyArray<Pick<Task, 'state' | 'repoId' | 'startedAt'> & { kind?: TaskKind }>, repos: ReadonlyArray<Pick<Repo, 'id' | 'enabled' | 'autoStart'>>): string {
  const enabled = new Map(repos.filter((repo) => repo.enabled).map((repo) => [repo.id, repo]));
  if (!enabled.size) return 'No repository is enabled, so nothing starts.';
  const going = tasks.filter(
    (task) => enabled.has(task.repoId) && !isTerminal(task.state) && task.state !== 'paused' && !includes(ATTENTION_STATES, task.state) && !isParked(task.state) && !awaitsStart(task, enabled.get(task.repoId)),
  );
  const start = going.length
    ? `Work starts or continues on ${counted(going.length, 'task')} in ${counted(new Set(going.map((task) => task.repoId)).size, 'repository', 'repositories')}.`
    : 'No started task is waiting.';
  const automatic = [...enabled.values()].filter((repo) => repo.autoStart).length;
  return `${start} ${
    automatic
      ? `In the ${counted(automatic, 'repository', 'repositories')} set to ${WORK_LABELS.automatic}, the agents keep taking on every eligible issue and pull request, and spend budget, until you pause.`
      : 'Nothing else starts until you start it.'
  }`;
}

/* ───────────── chat with a task ───────────── */

/** What one message may carry. Enforced by the server; clients check the same numbers before sending. */
export const CHAT_LIMITS = { textChars: 20_000, files: 10, bytes: 25 * 1024 * 1024 } as const;

/** A file an operator attached to a message. The bytes stay on the server. */
export const ChatAttachment = z.object({ name: z.string(), mime: z.string(), size: z.number().int() });
export type ChatAttachment = z.infer<typeof ChatAttachment>;

/** One course an agent offers with a question it puts to the operator: `label` names it in a few words, `description` says what it leads to. */
export const ChatChoice = z.object({ label: z.string(), description: z.string() });
export type ChatChoice = z.infer<typeof ChatChoice>;

/**
 * One entry of a task's chat. A `user` message stays `queued` until an implement run has answered it; `runId` is the
 * run that took it (still `queued` while that run works). An `agent` message is what an agent reported when its run ended.
 */
export const ChatMessage = z.object({
  id: z.string(),
  taskId: z.string(),
  role: z.enum(['user', 'agent']),
  /** which agent wrote it; null for a user message */
  agent: AgentRole.nullable(),
  /** the name of the device that sent it, or the provider that answered */
  author: z.string(),
  text: z.string(),
  attachments: z.array(ChatAttachment),
  /** the courses an agent's question offers to choose from; empty on every other message, and from a server older than this */
  choices: z.array(ChatChoice).default([]),
  status: z.enum(['queued', 'delivered']),
  runId: z.string().nullable(),
  createdAt: z.string(),
});
export type ChatMessage = z.infer<typeof ChatMessage>;

/** The choice a task waits on now: the courses of the question its agent stopped with. None once anything was said after it, or the task moved on. */
export const openChoices = (task: Pick<Task, 'state'>, messages: readonly ChatMessage[]): ChatChoice[] => (task.state === 'blocked' ? (messages.at(-1)?.choices ?? []) : []);
/** What picking a course says back to the agent: its label, without the mark of the one the agent recommends. */
export const choiceAnswer = (choice: ChatChoice): string => choice.label.replace(/\s*\(recommended\)\s*$/i, '');

/** The picture types a client shows inline; every other file is shown by name and downloaded as plain bytes. */
export const CHAT_IMAGE = /^image\/(png|jpeg|gif|webp)$/;

/** Why these files cannot go with one message, or null. The server checks the same. */
export function chatFilesProblem(files: readonly { size: number }[]): string | null {
  if (files.length > CHAT_LIMITS.files) return `One message takes ${CHAT_LIMITS.files} files at most.`;
  if (files.reduce((sum, file) => sum + file.size, 0) > CHAT_LIMITS.bytes) return `The files of one message may be ${CHAT_LIMITS.bytes / 1024 / 1024} MB together at most.`;
  return null;
}

/** A chat as its reader sees it: `thread` is the conversation, `waiting` the messages no working run has taken yet. */
export function splitChat(messages: readonly ChatMessage[], runningRunId: string | null | undefined) {
  const thread: ChatMessage[] = [];
  const waiting: ChatMessage[] = [];
  for (const message of messages) (message.status === 'queued' && !(message.runId && message.runId === runningRunId) ? waiting : thread).push(message);
  return { thread, waiting };
}

/** One entry of a chat's thread: a message, with the run it reports on when that run's steps were kept, or such a run that ended without a word. */
export interface ChatEntry {
  key: string;
  at: string;
  message: ChatMessage | null;
  run: Run | null;
}
/**
 * The thread with the work behind it, oldest first. An agent's message carries the finished run it reports on, and a finished
 * run that reported nothing (it failed, timed out, or only ran the checks) stands where it ended. `kept` are the runs whose steps
 * the server has; a server older than that list sends none, and the thread is the messages alone.
 */
export function chatEntries(thread: readonly ChatMessage[], runs: readonly Run[], kept: readonly string[] = []): ChatEntry[] {
  const withSteps = new Map(runs.filter((run) => run.endedAt !== null && kept.includes(run.id)).map((run) => [run.id, run]));
  const shown = new Set<string>();
  const entries: ChatEntry[] = thread.map((message) => {
    // a run is shown once, with the first thing it said
    const run = (message.role === 'agent' && message.runId !== null && !shown.has(message.runId) && withSteps.get(message.runId)) || null;
    if (run) shown.add(run.id);
    return { key: message.id, at: message.createdAt, message, run };
  });
  for (const run of withSteps.values()) if (!shown.has(run.id)) entries.push({ key: run.id, at: run.endedAt!, message: null, run });
  // ISO times compare as text; the sort is stable, so entries of one moment keep their order
  return entries.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}
/** How a run stands, in a word, for the line that stands for it in a chat. */
export const RUN_ENDED: Record<Run['status'], string> = { running: 'working', succeeded: 'finished', failed: 'failed', cancelled: 'stopped', timeout: 'timed out' };

/** How a tool call reads in a run's log, next to the agent's own words: this writes the line, `runSteps` reads it back. */
export const toolLogLine = (name: string, summary: string): string => `[${name}] ${summary}`;
// shortcut: a line of the agent's own that starts with one bracketed word reads as a tool call; send typed log entries when that shows
const TOOL_LINE = /^\[([\w.:-]+)\] ?(.*)$/;
/** One step of a working run, as a chat shows it: something the agent said, or a tool it used. */
export type RunStep = { kind: 'said'; text: string } | { kind: 'tool'; name: string; summary: string };
/** A run's log lines as steps. Consecutive lines the agent said are one step. */
export function runSteps(lines: readonly string[]): RunStep[] {
  const steps: RunStep[] = [];
  for (const line of lines) {
    const tool = TOOL_LINE.exec(line);
    const last = steps.at(-1);
    if (tool) steps.push({ kind: 'tool', name: tool[1]!, summary: tool[2]! });
    else if (last?.kind === 'said') last.text += `\n${line}`;
    else steps.push({ kind: 'said', text: line });
  }
  return steps;
}
/** The agents' own tool names are written for programs: these are the words a chat shows instead. */
const TOOL_WORDS: Record<string, string> = {
  Read: 'Read', Edit: 'Edit', MultiEdit: 'Edit', NotebookEdit: 'Edit', apply_patch: 'Edit', Write: 'Write', Bash: 'Run', shell: 'Run', Grep: 'Search', Glob: 'Find files',
  WebSearch: 'Search the web', web_search: 'Search the web', WebFetch: 'Open', TodoWrite: 'Plan', TaskCreate: 'Plan', TaskUpdate: 'Plan', TaskList: 'Plan', TaskGet: 'Plan', Task: 'Agent',
};
/** `mcp__screen__screenshot` and `screen.screenshot` both read "Screenshot". */
export function toolLabel(name: string): string {
  const word = name.split(/__|\./).at(-1)!.replace(/[_-]+/g, ' ');
  return TOOL_WORDS[name] ?? word.charAt(0).toUpperCase() + word.slice(1);
}

/** Compact run cards show the work, leaving full tool invocation details in the log. */
export function runActivity(run: Pick<Run, 'lastActivity' | 'failureDetail' | 'failureClass' | 'status'>): string | null {
  if (run.failureDetail) return run.failureDetail;
  if (run.failureClass) return run.failureClass.replaceAll('_', ' ');
  const activity = run.lastActivity?.trim();
  if (!activity) return null;
  const live = run.status === 'running';
  if (activity.startsWith('StructuredOutput:')) {
    return activity.slice('StructuredOutput:'.length).trim() || (live ? 'Preparing report' : 'Agent report');
  }
  if (/^(shell|Bash):/i.test(activity)) {
    const command = activity.slice(activity.indexOf(':') + 1).trim()
      .replace(/^["']?(?:.*[\\/])?(?:pwsh|powershell|cmd)(?:\.exe)?["']?\s+.*?[-/](?:command|c)\s+/i, '');
    if (!command || /^["']?[A-Z]:\\/i.test(command)) return live ? 'Running a command' : 'Shell command';
    return command;
  }
  return activity;
}
