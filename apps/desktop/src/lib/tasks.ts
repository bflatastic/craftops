import { ATTENTION_STATES, awaitsApproval, awaitsStart, canRetry, canRunNow, canTakeOver, canTransition, isActive, isMergedPullRequest, isTerminal, openedAtOf, TASK_STATES, TaskKind, taskRef, type ActionResult, type AgentRole, type Repo, type Task, type TaskAction, type TaskState } from '@craftops/contracts';
import { isShelved, STATE_GROUPS, STATE_META, type StateMeta } from '@craftops/design-tokens';
import { wordMatcher } from './fuzzy';

export const ROLE_LABEL: Record<AgentRole, string> = { triage: 'Triage', implement: 'Implement', review: 'Review', validate: 'Validate', plan: 'Roadmap' };

/* ───────────── view (filter + sort + layout), mirrored in the URL hash and localStorage ───────────── */

const SORT_KEYS = ['state', 'priority', 'age', 'updated', 'finished', 'cost'] as const;
export type SortKey = (typeof SORT_KEYS)[number];
/** status filter for what the Overview calls "Needs your attention": the contracts' `ATTENTION_STATES` */
export const NEEDS_YOU = 'needs-you';
/** status filter for what the Overview offers under "Pick what to work on" */
export const NOT_STARTED = 'not-started';
/** A live run can be triaging a discovered issue, or validating a contributor's PR. */
export const RUNNING = 'running';
/** repo id → the repository settings that decide what a task may do */
export type RepoLookup = ReadonlyMap<string, Pick<Repo, 'enabled' | 'autoStart'>>;
const NO_REPOS: RepoLookup = new Map();
export interface TaskView {
  view: 'table' | 'board' | 'tree';
  q: string;
  /** repo id, '' = all */
  repo: string;
  /** '' = all open work, `NEEDS_YOU`, `NOT_STARTED`, `RUNNING`, `g:<group>` or a single state */
  status: string;
  kind: '' | Task['kind'];
  /** '' = all, or '0'…'3' */
  priority: string;
  blocker: boolean;
  /** list finished work too; without it the done group shows only when the status filter names it */
  done: boolean;
  /** list what waits to be started too; without it that work shows only when the status filter names it */
  backlog: boolean;
  sort: SortKey;
  dir: 'asc' | 'desc';
}

export const DEFAULT_VIEW: TaskView = { view: 'table', q: '', repo: '', status: '', kind: '', priority: '', blocker: false, done: false, backlog: false, sort: 'state', dir: 'asc' };
/** the direction a column sorts in when first chosen */
export const DEFAULT_DIR: Record<SortKey, TaskView['dir']> = { state: 'asc', priority: 'asc', age: 'desc', updated: 'desc', finished: 'desc', cost: 'desc' };

const oneOf = <T extends string>(value: string | null, allowed: readonly T[], fallback: T): T => (allowed.includes(value as T) ? (value as T) : fallback);

/** Unknown or malformed parameters fall back to the default, so a stale link never breaks the screen. */
export function parseView(search: string): TaskView {
  const p = new URLSearchParams(search);
  const status = p.get('status') ?? '';
  const sort = oneOf(p.get('sort'), SORT_KEYS, DEFAULT_VIEW.sort);
  return {
    view: oneOf(p.get('view'), ['table', 'board', 'tree'], 'table'),
    q: p.get('q') ?? '',
    repo: p.get('repo') ?? '',
    status: [NEEDS_YOU, NOT_STARTED, RUNNING, ...TASK_STATES].includes(status) || STATE_GROUPS.some((g) => `g:${g.id}` === status) ? status : '',
    kind: oneOf(p.get('kind'), ['', ...TaskKind.options], ''),
    priority: oneOf(p.get('priority'), ['', '0', '1', '2', '3'], ''),
    blocker: p.get('blocker') === '1',
    done: p.get('done') === '1',
    backlog: p.get('backlog') === '1',
    sort,
    dir: oneOf(p.get('dir'), ['asc', 'desc'], DEFAULT_DIR[sort]),
  };
}

/** Only non-default values are written, so the default view is a clean `#/tasks`. */
export function serializeView(view: TaskView): string {
  const p = new URLSearchParams();
  if (view.view !== 'table') p.set('view', view.view);
  for (const key of ['q', 'repo', 'status', 'kind', 'priority'] as const) if (view[key]) p.set(key, view[key]);
  if (view.blocker) p.set('blocker', '1');
  if (view.done) p.set('done', '1');
  if (view.backlog) p.set('backlog', '1');
  if (view.sort !== DEFAULT_VIEW.sort) p.set('sort', view.sort);
  if (view.dir !== DEFAULT_DIR[view.sort]) p.set('dir', view.dir);
  return p.toString();
}

