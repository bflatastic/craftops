import { makeRunningTaskSelector, type RealtimeState } from '@craftops/api-client';
import { ATTENTION_STATES, awaitsStart, isMergedPullRequest, mergedCountsByRepo, taskWait, unreadNotices, type ActivityEvent, type AgentAccount, type Repo, type Run, type Task, type TaskDetail, type TaskState } from '@craftops/contracts';
import { STATE_GROUPS, STATE_META, isShelved, type StateMeta } from '@craftops/design-tokens';

/** These shortcuts overlap. A PR ready to review also contributes to the Needs you tab badge. */
export const TASK_QUEUES = [
  { id: 'needs-you', label: 'Needs you' },
  { id: 'ready_for_merge', label: 'Ready PRs' },
  { id: 'running', label: 'Running' },
  { id: 'not-started', label: 'Not started' },
  { id: 'waiting_ci', label: STATE_META.waiting_ci.label },
  { id: 'changes_requested', label: STATE_META.changes_requested.label },
] as const;
export const TASK_FILTERS = [{ id: 'open', label: 'Open' }, ...TASK_QUEUES, ...STATE_GROUPS] as const;
export type Group = StateMeta['group'];
export type GroupFilter = (typeof TASK_FILTERS)[number]['id'];
export type Level = ActivityEvent['level'];
export type LevelFilter = Level | 'all';

// One shared empty array so a selector returns the same reference while there is no snapshot.
const NONE: never[] = [];

/* Narrow store selectors. Each returns a reference that only changes when that slice changes. */
export const selectTasks = (s: RealtimeState): Task[] => s.snapshot?.tasks ?? NONE;
export const selectRuns = (s: RealtimeState): Run[] => s.snapshot?.runs ?? NONE;
export const selectRepos = (s: RealtimeState): Repo[] => s.snapshot?.repos ?? NONE;

/** Repository sync timestamps and health reports don't change the task filters or row labels. */
export type QueueRepo = Pick<Repo, 'id' | 'owner' | 'name' | 'enabled' | 'autoStart'>;
const queueRepos = new WeakMap<Repo[], QueueRepo[]>();
let previousRepos: QueueRepo[] = NONE;
export function selectQueueRepos(s: RealtimeState): QueueRepo[] {
  const repos = selectRepos(s);
  const cached = queueRepos.get(repos);
  if (cached) return cached;
  const unchanged = repos.length === previousRepos.length && repos.every((repo, i) => {
    const prev = previousRepos[i]!;
    return repo === prev || (repo.id === prev.id && repo.owner === prev.owner && repo.name === prev.name && repo.enabled === prev.enabled && repo.autoStart === prev.autoStart);
  });
  if (!unchanged) previousRepos = repos;
  queueRepos.set(repos, previousRepos);
  return previousRepos;
}
export const selectEvents = (s: RealtimeState): ActivityEvent[] => s.snapshot?.recentEvents ?? NONE;
export const selectServer = (s: RealtimeState) => s.snapshot?.server ?? null;
export const selectUsage = (s: RealtimeState) => s.snapshot?.usage ?? null;
/** a snapshot kept from before accounts existed has none */
export const selectAccounts = (s: RealtimeState): AgentAccount[] => s.snapshot?.accounts ?? NONE;
export const selectLive = (s: RealtimeState) => s.status === 'live';
/** What a list should render before there is any data at all. */
export const selectPhase = (s: RealtimeState): 'ready' | 'loading' | 'error' => (s.snapshot ? 'ready' : s.status === 'offline' || s.status === 'unauthorized' ? 'error' : 'loading');

/** Look up many rows against the same immutable snapshot without scanning it once per run or link. */
function indexById<T extends { id: string }>() {
  const cache = new WeakMap<T[], ReadonlyMap<string, T>>();
  return (items: T[]) => {
    let index = cache.get(items);
    if (!index) {
      index = new Map(items.map((item) => [item.id, item]));
      cache.set(items, index);
    }
    return index;
  };
}
const tasksById = indexById<Task>();
export const reposById = indexById<QueueRepo>();
export const selectTask = (s: RealtimeState, id: string) => tasksById(selectTasks(s)).get(id);
/** Links and evidence for an older revision must not appear beside the current task. */
export function currentDetail<T extends Pick<TaskDetail, 'task'>>(task: Task, fetched: T | null): T | null {
  return fetched?.task.id === task.id && fetched.task.version === task.version && fetched.task.headSha === task.headSha ? fetched : null;
}

