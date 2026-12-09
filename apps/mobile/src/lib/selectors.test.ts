import type { RealtimeState } from '@craftops/api-client';
import { describe, expect, it } from 'vitest';

import { activeWorkers, connectionAnnouncement, countNeedsYou, countUnread, eventMessage, filterTasks, groupCounts, isGroupFilter, mergeEvents, needsYou, notices, pickable, selectAccounts, selectPhase, selectTasks } from './selectors';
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
  it('lists blocked and failed before ready-for-merge, and the badge counts the same tasks', () => {
    // b is the most urgent by priority, but it only waits for a merge review
    expect(needsYou(tasks).map((t) => t.id)).toEqual(['a', 'd', 'b']);
    expect(countNeedsYou(state({ snapshot: snapshot({ tasks }) }))).toBe(needsYou(tasks).length);
  });
});

describe('pickable', () => {
  it('lists what nobody started in an enabled repository where the user picks the work, most important first', () => {
    const [repo] = snapshot().repos;
    const repos = [{ ...repo!, id: 'r1', enabled: true, autoStart: false }, { ...repo!, id: 'r2', enabled: true, autoStart: true }, { ...repo!, id: 'r3', enabled: false, autoStart: false }];
    const found = [
      task({ id: 'p', state: 'discovered', priority: 2 }),
      task({ id: 'q', state: 'discovered', priority: 0 }),
      task({ id: 'r', state: 'queued', startedAt: '2026-12-01T10:00:00.000Z' }),
      task({ id: 's', state: 'discovered', repoId: 'r2' }),
      task({ id: 't', state: 'discovered', repoId: 'r3' }),
      task({ id: 'u', state: 'failed' }),
    ];
    expect(pickable(found, repos).map((t) => t.id)).toEqual(['q', 'p']);
  });
});

describe('groupCounts', () => {
  it('counts every task once, by state group', () => {
    expect(groupCounts(tasks)).toEqual({ all: 5, open: 4, attention: 2, active: 1, review: 1, waiting: 0, backlog: 0, aside: 0, done: 1 });
    // what was set aside is not open work: it has its own group
    expect(groupCounts([...tasks, task({ id: 's', state: 'set_aside' })])).toMatchObject({ all: 6, open: 4, aside: 1 });
    expect(filterTasks([...tasks, task({ id: 's', state: 'set_aside' })], { group: 'open', repoId: null, query: '' }).map((t) => t.id)).not.toContain('s');
  });

  it('keeps what waits to be started out of the open list, under Backlog, until a search asks for it', () => {
    const [repo] = snapshot().repos;
    const repos = [{ ...repo!, id: 'r1', enabled: true, autoStart: false }];
    // work that ran has a start time; only `n` was never started
    const found = [...tasks.map((t) => ({ ...t, startedAt: t.createdAt })), task({ id: 'n', number: 77, state: 'discovered' })];
    expect(groupCounts(found, null, repos)).toMatchObject({ all: 6, open: 4, backlog: 1 });
    const open = { group: 'open' as const, repoId: null, query: '' };
    expect(filterTasks(found, open, repos).map((t) => t.id)).not.toContain('n');
    expect(filterTasks(found, { ...open, group: 'backlog' }, repos).map((t) => t.id)).toEqual(['n']);
    expect(filterTasks(found, { ...open, query: '#77' }, repos).map((t) => t.id)).toEqual(['n']);
  });

  it('respects the repository filter', () => {
    expect(groupCounts(tasks, 'r2')).toMatchObject({ all: 1, active: 1, attention: 0 });
  });
});

