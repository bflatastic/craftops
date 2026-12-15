import type { RealtimeState } from '@craftops/api-client';
import { BUILD_WAIT, mergedEarlyReason } from '@craftops/contracts';
import { describe, expect, it } from 'vitest';

import { TASK_FILTERS, activeWorkers, connectionAnnouncement, countNeedsYou, countUnread, displayState, eventMessage, filterMerges, filterTasks, groupCounts, isGroupFilter, mergeEvents, mergeFilters, needsYou, notices, pickable, pullRequestOf, relatedTasks, selectAccounts, selectPhase, selectQueueRepos, selectRepos, selectRunningTasks, selectTask, selectTasks, selectTaskWait } from './selectors';
import { event, run, snapshot, task } from './test-data';

const state = (over: Partial<RealtimeState> = {}): RealtimeState => ({ status: 'live', snapshot: snapshot(), syncedAt: 1, stale: false, error: null, ...over });

const tasks = [
  task({ id: 'a', number: 11, title: 'Add dark mode', state: 'failed', stateReason: 'Tests failed three times', priority: 2 }),
  task({ id: 'b', number: 12, title: 'Fix login redirect', state: 'ready_for_merge', priority: 0 }),
  task({ id: 'c', number: 13, title: 'Refactor canvas', state: 'implementing', priority: 1, repoId: 'r2' }),
  task({ id: 'd', number: 120, title: 'Bump deps', state: 'blocked', priority: 2, updatedAt: '2026-12-02T10:00:00.000Z' }),
  task({ id: 'e', number: 14, title: 'Old work', state: 'completed', priority: 3 }),
];

it('separates an idle writer from a live build wait and clears stale waits when work resumes', () => {
  const t = task({ state: 'implementing', stateReason: 'Waiting for a free writing agent within build capacity (9 of 9 in use)' });
  const current = (lastActivity: string) => state({ snapshot: snapshot({ runs: [run({ taskId: t.id, status: 'running', lastActivity })] }) });
  expect(selectTaskWait(state({ snapshot: snapshot({ runs: [] }) }), t)).toBe('agent');
  expect(selectTaskWait(current(BUILD_WAIT), t)).toBe('build');
  expect(selectTaskWait(current('Bash: cargo test'), t)).toBeUndefined();
});

describe('Merged PRs', () => {
  const early = task({ kind: 'pr_review', id: 'early', number: 26, state: 'closed', stateReason: mergedEarlyReason(26), author: 'Ada' });
  const feature = task({ kind: 'feature', id: 'feature', number: 88, prNumber: 27, state: 'completed', title: 'New home screen' });
  const history = [early, feature, task({ id: 'other', repoId: 'r2', prNumber: 26, state: 'completed' })];

  it('marks early merges without affecting actions or confusing them with a closure', () => {
    expect(displayState(early)).toBe('completed');
    expect(early.state).toBe('closed');
    expect(displayState({ ...early, stateReason: 'Closed without merging' })).toBe('closed');
  });

  it('keeps all-time totals for inactive repositories and lists enabled repositories with no merges', () => {
    const repo = snapshot().repos[0]!;
    expect(mergeFilters(history, [repo, { ...repo, id: 'r2', name: 'tools', enabled: false }, { ...repo, id: 'r3', name: 'new' }])).toEqual([
      { id: '', label: 'All', count: 3 },
      { id: 'r1', label: 'app', count: 2 },
      { id: 'r2', label: 'tools', count: 1 },
      { id: 'r3', label: 'new', count: 0 },
    ]);
    expect(mergeFilters(history, [repo]).at(-1)).toEqual({ id: 'r2', label: 'r2', count: 1 });
  });

  it('matches the PR number, title or author and preserves server ordering across repositories', () => {
    expect(filterMerges(history, '', '')).toBe(history);
    expect(filterMerges(history, '', '#26')).toEqual([early, history[2]]);
    expect(filterMerges(history, 'r1', '26')).toEqual([early]);
    expect(filterMerges(history, '', '#88')).toEqual([]);
    expect(filterMerges(history, '', ' Home ')).toEqual([feature]);
    expect(filterMerges(history, 'r1', '@ada')).toEqual([early]);
  });
});

