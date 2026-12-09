import type { RealtimeState } from '@craftops/api-client';
import { ATTENTION_STATES, awaitsStart, unreadNotices, type ActivityEvent, type AgentAccount, type Repo, type Run, type Task, type TaskState } from '@craftops/contracts';
import { STATE_GROUPS, STATE_META, isShelved, type StateMeta } from '@craftops/design-tokens';

export type Group = StateMeta['group'];
/** `open` is the default list: everything that is not finished. */
export type GroupFilter = Group | 'open';
export type Level = ActivityEvent['level'];
export type LevelFilter = Level | 'all';

// One shared empty array so a selector returns the same reference while there is no snapshot.
const NONE: never[] = [];

/* Narrow store selectors. Each returns a reference that only changes when that slice changes. */
export const selectTasks = (s: RealtimeState): Task[] => s.snapshot?.tasks ?? NONE;
export const selectRuns = (s: RealtimeState): Run[] => s.snapshot?.runs ?? NONE;
export const selectRepos = (s: RealtimeState): Repo[] => s.snapshot?.repos ?? NONE;
export const selectEvents = (s: RealtimeState): ActivityEvent[] => s.snapshot?.recentEvents ?? NONE;
export const selectServer = (s: RealtimeState) => s.snapshot?.server ?? null;
export const selectUsage = (s: RealtimeState) => s.snapshot?.usage ?? null;
/** a snapshot kept from before accounts existed has none */
export const selectAccounts = (s: RealtimeState): AgentAccount[] => s.snapshot?.accounts ?? NONE;
export const selectLive = (s: RealtimeState) => s.status === 'live';
/** What a list should render before there is any data at all. */
export const selectPhase = (s: RealtimeState): 'ready' | 'loading' | 'error' => (s.snapshot ? 'ready' : s.status === 'offline' || s.status === 'unauthorized' ? 'error' : 'loading');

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
export function pickable(tasks: Task[], repos: Repo[]): Task[] {
  const byId = new Map(repos.map((repo) => [repo.id, repo]));
  return tasks.filter((t) => waitsForStart(t, byId.get(t.repoId))).sort(byWorkOrder);
}

/** Work that is going on or coming up: not finished, not set aside, and not something that waits to be started. */
const isOpen = (task: Task, repos: ReadonlyMap<string, Repo>) => !isShelved(task.state) && !waitsForStart(task, repos.get(task.repoId));

export const isGroupFilter = (value: unknown): value is GroupFilter => value === 'open' || STATE_GROUPS.some((g) => g.id === value);

/**
 * Tasks per state group, plus `all` and `open`: all but what is done, set aside, or found and not started yet.
 * `repos` tells which tasks wait to be started; they are listed under Backlog.
 */
export function groupCounts(tasks: Task[], repoId: string | null = null, repos: Repo[] = NONE): Record<GroupFilter | 'all', number> {
  const byId = new Map(repos.map((repo) => [repo.id, repo]));
  const counts = { all: 0, open: 0, attention: 0, active: 0, review: 0, waiting: 0, backlog: 0, aside: 0, done: 0 };
  for (const task of tasks) {
    if (repoId && task.repoId !== repoId) continue;
    counts.all++;
    counts[groupOf(task)]++;
    if (isOpen(task, byId)) counts.open++;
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
export function filterTasks(tasks: Task[], { group, repoId, query }: TaskFilter, repos: Repo[] = NONE): Task[] {
  const needle = query.trim().toLowerCase().replace(/^#/, '');
  const byId = new Map(repos.map((repo) => [repo.id, repo]));
  return tasks
    .filter(
      (t) =>
        (group !== 'open' ? groupOf(t) === group : needle ? !isShelved(t.state) : isOpen(t, byId)) &&
        (!repoId || t.repoId === repoId) &&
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
    .map((run) => ({ run, task: tasks.find((t) => t.id === run.taskId) }));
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
