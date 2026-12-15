import { isMergedPullRequest, type Task } from './task';

type MergeRow = Pick<Task, 'repoId' | 'kind' | 'number' | 'prNumber' | 'state' | 'stateReason' | 'finishedAt'>;
const TARGET = 100;

/** Use the unfiltered merge archive. finishedAt is when CraftOps recorded the merge. */
export function dailyMergeGoal(history: readonly MergeRow[] | null, now = Date.now()) {
  if (!history) return null;
  const since = now - 86_400_000;
  const prs = new Set<string>();
  for (const task of history) {
    if (!isMergedPullRequest(task)) continue;
    const at = task.finishedAt ? Date.parse(task.finishedAt) : NaN;
    if (!Number.isFinite(at)) return null;
    if (at > since && at <= now) prs.add(`${task.repoId}#${task.prNumber ?? task.number}`);
  }
  const count = prs.size;
  const remaining = Math.max(0, TARGET - count);
  return {
    count, target: TARGET, remaining,
    label: 'All repositories · Last 24 hours',
    progress: `${count} / ${TARGET} merged`,
    detail: remaining ? `${remaining} to goal` : 'Goal reached',
  };
}