describe('store selectors', () => {
  it('ignores repository sync noise in queues without hiding health or scheduling changes elsewhere', () => {
    const original = state();
    const repo = selectRepos(original)[0]!;
    const synced = state({ snapshot: snapshot({ repos: [{ ...repo, lastSyncedAt: '2026-12-14T02:00:00Z', health: 'degraded' }] }) });
    const queue = selectQueueRepos(original);
    expect(selectQueueRepos(synced)).toBe(queue);
    expect(selectRepos(synced)[0]?.health).toBe('degraded');
    for (const patch of [{ autoStart: false }, { enabled: false }, { owner: 'other' }, { name: 'new' }, { id: 'r2' }]) {
      const changed = state({ snapshot: snapshot({ repos: [{ ...repo, ...patch }] }) });
      expect(selectQueueRepos(changed)).not.toBe(queue);
      expect(selectQueueRepos(changed)[0]).toMatchObject(patch);
    }
    expect(selectQueueRepos(original)).toBe(queue);
    expect(selectQueueRepos(state({ snapshot: null }))).toEqual([]);
  });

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
    expect(groupCounts(tasks)).toEqual({
      all: 5, open: 4, attention: 2, active: 1, review: 1, waiting: 0, backlog: 0, aside: 0, done: 1,
      'needs-you': 3, ready_for_merge: 1, running: 0, 'not-started': 0, waiting_ci: 0, changes_requested: 0,
    });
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

describe('task queues', () => {
  const repo = snapshot().repos[0]!;
  const repos = [repo, { ...repo, id: 'r2', autoStart: false }, { ...repo, id: 'r3', enabled: false }];
  const all = [
    ...tasks.map((t) => ({ ...t, startedAt: t.createdAt })),
    task({ id: 'triage', state: 'discovered' }),
    task({ id: 'test', state: 'validating', repoId: 'r2', startedAt: '2026-12-01T10:00:00.000Z' }),
    task({ id: 'ci', state: 'waiting_ci', prNumber: 72 }),
    task({ id: 'changes', state: 'changes_requested', kind: 'pr_review' }),
    task({ id: 'manual', state: 'discovered', repoId: 'r2' }),
    task({ id: 'feature', state: 'discovered', kind: 'feature' }),
    task({ id: 'disabled', state: 'discovered', kind: 'feature', repoId: 'r3' }),
  ];
  const runs = [
    run({ taskId: 'triage', role: 'triage' }),
    run({ id: 'second', taskId: 'test', role: 'validate' }),
    run({ id: 'third', taskId: 'c', status: 'succeeded' }),
    run({ id: 'fourth', taskId: 'missing' }),
  ];
  const running = selectRunningTasks(state({ snapshot: snapshot({ runs }) }));

  it('distinguishes actual running work, review states and work requiring a start', () => {
    const counts = groupCounts(all, null, repos, running);
    expect(counts).toMatchObject({ 'needs-you': 3, ready_for_merge: 1, running: 2, 'not-started': 2, waiting_ci: 1, changes_requested: 1 });
    const list = (group: Parameters<typeof filterTasks>[1]['group'], query = '') => filterTasks(all, { group, query, repoId: null }, repos, running);
    expect(list('needs-you')).toEqual(needsYou(all));
    expect(list('not-started')).toEqual(pickable(all, repos));
    expect(list('ready_for_merge').map((t) => t.id)).toEqual(['b']);
    expect(list('running').map((t) => t.id)).toEqual(['test', 'triage']);
    expect(list('waiting_ci', '#72').map((t) => t.id)).toEqual(['ci']);
    expect(list('changes_requested', '#72')).toEqual([]);
  });

  it('opens every displayed count as a route, including when scoped to a repository', () => {
    for (const repoId of [null, 'r1', 'r2', 'r3']) {
      const counts = groupCounts(all, repoId, repos, running);
      for (const { id: group } of TASK_FILTERS) {
        expect(isGroupFilter(group)).toBe(true);
        expect(filterTasks(all, { group, repoId, query: '' }, repos, running)).toHaveLength(counts[group]);
      }
    }
  });

  it('ignores duplicate runs and heartbeats, but notices a replacement in the same slot', () => {
    const ids = (taskId: string, heartbeatAt: string) => selectRunningTasks(state({ snapshot: snapshot({ runs: [run({ taskId, heartbeatAt }), run({ id: 'also', taskId })] }) }));
    const first = ids('a', '2026-12-01T11:00:00.000Z');
    expect([...first]).toEqual(['a']);
    expect(ids('a', '2026-12-01T11:00:05.000Z')).toBe(first);
    expect([...ids('b', '2026-12-01T11:00:10.000Z')]).toEqual(['b']);
    expect(selectRunningTasks(state({ snapshot: null })).size).toBe(0);
  });
});

describe('related tasks', () => {
  it('uses the source number for a PR review and the published PR when a task opens one', () => {
    const source = task({ kind: 'pr_review', number: 38, url: 'https://github.com/acme/app/pull/38' });
    const published = { prNumber: 42, prUrl: 'https://github.com/acme/app/pull/42' };
    expect(pullRequestOf(source)).toEqual({ number: 38, url: source.url });
    expect(pullRequestOf({ ...source, ...published })).toEqual({ number: 42, url: published.prUrl });
    expect(pullRequestOf(task(published))).toEqual({ number: 42, url: published.prUrl });
    expect(pullRequestOf(task())).toBeNull();
    expect(pullRequestOf(task({ prNumber: 42 }))?.url).toBeNull();
    expect(pullRequestOf(task({ prNumber: 42 }), 'acme/app')?.url).toBe(published.prUrl);
  });

  it('links only current blockers, including a task outside the snapshot', () => {
    const waiting = task({ id: 'wait', state: 'waiting_scope_lock' });
    const detail = { task: waiting, timeline: [], blockedByTaskIds: ['c', 'wait', 'c', 'older'] };
    const s = state({ snapshot: snapshot({ tasks }) });
    expect(relatedTasks(waiting, detail)).toEqual({ title: 'Blocked by', ids: ['c', 'older'] });
    expect(selectTask(s, 'c')).toBe(tasks[2]);
    expect(selectTask(s, 'older')).toBeUndefined();
    expect(relatedTasks({ ...waiting, version: 2 }, detail)).toBeNull();
    expect(relatedTasks({ ...waiting, id: 'other' }, detail)).toBeNull();
    expect(relatedTasks(waiting, null)).toBeNull();
  });

  it.each(['roadmap.read', 'roadmap.compared', 'roadmap.planned'])('links the proposals of a %s report in their original order', (type) => {
    const report = task({ kind: 'roadmap', state: 'closed' });
    const timeline = [event(1, { type, data: { featureIds: ['b', null, '', 'a', 'b'] } })];
    expect(relatedTasks(report, { task: report, timeline, blockedByTaskIds: [] })).toEqual({ title: 'Proposed features', ids: ['b', 'a'] });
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