export const groupOf = (state: TaskState): StateMeta['group'] => STATE_META[state].group;
/** The one definition of "needs your attention": blocked, failed and ready for merge review. */
export const needsYou = (task: Task) => (ATTENTION_STATES as readonly TaskState[]).includes(task.state);
export const isCurrentReview = (task: Task) => !!task.headSha && task.headSha === task.reviewedSha && !!task.reviewVerdict;
/** Found in an enabled repository where the user picks the work, and not asked for yet: nothing runs for it until it is started. */
export const waitsForStart = (task: Task, repos: RepoLookup) => {
  const repo = repos.get(task.repoId);
  return !!repo?.enabled && awaitsStart(task, repo);
};
/** The badge label for a state id that arrives as data (events); an id this build does not know is shown as sent. */
export { eventMessage, stateLabel } from '@craftops/design-tokens';
/** A task row untruncated — number, title and cause — for the line under a list. A pull request row passes its PR number. */
export const fullText = (task: Task, ref = taskRef(task)) => `${ref} ${task.title}${task.stateReason ? ` — ${task.stateReason}` : ''}`;
/** What a search reads of a task: its reference, title, repository, and the pull request it opened (an issue is often looked up by that number). */
export const searchText = (task: Task, repoNames: ReadonlyMap<string, string>) =>
  `${taskRef(task)} ${task.title} ${repoNames.get(task.repoId) ?? ''}${task.prNumber === null ? '' : ` #${task.prNumber}`}`;
/** Something other than a free slot is holding the task back. */
export const hasBlocker = (task: Task) => groupOf(task.state) === 'waiting' || groupOf(task.state) === 'attention';

export type PullRequestSegment = 'attention' | 'new' | 'awaiting' | 'changes' | 'ready' | 'merged';

/** The inspector and the queue must agree on the tab containing a given pull request. */
export function segmentOf(t: Task): PullRequestSegment | null {
  if (t.kind !== 'pr_review' && t.prNumber === null) return null;
  if (isMergedPullRequest(t)) return 'merged';
  if (t.state === 'ready_for_merge') return 'ready';
  if (t.state === 'changes_requested') return 'changes';
  const group = groupOf(t.state);
  if (group === 'done') return null;
  if (group === 'review') return 'awaiting';
  return t.reviewedSha ? 'awaiting' : 'new';
}

export function filterTasks(tasks: readonly Task[], view: TaskView, repoNames: ReadonlyMap<string, string>, repos: RepoLookup = NO_REPOS, running?: ReadonlySet<string>): Task[] {
  const matches = wordMatcher(view.q);
  const group = view.status.startsWith('g:') ? view.status.slice(2) : null;
  const statusMatches = (task: Task) => {
    if (view.status === NEEDS_YOU) return needsYou(task);
    if (view.status === NOT_STARTED) return waitsForStart(task, repos);
    if (view.status === RUNNING) return running?.has(task.id);
    return group ? groupOf(task.state) === group : task.state === view.status;
  };
  return tasks.filter((t) => {
    if (view.repo && t.repoId !== view.repo) return false;
    if (view.status && !statusMatches(t)) return false;
    // finished work, and what was set aside, is listed on request only: the toggle, or a status filter that names it
    if (!view.done && !view.status && isShelved(t.state)) return false;
    // so is what nobody asked for yet: every enabled repository brings its open issues, and the list is for the work that is going on
    if (!view.backlog && !view.status && waitsForStart(t, repos)) return false;
    if (view.kind && t.kind !== view.kind) return false;
    if (view.priority && t.priority !== Number(view.priority)) return false;
    if (view.blocker && !hasBlocker(t)) return false;
    return matches(searchText(t, repoNames));
  });
}

const GROUP_RANK = Object.fromEntries(STATE_GROUPS.map((g, i) => [g.id, i])) as Record<StateMeta['group'], number>;
const SORT_VALUE: Record<SortKey, (t: Task) => number> = {
  // the order of `STATE_GROUPS`, then priority (0–3) within a group
  state: (t) => GROUP_RANK[groupOf(t.state)] * 10 + t.priority,
  priority: (t) => t.priority,
  // age grows as the day it was opened shrinks
  age: (t) => -Date.parse(openedAtOf(t)),
  updated: (t) => Date.parse(t.updatedAt),
  // what is not finished counts as the oldest
  finished: (t) => (t.finishedAt ? Date.parse(t.finishedAt) : 0),
  cost: (t) => t.usage.costUsd,
};

/** Stable: ties fall back to oldest first, then id. */
export function sortTasks(tasks: readonly Task[], sort: SortKey, dir: TaskView['dir']): Task[] {
  const value = SORT_VALUE[sort];
  const sign = dir === 'asc' ? 1 : -1;
  return [...tasks].sort((a, b) => sign * (value(a) - value(b)) || Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id));
}

