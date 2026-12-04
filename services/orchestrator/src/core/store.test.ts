import { describe, expect, it } from 'vitest';
import { TASK_STATES, ZERO_USAGE, canTransition } from '@craftops/contracts';
import type { Repo, Task } from '@craftops/contracts';
import { migrate, openDb } from '../db';
import { MIGRATIONS } from './migrations';
import { createStore } from './store';
import type { ChangeBatch } from './types';

const repo: Repo = { id: 'r1', owner: 'acme', name: 'app', defaultBranch: 'main', enabled: true, mode: 'draft_pr', priority: 2, policyOverride: null, health: 'ok', healthDetail: null, lastSyncedAt: null };
const blank: Omit<Task, 'version' | 'updatedAt'> = {
  id: 't1', repoId: 'r1', kind: 'issue', number: 1, title: 'A task', url: '', author: 'alice', contributorOwned: false, labels: ['craftops'], state: 'discovered', stateReason: null, pausedFrom: null,
  priority: 2, complexity: null, scope: ['src/a/'], dependsOn: [], plan: null, baseRef: null, baseSha: null, branch: null, headSha: null, validatedSha: null, reviewedSha: null, reviewVerdict: null,
  prNumber: null, prUrl: null, revision: 0, attempts: 0, usage: ZERO_USAGE, policyVersion: 1, createdAt: '2026-01-15T12:00:00.000Z',
};

function setup() {
  const db = openDb(':memory:');
  migrate(db, 'core', MIGRATIONS);
  const store = createStore(db, () => Date.UTC(2026, 0, 15, 12));
  store.saveRepo(repo);
  const batches: ChangeBatch[] = [];
  store.feed.subscribe((b) => batches.push(b));
  return { store, batches };
}

describe('task transitions', () => {
  it('writes the task and its audit record together on a legal transition', () => {
    const { store, batches } = setup();
    const before = store.insertTask(blank);
    const after = store.transition('t1', 'triaged', { reason: 'Triage complete', data: { checkIds: ['c1'] } });

    expect(after).toMatchObject({ state: 'triaged', stateReason: 'Triage complete', version: before.version + 1 });
    expect(store.task('t1')).toEqual(after);
    const [event] = store.events({ taskId: 't1', limit: 10 });
    expect(event).toMatchObject({ type: 'task.transition', taskId: 't1', repoId: 'r1', actor: { kind: 'system' }, data: { from: 'discovered', to: 'triaged', reason: 'Triage complete', checkIds: ['c1'] } });
    // one batch carries both the task and the event
    expect(batches.at(-1)!.changes.map((c) => c.entity).sort()).toEqual(['event', 'task']);
  });

  it('throws on an illegal transition and writes nothing: no task change, no event, no change batch', () => {
    const { store, batches } = setup();
    const before = store.insertTask(blank);
    const seen = batches.length;

    // completed is reachable only from ready_for_merge
    expect(() => store.transition('t1', 'completed')).toThrow(/Illegal transition discovered → completed/);
    expect(() => store.transition('t1', 'discovered')).toThrow(/Illegal transition/);
    expect(store.task('t1')).toEqual(before);
    expect(store.events({ taskId: 't1', limit: 10 })).toEqual([]);
    expect(batches).toHaveLength(seen);
  });

  it('agrees with the contract state machine for every pair of states', () => {
    const { store } = setup();
    let n = 0;
    for (const from of TASK_STATES) {
      for (const to of TASK_STATES) {
        const id = `p${++n}`;
        store.seed.task({ ...blank, id, number: 100 + n, state: from, version: 1, updatedAt: '' });
        if (canTransition(from, to)) expect(store.transition(id, to).state).toBe(to);
        else expect(() => store.transition(id, to)).toThrow();
      }
    }
  });

  it('remembers where a task was paused from, and releases its locks only when it leaves the pipeline', () => {
    const { store } = setup();
    store.insertTask({ ...blank, state: 'queued' });
    store.lock({ id: 't1', repoId: 'r1' }, ['src/a/']);

    expect(store.transition('t1', 'paused').pausedFrom).toBe('queued');
    expect(store.locks()).toEqual([{ taskId: 't1', repoId: 'r1', paths: ['src/a/'] }]);
    expect(store.transition('t1', 'queued').pausedFrom).toBeNull();
    store.transition('t1', 'cancelled');
    expect(store.locks()).toEqual([]);
  });

  it('rolls a transition back, changes included, when the surrounding transaction fails', () => {
    const { store, batches } = setup();
    const before = store.insertTask(blank);
    const seen = batches.length;
    expect(() =>
      store.write(() => {
        store.transition('t1', 'triaged');
        throw new Error('later step failed');
      }),
    ).toThrow('later step failed');
    expect(store.task('t1')).toEqual(before);
    expect(batches).toHaveLength(seen);
  });
});
