import { relatedTasks, type Run, type Task, type TaskDetail } from '@craftops/contracts';
import { isShelved } from '@craftops/design-tokens';
import { wordMatcher } from './fuzzy';
import { groupOf, needsYou, searchText } from './tasks';

export const FILTERS = {
  open: 'Open',
  running: 'Running',
  attention: 'Needs me',
  waiting: 'Waiting',
  backlog: 'Backlog',
  ready: 'Merge ready',
  all: 'All tasks',
} as const;
export type Filter = keyof typeof FILTERS;
export const filterKeys = Object.keys(FILTERS) as Filter[];

export function filterOf(value: string | null): Filter {
  return filterKeys.find((key) => key === value) ?? 'open';
}

/** A branch keeps a stable position through heartbeats, changes of model and log messages.
 * Interleave repositories within a priority tier so one busy repo can't fill the first page. */
export function workspaceTasks(tasks: readonly Task[], names: ReadonlyMap<string, string>, active: ReadonlySet<string>, repo: string, query: string, filter: Filter, recent?: ReadonlyMap<string, Run>) {
  const matches = wordMatcher(query);
  const counts = { open: 0, running: 0, attention: 0, waiting: 0, backlog: 0, ready: 0, all: 0 };
  const tiers = Array.from({ length: 6 }, () => new Map<string, Task[]>());
  for (const task of tasks) {
    if (repo && task.repoId !== repo) continue;
    if (query && !matches([searchText(task, names), task.branch, task.kind].join(' '))) continue;
    const running = active.has(task.id);
    const ready = task.state === 'ready_for_merge';
    const flags = {
      open: !isShelved(task.state),
      running, ready,
      attention: needsYou(task),
      waiting: groupOf(task.state) === 'waiting',
      backlog: groupOf(task.state) === 'backlog',
      all: true,
    };
    for (const key of filterKeys) if (flags[key]) counts[key]++;
    if (!flags[filter]) continue;
    const tier = tiers[running ? 0 : ready ? 1 : recent?.has(task.id) && flags.open ? 2 : flags.attention ? 3 : flags.open ? 4 : 5]!;
    const group = tier.get(task.repoId);
    if (group) group.push(task);
    else tier.set(task.repoId, [task]);
  }
  const rows: Task[] = [];
  for (const tier of tiers) {
    const groups = [...tier.keys()].sort().map((id) => tier.get(id)!.sort((a, b) =>
      a.priority - b.priority || b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id)));
    const depth = Math.max(0, ...groups.map((g) => g.length));
    for (let i = 0; i < depth; i++) for (const group of groups) if (group[i]) rows.push(group[i]!);
  }
  return { rows, counts };
}

/** The socket keeps only a limited window of finished runs. Reuse that evidence for
 * idle branches without loading a diff for every visible task on every refresh. */
export function recentByTask(runs: readonly Run[]) {
  const result = new Map<string, Run>();
  for (const run of runs) {
    if (run.status === 'running') continue;
    const previous = result.get(run.taskId);
    if (!previous || previous.fencingToken < run.fencingToken) result.set(run.taskId, run);
  }
  return result;
}

export function pageOf<T>(items: readonly T[], page: number, size: number) {
  const pages = Math.ceil(items.length / size);
  const current = Math.max(0, Math.min(Number.isInteger(page) ? page : 0, pages - 1));
  const start = current * size;
  return { items: items.slice(start, start + size), start, current, pages, total: items.length };
}

export type Relation = 'Blocked by' | 'Depends on' | 'Proposed' | 'Dependent';
export interface RelatedBranch {
  id: string;
  task?: Task;
  relation: Relation;
}

/** Keep scheduler-confirmed blockers distinct from declared dependencies, including satisfied
 * dependencies. One level in either direction also handles cycles without recursive expansion. */
export function taskBranches(task: Task, tasks: readonly Task[], detail?: TaskDetail) {
  const known = new Map(tasks.map((t) => [t.id, t]));
  const before = new Map<string, RelatedBranch>();
  const after = new Map<string, RelatedBranch>();
  const related = relatedTasks(task, detail);
  if (related) {
    const blocks = related.title === 'Blocked by';
    for (const id of related.ids) (blocks ? before : after).set(id, { id, task: known.get(id), relation: blocks ? 'Blocked by' : 'Proposed' });
  }
  for (const id of task.dependsOn) {
    if (id !== task.id && !before.has(id)) before.set(id, { id, task: known.get(id), relation: 'Depends on' });
  }
  for (const child of tasks) {
    if (child.id !== task.id && child.dependsOn.includes(task.id) && !after.has(child.id)) after.set(child.id, { id: child.id, task: child, relation: 'Dependent' });
  }
  return { before: [...before.values()], after: [...after.values()] };
}

/** Only the selected task's detail can establish a full sequence. A finished stage must
 * never be inferred from a task state. The socket owns the running end of the chain. */
export function handoffs(taskId: string, detail: TaskDetail | undefined, runningId: string | undefined) {
  const history = new Map<string, Run>();
  if (detail?.task.id === taskId) {
    for (const run of detail.runs) if (run.taskId === taskId && run.status !== 'running' && run.id !== runningId) history.set(run.id, run);
  }
  const ordered: { id: string; run?: Run }[] = [...history.values()].sort((a, b) => a.fencingToken - b.fencingToken || a.startedAt.localeCompare(b.startedAt)).map((run) => ({ id: run.id, run }));
  if (runningId) ordered.push({ id: runningId });
  return ordered;
}