/** A review tracks the source PR directly. A task can also open its own, separately numbered PR. */
export function pullRequestOf(task: Task, repo?: string) {
  const review = task.kind === 'pr_review';
  const number = task.prNumber ?? (review ? task.number : null);
  if (number === null) return null;
  const fallback = review && number === task.number ? task.url : repo?.includes('/') ? `https://github.com/${repo}/pull/${number}` : null;
  return { number, url: task.prUrl ?? fallback };
}

/** An early GitHub merge stays closed for scheduling and actions. Its visible outcome is still Merged. */
export const displayState = (task: Task): TaskState => isMergedPullRequest(task) ? 'completed' : task.state;

/** The history endpoint returns one row per PR. Totals stay independent of search. */
export function mergeFilters(history: readonly Task[], repos: QueueRepo[]) {
  const labels = reposById(repos);
  const totals = mergedCountsByRepo(history, repos);
  const sameOwner = repos.every((repo) => repo.owner === repos[0]?.owner);
  const options = Array.from(totals, ([id, count]) => {
    const repo = labels.get(id);
    return { id, count, label: repo ? (sameOwner ? repo.name : repoLabel(repo)) : id };
  }).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  return [{ id: '', label: 'All', count: history.length }, ...options];
}

export function filterMerges(history: Task[], repoId: string, query: string) {
  const needle = query.trim().toLowerCase();
  if (!repoId && !needle) return history;
  return history.filter((task) => {
    if (repoId && repoId !== task.repoId) return false;
    if (!needle) return true;
    const number = String(task.prNumber ?? task.number);
    if (needle.startsWith('#')) return number.startsWith(needle.slice(1));
    return number.startsWith(needle) || task.title.toLowerCase().includes(needle) || ('@' + task.author).toLowerCase().includes(needle);
  });
}

const NO_RUNNING: ReadonlySet<string> = new Set();
export const selectRunningTasks = makeRunningTaskSelector();
export const selectTaskWait = (s: RealtimeState, task: Task | null) => task ? taskWait(task, selectRunningRun(s, task.id)) : undefined;
export const selectRunningRun = (s: RealtimeState, id: string) => selectRunningTasks(s).has(id) ? selectRuns(s).find((run) => run.taskId === id && run.status === 'running') : undefined;
export { relatedTasks } from '@craftops/contracts';

const groupOf = (task: Task) => STATE_META[task.state].group;
const GROUP_ORDER = Object.fromEntries(STATE_GROUPS.map((group, index) => [group.id, index])) as Record<Group, number>;
/** What needs work comes first: state group (blocked or failed on top), then priority, then the oldest. */
const byWorkOrder = (a: Task, b: Task) =>
  GROUP_ORDER[groupOf(a)] - GROUP_ORDER[groupOf(b)] || a.priority - b.priority || Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id);

/** Finished work, the latest first. */
const byFinished = (a: Task, b: Task) => (b.finishedAt ?? '').localeCompare(a.finishedAt ?? '') || a.id.localeCompare(b.id);

/** The one definition of "needs you": the contract's attention states. The tab badge and the Overview section both count with it. */
const needsAttention = (state: TaskState) => (ATTENTION_STATES as readonly TaskState[]).includes(state);
/** Blocked and failed first, then ready for merge review. */
export const needsYou = (tasks: Task[]) => tasks.filter((t) => needsAttention(t.state)).sort(byWorkOrder);
export const countNeedsYou = (s: RealtimeState) => selectTasks(s).reduce((n, t) => n + (needsAttention(t.state) ? 1 : 0), 0);

/** Found in an enabled repository where the user picks the work, and not asked for yet: nothing runs for it until it is started. */
export const waitsForStart = (task: Task, repo: Pick<Repo, 'enabled' | 'autoStart'> | undefined) => !!repo?.enabled && awaitsStart(task, repo);
/** What the user can start, most important first, then the oldest. */
export function pickable(tasks: Task[], repos: QueueRepo[]): Task[] {
  const byId = reposById(repos);
  return tasks.filter((t) => waitsForStart(t, byId.get(t.repoId))).sort(byWorkOrder);
}

