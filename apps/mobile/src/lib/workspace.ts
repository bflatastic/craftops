import { relatedTasks, type Run, type Task, type TaskDetail } from '@craftops/contracts';

import { currentDetail } from './selectors';

export const PREVIEW_SIZE = 4;
export type WorkspaceRow =
  | { type: 'repo'; key: string; id: string; count: number; working: number; folded: boolean }
  | { type: 'task'; key: string; task: Task; last: boolean }
  | { type: 'more'; key: string; id: string; remaining: number };

/** Keep every repository in reach. A single repository always shows the entire filtered queue. */
export function workspaceRows(tasks: readonly Task[], running: ReadonlySet<string>, folded: ReadonlySet<string>): WorkspaceRow[] {
  const groups = new Map<string, { active: Task[]; rest: Task[] }>();
  for (const task of tasks) {
    let group = groups.get(task.repoId);
    if (!group) {
      group = { active: [], rest: [] };
      groups.set(task.repoId, group);
    }
    (running.has(task.id) ? group.active : group.rest).push(task);
  }
  const rows: WorkspaceRow[] = [];
  for (const id of [...groups.keys()].sort()) {
    const { active, rest } = groups.get(id)!;
    const count = active.length + rest.length;
    rows.push({ type: 'repo', key: `repo:${id}`, id, count, working: active.length, folded: folded.has(id) });
    if (folded.has(id)) continue;
    const limit = groups.size > 1 ? PREVIEW_SIZE : count;
    for (let index = 0; index < Math.min(count, limit); index++) {
      const task = active[index] ?? rest[index - active.length]!;
      rows.push({ type: 'task', key: `task:${task.id}`, task, last: index === count - 1 });
    }
    if (count > limit) rows.push({ type: 'more', key: `more:${id}`, id, remaining: count - limit });
  }
  return rows;
}

type FlowDetail = Pick<TaskDetail, 'task' | 'timeline' | 'blockedByTaskIds' | 'runs' | 'runLogs'>;
export interface TaskLink {
  id: string;
  relation: 'Blocked by' | 'Depends on' | 'Proposed feature' | 'Depends on this task';
}

/** A declared dependency can already be satisfied. Only the server knows which tasks currently hold scope. */
export function taskFlow(task: Task, tasks: readonly Task[], fetched: FlowDetail | null, active?: Run) {
  const detail = currentDetail(task, fetched);
  const related = relatedTasks(task, detail);
  const upstream = new Map<string, TaskLink>();
  const downstream = new Map<string, TaskLink>();
  if (related?.title === 'Blocked by') {
    for (const id of related.ids) upstream.set(id, { id, relation: 'Blocked by' });
  } else if (related) {
    for (const id of related.ids) downstream.set(id, { id, relation: 'Proposed feature' });
  }
  for (const id of task.dependsOn) {
    if (id && id !== task.id && !upstream.has(id)) upstream.set(id, { id, relation: 'Depends on' });
  }
  for (const other of tasks) {
    if (other.id !== task.id && other.dependsOn.includes(task.id) && !downstream.has(other.id)) {
      downstream.set(other.id, { id: other.id, relation: 'Depends on this task' });
    }
  }
  // The snapshot trims older history. Only take the current worker from it, never a stale running row from a detail response.
  const current = active?.taskId === task.id && active.status === 'running' ? active : undefined;
  const runs = detail?.runs.filter((run) => run.taskId === task.id && run.status !== 'running' && run.id !== current?.id).sort((a, b) => b.fencingToken - a.fencingToken) ?? [];
  if (current) runs.unshift(current);
  return { upstream: [...upstream.values()], downstream: [...downstream.values()], runs, historyLoaded: detail !== null, logs: new Set(detail?.runLogs) };
}