describe('filterTasks', () => {
  const ids = (filter: Parameters<typeof filterTasks>[1]) => filterTasks(tasks, filter).map((t) => t.id);

  it('finds a task by the number of the pull request it opened', () => {
    const withPr = [...tasks, task({ id: 'p', number: 3352, state: 'waiting_ci', prNumber: 3406 })];
    for (const query of ['3406', '#3406', '3352']) expect(filterTasks(withPr, { group: 'open', repoId: null, query }).map((t) => t.id)).toEqual(['p']);
  });

  it('by default leaves out finished work and orders by state group, then priority, then age', () => {
    // attention (a and d tie on priority and age, so id decides), then active, then review; the completed task e is not listed
    expect(ids({ group: 'open', repoId: null, query: '' })).toEqual(['a', 'd', 'c', 'b']);
    expect(ids({ group: 'done', repoId: null, query: '' })).toEqual(['e']);
    // finished work: the latest first
    const earlier = task({ id: 'f', state: 'completed', finishedAt: '2026-12-01T10:00:00.000Z' });
    const later = task({ id: 'g', state: 'closed', finishedAt: '2026-12-02T10:00:00.000Z' });
    expect(filterTasks([earlier, later], { group: 'done', repoId: null, query: '' }).map((t) => t.id)).toEqual(['g', 'f']);
  });

  it('orders by priority before age inside a group', () => {
    const urgent = task({ id: 'u', state: 'failed', priority: 0, createdAt: '2026-12-03T10:00:00.000Z' });
    expect(filterTasks([...tasks, urgent], { group: 'attention', repoId: null, query: '' }).map((t) => t.id)).toEqual(['u', 'a', 'd']);
  });

  it('filters by repository', () => {
    expect(ids({ group: 'open', repoId: 'r2', query: '' })).toEqual(['c']);
  });

  it('searches the title case-insensitively and the number with or without #', () => {
    expect(ids({ group: 'open', repoId: null, query: 'LOGIN' })).toEqual(['b']);
    expect(ids({ group: 'open', repoId: null, query: '#12' })).toEqual(['d', 'b']);
    expect(ids({ group: 'open', repoId: null, query: ' 120 ' })).toEqual(['d']);
  });

  it('does not reorder the snapshot array it was given', () => {
    const before = tasks.map((t) => t.id);
    filterTasks(tasks, { group: 'open', repoId: null, query: '' });
    expect(tasks.map((t) => t.id)).toEqual(before);
  });

  it('accepts only known group filters from the route', () => {
    expect(isGroupFilter('attention')).toBe(true);
    expect(isGroupFilter('open')).toBe(true);
    expect(isGroupFilter('all')).toBe(false);
    expect(isGroupFilter('nonsense')).toBe(false);
    expect(isGroupFilter(undefined)).toBe(false);
  });
});

describe('eventMessage', () => {
  it('shows state labels instead of state ids in a transition', () => {
    const transition = event(1, { message: '#160 waiting_ci → ready_for_merge: checks passed', data: { from: 'waiting_ci', to: 'ready_for_merge' } });
    expect(eventMessage(transition)).toBe('#160 Waiting for CI → Ready for merge review: checks passed');
  });

  it('leaves every other message, and unknown state ids, as sent', () => {
    expect(eventMessage(event(2, { type: 'run.started', message: 'a → b', data: { from: 'a', to: 'b' } }))).toBe('a → b');
    expect(eventMessage(event(3, { message: 'x → y', data: { from: 'x', to: 'y' } }))).toBe('x → y');
    expect(eventMessage(event(4))).toBe('event 4');
  });
});

describe('connectionAnnouncement', () => {
  it('speaks once when the connection is lost and once when it is back', () => {
    const offline = state({ status: 'offline' });
    expect(connectionAnnouncement(offline, false)).toMatch(/^Offline/);
    // retries flip between offline and connecting: the same outage is not announced again
    expect(connectionAnnouncement(offline, true)).toBeNull();
    expect(connectionAnnouncement(state({ status: 'connecting' }), false)).toBeNull();
    expect(connectionAnnouncement(state(), true)).toMatch(/^Back online/);
  });

  it('stays silent on the first connection and when there is no saved data to talk about', () => {
    expect(connectionAnnouncement(state(), false)).toBeNull();
    expect(connectionAnnouncement(state({ status: 'offline', snapshot: null }), false)).toBeNull();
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

describe('accounts', () => {
  it('has none for a snapshot kept from before accounts existed', () => {
    const kept = state({ snapshot: { ...snapshot(), accounts: undefined } as unknown as RealtimeState['snapshot'] });
    expect(selectAccounts(kept)).toEqual([]);
    // the same empty list every time, so nothing renders again for it
    expect(selectAccounts(kept)).toBe(selectAccounts(state({ snapshot: null })));
  });
});

describe('inbox', () => {
  const told = (seq: number, to: string, ts: string) => event(seq, { type: 'task.transition', taskId: 'a', ts, data: { from: 'reviewing', to } });
  const events = [told(4, 'completed', '2026-12-06T17:00:00.000Z'), told(3, 'implementing', '2026-12-06T16:00:00.000Z'), told(2, 'blocked', '2026-12-06T15:00:00.000Z'), event(1, { type: 'run.finished', taskId: 'a', data: { to: 'failed' } })];

  it('holds only the transitions a person is told about', () => {
    expect(notices(events).map((e) => e.seq)).toEqual([4, 2]);
  });

  it('counts what happened after the newest entry this device has shown', () => {
    const s = state({ snapshot: snapshot({ recentEvents: events }) });
    expect(countUnread(s, 0)).toBe(2);
    expect(countUnread(s, Date.parse('2026-12-06T15:00:00.000Z'))).toBe(1);
    expect(countUnread(s, Date.parse('2026-12-06T17:00:00.000Z'))).toBe(0);
  });
});
