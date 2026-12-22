import { describe, expect, it } from 'vitest';
import { dailyMergeGoal, dailyMerges } from './merges';
import { mergedEarlyReason } from './task';

const at = '2026-12-15T01:15:35Z';
const now = Date.parse(at);
const row = { kind: 'pr_review', state: 'completed', stateReason: null, repoId: 'one', number: 3, prNumber: null, finishedAt: at } as const;

describe('daily merges', () => {
  const midday = new Date(2026, 2, 10, 12).getTime();
  const on = (day: number) => ({ ...row, finishedAt: new Date(2026, 2, day).toISOString() });

  it('includes the first local midnight, fills empty days and counts a PR once per repo', () => {
    const { days, peak, summary } = dailyMerges([
      on(3), on(4), { ...on(4), kind: 'feature', prNumber: 3 },
      { ...on(4), repoId: 'two', state: 'closed', stateReason: mergedEarlyReason(3) },
      { ...on(10), number: 4 }, { ...on(10), number: 5, state: 'closed' },
      { ...row, finishedAt: null }, { ...row, finishedAt: 'bad' }, on(11),
    ], 7, midday);
    expect(days.map(d => d.count)).toEqual([2, 0, 0, 0, 0, 0, 1]);
    expect(peak).toBe(2);
    expect(summary).toBe('3 total · 0.4 per day');
  });

  it('shows 30 calendar days across a month boundary and handles an empty archive', () => {
    const month = dailyMerges([on(10 - 29), { ...on(10 - 30), number: 4 }], 30, midday);
    expect(month.days).toHaveLength(30);
    expect(month.days[0]).toMatchObject({ date: 'Feb 9', count: 1 });
    expect(month.days.at(-1)?.date).toBe('Mar 10');
    expect(dailyMerges([], 30, midday)).toMatchObject({ peak: 0, summary: '0 total · 0.0 per day' });
  });
});

describe('rolling merge goal', () => {
  it('counts unique PRs across repositories and includes early merges across midnight', () => {
    const goal = dailyMergeGoal([
      row,
      { ...row, kind: 'feature', number: 47, prNumber: 3 },
      { ...row, repoId: 'two', state: 'closed', stateReason: mergedEarlyReason(3), finishedAt: '2026-12-14T01:15:35.001Z' },
      { ...row, number: 4, finishedAt: '2026-12-14T01:15:35Z' },
      { ...row, number: 5, finishedAt: '2026-12-15T01:15:36Z' },
      { ...row, number: 6, state: 'closed' },
      { ...row, number: 7, kind: 'issue' },
    ], now);
    expect(goal).toMatchObject({ count: 2, target: 100, remaining: 98 });
  });

  it('reports the full count above target, and expires a merge at 24 hours', () => {
    const history = Array.from({ length: 103 }, (_, number) => ({ ...row, number }));
    expect(dailyMergeGoal(history, now)).toMatchObject({ count: 103, remaining: 0, detail: 'Goal reached' });
    expect(dailyMergeGoal(history, now + 86_400_000)).toMatchObject({ count: 0, remaining: 100 });
  });

  it('distinguishes an empty archive from unavailable or undated history', () => {
    expect(dailyMergeGoal([], now)?.count).toBe(0);
    expect(dailyMergeGoal(null, now)).toBeNull();
    expect(dailyMergeGoal([{ ...row, finishedAt: null }], now)).toBeNull();
    expect(dailyMergeGoal([{ ...row, finishedAt: 'bad' }], now)).toBeNull();
  });
});
