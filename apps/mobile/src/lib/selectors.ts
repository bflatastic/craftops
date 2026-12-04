import type { RealtimeState } from '@craftops/api-client';
import { ATTENTION_STATES, type ActivityEvent, type Repo, type Run, type Task, type TaskState } from '@craftops/contracts';
import { STATE_GROUPS, STATE_META, type StateMeta } from '@craftops/design-tokens';

export type Group = StateMeta['group'];
export type GroupFilter = Group | 'all';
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
export const selectLive = (s: RealtimeState) => s.status === 'live';
/** What a list should render before there is any data at all. */
export const selectPhase = (s: RealtimeState): 'ready' | 'loading' | 'error' => (s.snapshot ? 'ready' : s.status === 'offline' || s.status === 'unauthorized' ? 'error' : 'loading');

const needsAttention = (state: TaskState) => (ATTENTION_STATES as readonly TaskState[]).includes(state);
const byUrgency = (a: Task, b: Task) => a.priority - b.priority || b.updatedAt.localeCompare(a.updatedAt);

/** Ready for merge review, blocked or failed — most urgent first. */
export const needsYou = (tasks: Task[]) => tasks.filter((t) => needsAttention(t.state)).sort(byUrgency);
export const countNeedsYou = (s: RealtimeState) => selectTasks(s).reduce((n, t) => n + (needsAttention(t.state) ? 1 : 0), 0);

export const isGroupFilter = (value: unknown): value is GroupFilter => value === 'all' || STATE_GROUPS.some((g) => g.id === value);

export function groupCounts(tasks: Task[], repoId: string | null = null): Record<GroupFilter, number> {
  const counts: Record<GroupFilter, number> = { all: 0, attention: 0, active: 0, review: 0, waiting: 0, backlog: 0, done: 0 };
  for (const task of tasks) {
    if (repoId && task.repoId !== repoId) continue;
    counts.all++;
    counts[STATE_META[task.state].group]++;
  }
  return counts;
}

export interface TaskFilter {
  group: GroupFilter;
  repoId: string | null;
  /** matches the title, or the issue/PR number with or without "#" */
  query: string;
}

export function filterTasks(tasks: Task[], { group, repoId, query }: TaskFilter): Task[] {
  const needle = query.trim().toLowerCase().replace(/^#/, '');
  return tasks
    .filter(
      (t) =>
        (group === 'all' || STATE_META[t.state].group === group) &&
        (!repoId || t.repoId === repoId) &&
        (!needle || t.title.toLowerCase().includes(needle) || String(t.number).startsWith(needle)),
    )
    .sort(byUrgency);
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

export const repoLabel = (repo: Pick<Repo, 'owner' | 'name'>) => `${repo.owner}/${repo.name}`;
