import { isMergedPullRequest, type Task } from './task';

type MergeRow = Pick<Task, 'repoId' | 'kind' | 'number' | 'prNumber' | 'state' | 'stateReason' | 'finishedAt'>;
const TARGET = 100;
const prKey = (task: MergeRow) => `${task.repoId}#${task.prNumber ?? task.number}`;

export const MERGE_RANGES = [{ id: 7, label: '7 days' }, { id: 30, label: '1 month' }] as const;
export type MergeRange = typeof MERGE_RANGES[number]['id'];

const dateLabel = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' });
const weekday = new Intl.DateTimeFormat('en-US', { weekday: 'short' });

/** Local calendar days including today. A day may be shorter or longer than 24 hours. */
export function dailyMerges(history: readonly MergeRow[], range: MergeRange, now = Date.now()) {
  const today = new Date(now);
  const days = Array.from({ length: range }, (_, i) => {
    const date = new Date(today.getFullYear(), today.getMonth(), today.getDate() - range + i + 1);
    return { start: date.getTime(), date: dateLabel.format(date), weekday: weekday.format(date), count: 0 };
  });
  const byStart = new Map(days.map(day => [day.start, day]));
  const seen = new Set<string>();
  let peak = 0;
  for (const task of history) {
    if (!task.finishedAt || !isMergedPullRequest(task)) continue;
    const at = Date.parse(task.finishedAt);
    if (!(at >= days[0]!.start && at <= now)) continue;
    const key = prKey(task);
    if (seen.has(key)) continue;
    const day = byStart.get(new Date(at).setHours(0, 0, 0, 0))!;
    seen.add(key);
    peak = Math.max(peak, ++day.count);
  }
  return {
    days, peak,
    summary: `${seen.size} total · ${(seen.size / range).toFixed(seen.size === 1 && range === 30 ? 2 : 1)} per day`,
    ticks: range === 30 ? [0, 7, 14, 21, 29].map(i => days[i]!.date) : [],
  };
}

/** Use the unfiltered merge archive. finishedAt is when CraftOps recorded the merge. */
export function dailyMergeGoal(history: readonly MergeRow[] | null, now = Date.now()) {
  if (!history) return null;
  const since = now - 86_400_000;
  const prs = new Set<string>();
  for (const task of history) {
    if (!isMergedPullRequest(task)) continue;
    const at = task.finishedAt ? Date.parse(task.finishedAt) : NaN;
    if (!Number.isFinite(at)) return null;
    if (at > since && at <= now) prs.add(prKey(task));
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