export const isGroupFilter = (value: unknown): value is GroupFilter => TASK_FILTERS.some((g) => g.id === value);
const EMPTY_COUNTS = Object.fromEntries(TASK_FILTERS.map(({ id }) => [id, 0])) as Record<GroupFilter, number>;

function inGroup(task: Task, group: GroupFilter, repo: QueueRepo | undefined, running: ReadonlySet<string>, searching = false) {
  switch (group) {
    case 'open': return !isShelved(task.state) && (searching || !waitsForStart(task, repo));
    case 'needs-you': return needsAttention(task.state);
    case 'not-started': return waitsForStart(task, repo);
    case 'running': return running.has(task.id);
    default: return task.state === group || groupOf(task) === group;
  }
}

/** Count each task once in its state group and in every matching shortcut, in one pass. */
export function groupCounts(tasks: Task[], repoId: string | null = null, repos: QueueRepo[] = NONE, running = NO_RUNNING): Record<GroupFilter | 'all', number> {
  const byId = reposById(repos);
  const counts = { ...EMPTY_COUNTS, all: 0 };
  for (const task of tasks) {
    if (repoId && task.repoId !== repoId) continue;
    const repo = byId.get(task.repoId);
    counts.all++;
    counts[groupOf(task)]++;
    if (inGroup(task, 'open', repo, running)) counts.open++;
    for (const { id } of TASK_QUEUES) if (inGroup(task, id, repo, running)) counts[id]++;
  }
  return counts;
}

export interface TaskFilter {
  group: GroupFilter;
  repoId: string | null;
  /** matches the title, the task's own number, or the number of the pull request it opened, with or without "#" */
  query: string;
}

/** `repos` tells which tasks wait to be started: the open list leaves those out, unless a search asks for one. */
export function filterTasks(tasks: Task[], { group, repoId, query }: TaskFilter, repos: QueueRepo[] = NONE, running = NO_RUNNING): Task[] {
  const needle = query.trim().toLowerCase().replace(/^#/, '');
  const byId = reposById(repos);
  return tasks
    .filter(
      (t) =>
        (!repoId || t.repoId === repoId) &&
        inGroup(t, group, byId.get(t.repoId), running, !!needle) &&
        (!needle || t.title.toLowerCase().includes(needle) || [t.number, t.prNumber].some((n) => n !== null && String(n).startsWith(needle))),
    )
    .sort(group === 'done' ? byFinished : byWorkOrder);
}

export interface Worker {
  run: Run;
  /** undefined when the run's task is not in the snapshot */
  task: Task | undefined;
}

/** Runs executing right now, longest-running first. */
export function activeWorkers(runs: Run[], tasks: Task[]): Worker[] {
  return runs
    .filter((run) => run.status === 'running')
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
    .map((run) => ({ run, task: tasksById(tasks).get(run.taskId) }));
}

/** Live events plus fetched history: one entry per event, newest first, restricted to `level`. */
export function mergeEvents(live: ActivityEvent[], older: ActivityEvent[], level: LevelFilter): ActivityEvent[] {
  const seen = new Set<string>();
  return [...live, ...older]
    .filter((event) => (level === 'all' || event.level === level) && !seen.has(event.id) && seen.add(event.id))
    .sort((a, b) => b.seq - a.seq);
}

export { eventMessage } from '@craftops/design-tokens';

export { noticesIn as notices, noticeIsNew as isUnread } from '@craftops/contracts';
/** Inbox entries this device has not shown yet, counted among the events the live feed holds. */
export const countUnread = (s: RealtimeState, seen: number) => unreadNotices(selectEvents(s), seen);

/**
 * What to say to a screen reader when the connection changes: once when it is lost, once when it is back.
 * `saidOffline` is whether the current outage was already announced.
 */
export function connectionAnnouncement(state: Pick<RealtimeState, 'status' | 'snapshot'>, saidOffline: boolean): string | null {
  if (state.status === 'live') return saidOffline ? 'Back online. Data is up to date.' : null;
  // "connecting" between retries is the same outage; with no saved data the screen shows (and speaks) the error itself
  return state.status === 'offline' && state.snapshot && !saidOffline ? 'Offline. Showing saved data. Actions are unavailable.' : null;
}

export const repoLabel = (repo: Pick<Repo, 'owner' | 'name'>) => `${repo.owner}/${repo.name}`;
