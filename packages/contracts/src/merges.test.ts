import { describe, expect, it } from 'vitest';
import { dailyMergeGoal } from './merges';
import { mergedEarlyReason } from './task';

const at = '2026-12-15T01:15:35Z';
const now = Date.parse(at);
const row = { kind: 'pr_review', state: 'completed', stateReason: null, repoId: 'one', number: 3, prNumber: null, finishedAt: at } as const;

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
