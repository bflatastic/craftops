import { describe, expect, it } from 'vitest';
import { NEEDS_APPROVAL } from '@craftops/contracts';
import { makeTask } from '../test/fixtures';
import { DEFAULT_VIEW, NEEDS_YOU, NOT_STARTED, RUNNING, eventMessage, filterTasks, isLegal, legalActions, legalTargets, parseView, pickableTasks, serializeView, sortTasks, summarizeResults, toggleSelection, upcomingTasks, type RepoLookup } from './tasks';
import { relatedTaskPath, taskBackPath } from '../app/router';

const repos = new Map([
  ['r1', 'acme/app'],
  ['r2', 'acme/docs'],
]);
const tasks = [
  makeTask({ id: 'a', number: 1, title: 'Fix zoom', state: 'queued', priority: 2, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-04T00:00:00Z' }),
  makeTask({ id: 'b', number: 2, title: 'Export dialog', state: 'implementing', priority: 1, createdAt: '2026-12-02T00:00:00Z', updatedAt: '2026-12-03T00:00:00Z', usage: { ...makeTask().usage, costUsd: 2 } }),
  makeTask({ id: 'c', number: 3, title: 'Flaky test', state: 'failed', stateReason: 'Tests failed', priority: 0, repoId: 'r2', createdAt: '2026-12-03T00:00:00Z', updatedAt: '2026-12-05T00:00:00Z' }),
  makeTask({ id: 'd', number: 4, title: 'Typo', kind: 'pr_review', state: 'paused', pausedFrom: 'queued', priority: 2, createdAt: '2026-11-30T00:00:00Z' }),
  makeTask({ id: 'e', number: 5, title: 'Old work', state: 'completed', priority: 3 }),
];
const ids = (list: readonly { id: string }[]) => list.map((t) => t.id).join('');
const view = (patch: Partial<typeof DEFAULT_VIEW>) => ({ ...DEFAULT_VIEW, ...patch });

describe('task view', () => {
  it('preserves a filtered tree across nested blocker jumps without changing the saved layout', () => {
    const current = view({ view: 'tree', q: '#5 + svg', repo: 'r1', status: RUNNING, sort: 'cost' });
    const search = serializeView(current);
    expect(parseView(search)).toEqual(current);
    const first = relatedTaskPath('t2', 't1', search);
    const second = relatedTaskPath('t3', 't2', first.split('?')[1]!);
    expect(taskBackPath(second.split('?')[1]!)).toBe(first);
    expect(taskBackPath(first.split('?')[1]!)).toBe(`/tasks/t1?${search}`);
    expect(taskBackPath(search)).toBe(`/tasks?${search}`);
  });
  it('round-trips through the URL and writes only non-defaults', () => {
    expect(serializeView(DEFAULT_VIEW)).toBe('');
    const v = view({ view: 'board', q: 'zoom fix', repo: 'r2', status: 'g:attention', kind: 'issue', priority: '0', blocker: true, done: true, sort: 'cost', dir: 'asc' });
    expect(parseView(serializeView(v))).toEqual(v);
  });
  it('falls back to defaults for unknown parameters', () => {
    expect(parseView('view=grid&status=nope&sort=name&priority=9&dir=sideways')).toEqual(DEFAULT_VIEW);
    expect(parseView('sort=cost').dir).toBe('desc');
    expect(parseView(`status=${NEEDS_YOU}`).status).toBe(NEEDS_YOU);
    expect(parseView(`status=${NOT_STARTED}`).status).toBe(NOT_STARTED);
  });
});

describe('eventMessage', () => {
  it('shows state labels for a transition and leaves every other event as sent', () => {
    expect(eventMessage({ type: 'task.transition', message: '#12 waiting_ci → ready_for_merge: checks passed', data: { from: 'waiting_ci', to: 'ready_for_merge' } })).toBe('#12 Waiting for CI → Ready for merge review: checks passed');
    expect(eventMessage({ type: 'task.reprioritized', message: '#12 priority 2 → 0', data: { from: 2, to: 0 } })).toBe('#12 priority 2 → 0');
  });
});

describe('filterTasks', () => {
  it('filters on actual runs, including triage before a task reaches an active state', () => {
    const discovered = makeTask({ id: 'triage', state: 'discovered' });
    const active = new Set(['triage']);
    expect(ids(filterTasks([...tasks, discovered], view({ status: RUNNING }), repos, undefined, active))).toBe('triage');
    expect(filterTasks(tasks, view({ status: RUNNING }), repos)).toEqual([]);
  });
  it('searches title, #number and repository, requiring every term', () => {
    expect(ids(filterTasks(tasks, view({ q: 'zoom' }), repos))).toBe('a');
    expect(ids(filterTasks(tasks, view({ q: '#3' }), repos))).toBe('c');
    expect(ids(filterTasks(tasks, view({ q: 'acme/docs' }), repos))).toBe('c');
    expect(ids(filterTasks(tasks, view({ q: 'fix docs' }), repos))).toBe('');
  });
  it('finds a task by the number of the pull request it opened', () => {
    expect(ids(filterTasks([...tasks, makeTask({ id: 'p', number: 9, state: 'waiting_ci', prNumber: 3406 })], view({ q: '3406' }), repos))).toBe('p');
  });
  it('filters by repo, state, group, kind, priority and blocker', () => {
    expect(ids(filterTasks(tasks, view({ repo: 'r2' }), repos))).toBe('c');
    expect(ids(filterTasks(tasks, view({ status: 'paused' }), repos))).toBe('d');
    expect(ids(filterTasks(tasks, view({ status: 'g:attention' }), repos))).toBe('c');
    expect(ids(filterTasks(tasks, view({ kind: 'pr_review' }), repos))).toBe('d');
    expect(ids(filterTasks(tasks, view({ priority: '2' }), repos))).toBe('ad');
    expect(ids(filterTasks(tasks, view({ blocker: true }), repos))).toBe('cd');
  });
  it('hides finished work unless it is asked for', () => {
    expect(ids(filterTasks(tasks, DEFAULT_VIEW, repos))).toBe('abcd');
    expect(ids(filterTasks(tasks, view({ done: true }), repos))).toBe('abcde');
    expect(ids(filterTasks(tasks, view({ status: 'g:done' }), repos))).toBe('e');
    expect(ids(filterTasks(tasks, view({ status: 'completed' }), repos))).toBe('e');
  });
  it('lists what was set aside only when it is asked for, like finished work, and never as needing the user or as upcoming', () => {
    const all = [...tasks, makeTask({ id: 's', state: 'set_aside' }), makeTask({ id: 'w', state: 'waiting_reporter' })];
    expect(ids(filterTasks(all, DEFAULT_VIEW, repos))).toBe('abcdw');
    expect(ids(filterTasks(all, view({ done: true }), repos))).toBe('abcdesw');
    expect(ids(filterTasks(all, view({ status: 'g:aside' }), repos))).toBe('s');
    expect(ids(filterTasks(all, view({ status: 'set_aside' }), repos))).toBe('s');
    expect(ids(filterTasks(all, view({ status: NEEDS_YOU }), repos))).toBe('c');
    // a task that waits for its reporter is not lined up: nobody knows when the answer comes
    expect(ids(upcomingTasks(all))).toBe('a');
    expect(parseView('status=g%3Aaside').status).toBe('g:aside');
  });
  it('filters to what needs the user: blocked, failed and ready for merge review', () => {
    const ready = makeTask({ id: 'f', state: 'ready_for_merge' });
    expect(ids(filterTasks([...tasks, ready], view({ status: NEEDS_YOU }), repos))).toBe('cf');
  });
});

describe('sortTasks', () => {
  it('sorts by each key in both directions with a stable tiebreak', () => {
    // the default: state group (attention, active, …, done), then priority, then age
    expect(ids(sortTasks(tasks, 'state', 'asc'))).toBe('cbdae');
    expect(ids(sortTasks(tasks.slice(0, 4), 'priority', 'asc'))).toBe('cbda');
    expect(ids(sortTasks(tasks.slice(0, 4), 'age', 'desc'))).toBe('dabc');
    expect(ids(sortTasks(tasks.slice(0, 3), 'updated', 'desc'))).toBe('cab');
    // age counts from the day it was opened on GitHub, when that is known
    expect(ids(sortTasks([tasks[0]!, { ...tasks[1]!, openedAt: '2026-11-01T00:00:00Z' }], 'age', 'desc'))).toBe('ba');
    // the latest finished first; what is not finished comes last
    expect(ids(sortTasks([tasks[0]!, { ...tasks[1]!, finishedAt: '2026-12-04T00:00:00Z' }, { ...tasks[2]!, finishedAt: '2026-12-05T00:00:00Z' }], 'finished', 'desc'))).toBe('cba');
    expect(ids(sortTasks(tasks.slice(0, 3), 'cost', 'desc'))).toBe('bac');
  });
  it('lists upcoming work in dispatch order without paused or active tasks', () => {
    expect(ids(upcomingTasks(tasks))).toBe('a');
  });
});

describe('legal actions', () => {
  const [queued, active, failed, paused, done] = tasks as [(typeof tasks)[0], (typeof tasks)[0], (typeof tasks)[0], (typeof tasks)[0], (typeof tasks)[0]];
  it('follows the state machine for a single task', () => {
    expect(legalActions([queued])).toEqual(['pause', 'cancel', 'reprioritize', 'delete']);
    expect(legalActions([failed])).toEqual(['pause', 'cancel', 'retry', 'reprioritize', 'delete']);
    expect(legalActions([paused])).toEqual(['resume', 'cancel', 'reprioritize', 'delete']);
    // a finished task can only be deleted, or followed up once it is merged; one an agent is working on has to be cancelled first
    expect(legalActions([done])).toEqual(['follow_up', 'delete']);
    expect(isLegal(active, 'delete')).toBe(false);
    expect(isLegal(active, 'retry')).toBe(false);
    // what waits for an approval is approved, not retried
    const waiting = { ...failed, state: 'blocked' as const, stateReason: `${NEEDS_APPROVAL}a feature outside the scope` };
    expect(legalActions([waiting])).toEqual(['approve', 'pause', 'cancel', 'reprioritize', 'delete']);
    expect(legalActions([{ ...waiting, stateReason: 'Something else' }])).toEqual(['pause', 'cancel', 'retry', 'reprioritize', 'delete']);
    // CI can be skipped only while a task waits for it
    expect(legalActions([{ ...queued, state: 'waiting_ci' }])).toEqual(['pause', 'cancel', 'skip_ci', 'reprioritize', 'delete']);
    expect(isLegal(queued, 'skip_ci')).toBe(false);
    // someone else's pull request that waits for its author can be taken over; one's own is retried
    const theirs = { ...queued, kind: 'pr_review' as const, state: 'changes_requested' as const, contributorOwned: true };
    expect(legalActions([theirs])).toEqual(['pause', 'cancel', 'take_over', 'reprioritize', 'delete']);
    expect(legalActions([{ ...theirs, contributorOwned: false }])).toEqual(['pause', 'cancel', 'retry', 'reprioritize', 'delete']);
    expect(isLegal({ ...theirs, state: 'ready_for_merge' }, 'take_over')).toBe(false);
    // only a merged task can be followed up; the task pane offers it where the review left findings open
    expect(isLegal(done, 'follow_up')).toBe(true);
    expect(isLegal({ ...done, state: 'cancelled' }, 'follow_up')).toBe(false);
  });
  it('offers a bulk action when it is legal for at least one selected task and targets only those', () => {
    expect(legalActions([queued, paused, done])).toEqual(['pause', 'resume', 'cancel', 'follow_up', 'reprioritize', 'delete']);
    expect(ids(legalTargets([queued, paused, done], 'pause'))).toBe('a');
    expect(ids(legalTargets([queued, failed, done], 'retry'))).toBe('c');
    expect(legalActions([])).toEqual([]);
  });
  it('reports bulk results per task', () => {
    const summary = summarizeResults('pause', [{ taskId: 'a', ok: true, error: null }, { taskId: 'c', ok: false, error: 'Already terminal' }], tasks);
    expect(summary).toEqual({ ok: 1, failures: ['#3: Already terminal'], text: '1 paused, 1 failed' });
  });
});

describe('work the user picks', () => {
  // r1: the user picks · r2: works by itself · r3: the user picks, but it is switched off
  const settings: RepoLookup = new Map([
    ['r1', { enabled: true, autoStart: false }],
    ['r2', { enabled: true, autoStart: true }],
    ['r3', { enabled: false, autoStart: false }],
  ]);
  const found = [
    makeTask({ id: 'p', number: 11, state: 'discovered', priority: 2 }),
    makeTask({ id: 'q', number: 12, state: 'discovered', priority: 0 }),
    makeTask({ id: 'r', number: 13, state: 'queued', startedAt: '2026-12-01T00:00:00Z' }),
    makeTask({ id: 's', number: 14, state: 'discovered', repoId: 'r2' }),
    makeTask({ id: 't', number: 15, state: 'discovered', repoId: 'r3' }),
    makeTask({ id: 'u', number: 16, state: 'failed' }),
  ];
  it('offers Start only for a task nobody asked for, in an enabled repository where the user picks', () => {
    expect(ids(legalTargets(found, 'start', settings))).toBe('pq');
    expect(legalActions([found[0]!], settings)[0]).toBe('start');
    // without the repositories nothing can be said, so nothing is offered
    expect(ids(legalTargets(found, 'start'))).toBe('');
  });
  it('offers Run now for the same tasks, and for a started one that waits for a free agent', () => {
    const waits = makeTask({ id: 'v', number: 17, state: 'queued', repoId: 'r2', startedAt: '2026-12-01T00:00:00Z', stateReason: 'Waiting for a free agent slot (2 of 2 in use)' });
    expect(ids(legalTargets([...found, waits], 'run_now', settings))).toBe('pqv');
    expect(legalActions([found[0]!], settings).slice(0, 2)).toEqual(['start', 'run_now']);
    expect(ids(legalTargets([...found, waits], 'run_now'))).toBe('');
  });
  it('lists what can be started by priority, filters to it, and keeps it out of the upcoming work', () => {
    expect(ids(pickableTasks(found, settings))).toBe('qp');
    expect(ids(filterTasks(found, view({ status: NOT_STARTED }), repos, settings))).toBe('pq');
    // the list is for work that is going on: what waits to be started is left out until asked for
    expect(ids(filterTasks(found, view({}), repos, settings))).toBe('rstu');
    expect(ids(filterTasks(found, view({ backlog: true }), repos, settings))).toBe('pqrstu');
    expect(parseView(serializeView(view({ backlog: true }))).backlog).toBe(true);
    expect(serializeView(view({}))).toBe('');
    expect(ids(upcomingTasks(found, settings))).toBe('rst');
  });
});

describe('toggleSelection', () => {
  const order = ['a', 'b', 'c', 'd'];
  it('toggles one id', () => {
    const one = toggleSelection(new Set(), order, 'b', null, false);
    expect([...one]).toEqual(['b']);
    expect([...toggleSelection(one, order, 'b', 'b', false)]).toEqual([]);
  });
  it('selects the range from the anchor with shift, in either direction', () => {
    expect([...toggleSelection(new Set(['a']), order, 'c', 'a', true)].sort()).toEqual(['a', 'b', 'c']);
    expect([...toggleSelection(new Set(['d']), order, 'b', 'd', true)].sort()).toEqual(['b', 'c', 'd']);
  });
  it('falls back to a plain toggle when the anchor is no longer visible', () => {
    expect([...toggleSelection(new Set(), order, 'c', 'gone', true)]).toEqual(['c']);
  });
});
