import type { RealtimeState } from '@craftops/api-client';
import { describe, expect, it } from 'vitest';

import { activeWorkers, countNeedsYou, filterTasks, groupCounts, isGroupFilter, mergeEvents, needsYou, selectPhase, selectTasks } from './selectors';
import { event, run, snapshot, task } from './test-data';

const state = (over: Partial<RealtimeState> = {}): RealtimeState => ({ status: 'live', snapshot: snapshot(), syncedAt: 1, stale: false, error: null, ...over });

const tasks = [
  task({ id: 'a', number: 11, title: 'Add dark mode', state: 'failed', stateReason: 'Tests failed three times', priority: 2 }),
  task({ id: 'b', number: 12, title: 'Fix login redirect', state: 'ready_for_merge', priority: 0 }),
  task({ id: 'c', number: 13, title: 'Refactor canvas', state: 'implementing', priority: 1, repoId: 'r2' }),
  task({ id: 'd', number: 120, title: 'Bump deps', state: 'blocked', priority: 2, updatedAt: '2026-12-02T10:00:00.000Z' }),
  task({ id: 'e', number: 14, title: 'Old work', state: 'completed', priority: 3 }),
];

describe('store selectors', () => {
  it('return the same reference while there is no snapshot, so subscribers do not re-render', () => {
    const empty = state({ snapshot: null });
    expect(selectTasks(empty)).toBe(selectTasks(state({ snapshot: null, status: 'offline' })));
  });

  it('return the snapshot slice itself', () => {
    const s = state();
    expect(selectTasks(s)).toBe(s.snapshot!.tasks);
  });

  it('report what to show before any data exists', () => {
    expect(selectPhase(state())).toBe('ready');
    expect(selectPhase(state({ snapshot: null, status: 'connecting' }))).toBe('loading');
    expect(selectPhase(state({ snapshot: null, status: 'offline' }))).toBe('error');
    // cached data wins over the connection state
    expect(selectPhase(state({ status: 'offline', stale: true }))).toBe('ready');
  });
});

describe('needsYou', () => {
  it('keeps ready-for-merge, blocked and failed, most urgent then most recent first', () => {
    expect(needsYou(tasks).map((t) => t.id)).toEqual(['b', 'd', 'a']);
    expect(countNeedsYou(state({ snapshot: snapshot({ tasks }) }))).toBe(3);
  });
});

describe('groupCounts', () => {
  it('counts every task once, by state group', () => {
    expect(groupCounts(tasks)).toEqual({ all: 5, attention: 2, active: 1, review: 1, waiting: 0, backlog: 0, done: 1 });
  });

  it('respects the repository filter', () => {
    expect(groupCounts(tasks, 'r2')).toMatchObject({ all: 1, active: 1, attention: 0 });
  });
});

describe('filterTasks', () => {
  const ids = (filter: Parameters<typeof filterTasks>[1]) => filterTasks(tasks, filter).map((t) => t.id);

  it('filters by group and repository', () => {
    expect(ids({ group: 'attention', repoId: null, query: '' })).toEqual(['d', 'a']);
    expect(ids({ group: 'all', repoId: 'r2', query: '' })).toEqual(['c']);
  });

  it('searches the title case-insensitively and the number with or without #', () => {
    expect(ids({ group: 'all', repoId: null, query: 'LOGIN' })).toEqual(['b']);
    expect(ids({ group: 'all', repoId: null, query: '#12' })).toEqual(['b', 'd']);
    expect(ids({ group: 'all', repoId: null, query: ' 120 ' })).toEqual(['d']);
  });

  it('does not reorder the snapshot array it was given', () => {
    const before = tasks.map((t) => t.id);
    filterTasks(tasks, { group: 'all', repoId: null, query: '' });
    expect(tasks.map((t) => t.id)).toEqual(before);
  });

  it('accepts only known group filters from the route', () => {
    expect(isGroupFilter('attention')).toBe(true);
    expect(isGroupFilter('all')).toBe(true);
    expect(isGroupFilter('nonsense')).toBe(false);
    expect(isGroupFilter(undefined)).toBe(false);
  });
});

describe('activeWorkers', () => {
  it('lists running runs with their task, longest-running first', () => {
    const runs = [
      run({ id: 'r-new', taskId: 'c', startedAt: '2026-12-01T11:00:00.000Z' }),
      run({ id: 'r-done', taskId: 'a', status: 'succeeded' }),
      run({ id: 'r-old', taskId: 'missing', startedAt: '2026-12-01T09:00:00.000Z' }),
    ];
    const workers = activeWorkers(runs, tasks);
    expect(workers.map((w) => w.run.id)).toEqual(['r-old', 'r-new']);
    expect(workers[0]!.task).toBeUndefined();
    expect(workers[1]!.task?.id).toBe('c');
  });
});

describe('mergeEvents', () => {
  it('merges live and fetched events without duplicates, newest first', () => {
    const merged = mergeEvents([event(5), event(4)], [event(4), event(3), event(6)], 'all');
    expect(merged.map((e) => e.seq)).toEqual([6, 5, 4, 3]);
  });

  it('keeps only the requested level', () => {
    const merged = mergeEvents([event(3, { level: 'error' }), event(2)], [event(1, { level: 'error' })], 'error');
    expect(merged.map((e) => e.seq)).toEqual([3, 1]);
  });
});