/** Work that is lined up to run, in the order the scheduler considers it: priority, then age. What still waits to be started is not lined up. */
export const upcomingTasks = (tasks: readonly Task[], repos: RepoLookup = NO_REPOS) =>
  sortTasks(
    // a task that waits for its reporter is not lined up either: nobody knows when the answer comes
    tasks.filter((t) => (groupOf(t.state) === 'backlog' || (groupOf(t.state) === 'waiting' && t.state !== 'paused' && t.state !== 'waiting_reporter')) && !waitsForStart(t, repos)),
    'priority',
    'asc',
  );
/** What the user can start, most important first. */
export const pickableTasks = (tasks: readonly Task[], repos: RepoLookup) => sortTasks(tasks.filter((t) => waitsForStart(t, repos)), 'priority', 'asc');

/* ───────────── actions ───────────── */

export type TaskActionName = TaskAction['action'];
export const ACTION_LABEL: Record<TaskActionName, string> = { start: 'Start', run_now: 'Run now', approve: 'Approve', pause: 'Pause', resume: 'Resume', cancel: 'Cancel', retry: 'Retry', take_over: 'Take over', follow_up: 'Follow up on', skip_ci: 'Skip CI', reprioritize: 'Set priority', delete: 'Delete' };
export const ACTION_DONE: Record<TaskActionName, string> = { start: 'started', run_now: 'set to run now', approve: 'approved', pause: 'paused', resume: 'resumed', cancel: 'cancelled', retry: 'queued for retry', take_over: 'taken over', follow_up: 'followed up', skip_ci: 'set to skip CI', reprioritize: 'reprioritized', delete: 'deleted' };

/** Mirrors the state machine in contracts; the server remains the authority and answers per task. */
export function isLegal(task: Task, action: TaskActionName, repos: RepoLookup = NO_REPOS): boolean {
  switch (action) {
    case 'start':
      return waitsForStart(task, repos);
    case 'run_now':
      return canRunNow(task, repos.get(task.repoId));
    case 'approve':
      return awaitsApproval(task);
    case 'pause':
      return canTransition(task.state, 'paused');
    case 'resume':
      return task.state === 'paused';
    case 'cancel':
      return canTransition(task.state, 'cancelled');
    case 'retry':
      // what waits for an approval is approved, which is the same go-ahead under its own name
      return canRetry(task) && !awaitsApproval(task);
    case 'take_over':
      return canTakeOver(task);
    case 'follow_up':
      // whether its review left findings open shows in the task pane, which offers it (see `canFollowUp`)
      return task.state === 'completed';
    case 'skip_ci':
      return task.state === 'waiting_ci';
    case 'reprioritize':
      return !isTerminal(task.state);
    case 'delete':
      // an agent at work has to be stopped first: cancel, then delete
      return !isActive(task.state);
  }
}

export const legalTargets = (tasks: readonly Task[], action: TaskActionName, repos?: RepoLookup) => tasks.filter((t) => isLegal(t, action, repos));
/** Actions worth offering for a selection: legal for at least one selected task. */
export const legalActions = (tasks: readonly Task[], repos?: RepoLookup): TaskActionName[] => (Object.keys(ACTION_LABEL) as TaskActionName[]).filter((a) => tasks.some((t) => isLegal(t, a, repos)));

/** Honest per-task outcome of a bulk action: what succeeded, and each failure with its reason. */
export function summarizeResults(action: TaskActionName, results: readonly ActionResult[], tasks: readonly Task[]) {
  const failures = results
    .filter((r) => !r.ok)
    .map((r) => {
      const task = tasks.find((t) => t.id === r.taskId);
      return `${task ? `${taskRef(task)}` : r.taskId}: ${r.error ?? 'rejected'}`;
    });
  const ok = results.length - failures.length;
  return { ok, failures, text: `${ok} ${ACTION_DONE[action]}${failures.length ? `, ${failures.length} failed` : ''}` };
}

/* ───────────── selection ───────────── */

/**
 * Toggle `id`. With shift and an anchor, select the whole range between the anchor and `id` in the visible order.
 */
export function toggleSelection(selected: ReadonlySet<string>, orderedIds: readonly string[], id: string, anchor: string | null, shift: boolean): Set<string> {
  const next = new Set(selected);
  const from = shift && anchor ? orderedIds.indexOf(anchor) : -1;
  const to = orderedIds.indexOf(id);
  if (from !== -1 && to !== -1) {
    for (let i = Math.min(from, to); i <= Math.max(from, to); i++) next.add(orderedIds[i]!);
  } else if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}
