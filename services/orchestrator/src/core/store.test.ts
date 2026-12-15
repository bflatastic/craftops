import { describe, expect, it } from 'vitest';
import { TASK_STATES, ZERO_USAGE, canTransition, mergedEarlyReason } from '@craftops/contracts';
import type { Repo, Task } from '@craftops/contracts';
import { parsePolicyYaml } from '@craftops/policy';
import { migrate, openDb } from '../db';
import { MIGRATIONS } from './migrations';
import { createStore } from './store';
import type { ChangeBatch } from './types';

const repo: Repo = { id: 'r1', owner: 'acme', name: 'app', defaultBranch: 'main', enabled: true, mode: 'draft_pr', autoStart: true, priority: 2, policyOverride: null, health: 'ok', healthDetail: null, lastSyncedAt: null };
const blank: Omit<Task, 'version' | 'updatedAt'> = {
  id: 't1', repoId: 'r1', kind: 'issue', number: 1, title: 'A task', brief: null, closesIssue: null, url: '', author: 'alice', contributorOwned: false, labels: ['agent'], state: 'discovered', stateReason: null, pausedFrom: null, startedAt: null,
  priority: 2, complexity: null, scope: ['src/a/'], dependsOn: [], plan: null, baseRef: null, baseSha: null, branch: null, headSha: null, validatedSha: null, reviewedSha: null, reviewVerdict: null,
  prNumber: null, prUrl: null, revision: 0, attempts: 0, usage: ZERO_USAGE, policyVersion: 1, createdAt: '2026-01-15T12:00:00.000Z', openedAt: null, finishedAt: null,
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

describe('merged pull requests', () => {
  it('keeps older and early merges when the latest 200 tasks are all ordinary closures', () => {
    const { store } = setup();
    const recorded = store.insertTask({ ...blank, id: 'implementation', state: 'completed', prNumber: 21, plan: 'Long plan', brief: 'Long brief', finishedAt: blank.createdAt });
    const early = store.insertTask({ ...blank, id: 'review', kind: 'pr_review', state: 'closed', number: 22, stateReason: mergedEarlyReason(22), finishedAt: '2026-01-16T00:00:00Z' });
    for (let i = 0; i < 201; i++) {
      store.insertTask({ ...blank, id: 'closed-' + i, kind: 'pr_review', number: i + 100, state: 'closed', stateReason: 'Pull request was closed on GitHub', finishedAt: '2026-01-17T00:00:00Z' });
    }
    expect(store.recentlyFinishedTasks(200).every((task) => task.id.startsWith('closed-'))).toBe(true);
    expect(store.mergedPullRequests()).toEqual([early, { ...recorded, plan: null, brief: null }]);
    expect(store.task(recorded.id)).toEqual(recorded);
  });

  it('counts the same number in separate repositories and selects one canonical task per PR', () => {
    const { store } = setup();
    store.saveRepo({ ...repo, id: 'r2', name: 'tools' });
    const completed = { ...blank, kind: 'pr_review', number: 42, state: 'completed', finishedAt: blank.createdAt } as const;
    store.insertTask({ ...completed, id: 'old-review', finishedAt: '2026-01-01T00:00:00Z' });
    const preferred = store.insertTask({ ...completed, id: 'implementation', kind: 'feature', number: 1, prNumber: 42 });
    store.insertTask({ ...completed, id: 'early', state: 'closed', stateReason: mergedEarlyReason(42), finishedAt: '2026-01-18T00:00:00Z' });
    const other = store.insertTask({ ...completed, id: 'other', repoId: 'r2', finishedAt: '2026-01-17T00:00:00Z' });
    store.insertTask({ ...blank, id: 'non-pr', state: 'completed' });
    store.insertTask({ ...completed, id: 'cancelled', number: 43, state: 'cancelled' });
    expect(store.mergedPullRequests()).toEqual([other, preferred]);
  });
});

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

describe('migrations', () => {
  /** Fills a database of an older schema through today's store, which also writes columns that came later: they are lent for the writes and taken back. */
  const LATER = [['repos', 'auto_start INTEGER NOT NULL DEFAULT 0'], ['repos', 'parity TEXT'], ['repos', 'parity_status TEXT'], ['tasks', 'started_at TEXT'], ['tasks', 'brief TEXT'], ['tasks', 'closes_issue INTEGER'], ['tasks', 'opened_at TEXT'], ['tasks', 'finished_at TEXT'], ['tasks', 'plan_request TEXT']] as const;
  function fillOld(db: ReturnType<typeof openDb>, fill: (store: ReturnType<typeof createStore>) => void): void {
    for (const [table, column] of LATER) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`);
    fill(createStore(db, () => Date.UTC(2026, 0, 15, 12)));
    for (const [table, column] of LATER) db.exec(`ALTER TABLE ${table} DROP COLUMN ${column.split(' ')[0]}`);
  }

  it('lets a reopened item have a second task on a database that already holds tasks and their evidence', () => {
    const db = openDb(':memory:');
    migrate(db, 'core', MIGRATIONS.slice(0, 1));
    fillOld(db, (v1) => {
    v1.saveRepo(repo);
    v1.insertTask({ ...blank, state: 'closed' });
    v1.insertRun({
      id: 'run1', taskId: 't1', repoId: 'r1', role: 'triage', stage: 'discovered', provider: 'claude', model: 'm', status: 'succeeded', failureClass: null, failureDetail: null,
      sha: null, fencingToken: 1, sessionRef: null, lastActivity: null, usage: ZERO_USAGE, startedAt: '2026-01-15T12:00:00.000Z', heartbeatAt: '2026-01-15T12:00:00.000Z', endedAt: '2026-01-15T12:00:05.000Z',
    });
    v1.setChecks('t1', 'abc', 'local', [{ name: 'test', required: true, status: 'passed', command: 'npm test', durationMs: 1, outputTail: null, url: null, finishedAt: null }]);
    v1.lock({ id: 't1', repoId: 'r1' }, ['src/a/']);
    expect(() => v1.insertTask({ ...blank, id: 't1-r2' })).toThrow(/UNIQUE/);
    // a second item, which was worked on beyond triage
    v1.insertTask({ ...blank, id: 't2', number: 2, state: 'closed' });
    v1.insertRun({ ...v1.runsOf('t1')[0]!, id: 'run2', taskId: 't2', role: 'implement', stage: 'implementing' });
    });

    migrate(db, 'core', MIGRATIONS);
    const store = createStore(db, () => Date.UTC(2026, 0, 15, 12));
    // nothing was lost, and what points at the task still does
    expect(store.task('t1')).toMatchObject({ id: 't1', state: 'closed', labels: ['agent'], scope: ['src/a/'] });
    expect(store.runsOf('t1')).toHaveLength(1);
    // what was worked on counts as started, and what was only triaged waits to be picked; no repository starts work by itself
    expect([store.task('t1')?.startedAt, store.task('t2')?.startedAt]).toEqual([null, blank.createdAt]);
    expect(store.repo('r1')).toMatchObject({ autoStart: false, parity: null, parityStatus: null });
    // a task that had ended counts as finished when it was last written
    expect(store.task('t1')).toMatchObject({ openedAt: null, finishedAt: store.task('t1')!.updatedAt });
    expect(store.checksOf('t1')).toHaveLength(1);
    expect(store.locks()).toEqual([{ taskId: 't1', repoId: 'r1', paths: ['src/a/'] }]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    expect(() => db.prepare("INSERT INTO checks (id, task_id, sha, name, source, required, status) VALUES ('c9', 'missing', 'abc', 'x', 'ci', 1, 'passed')").run()).toThrow(/FOREIGN KEY/);

    store.insertTask({ ...blank, id: 't1-r2' });
    expect(store.tasksOfItem('r1', 'issue', 1)).toBe(2);
    // reconciliation works on the newest task of an item; the finished one stays as history
    expect(store.tasksIn('r1').map((t) => t.id)).toEqual(['t1-r2', 't2']);
    expect(store.tasks().map((t) => t.id)).toEqual(['t1', 't1-r2', 't2']);
    // running it again is a no-op
    migrate(db, 'core', MIGRATIONS);
    expect(store.taskCount()).toBe(3);
  });

  it('moves stored policies off the names the service used on GitHub, so they still validate', () => {
    const db = openDb(':memory:');
    migrate(db, 'core', MIGRATIONS.slice(0, 4));
    const old = 'eligibility:\n  trustedLabels:\n    - craftops\nbranches:\n  botPrefix: craftops/\npublishing:\n  prBodyTemplate: "Closes #{issue}\\n\\n_Opened as a draft by CraftOps. A human must review and merge._"\n';
    fillOld(db, (store) => store.saveRepo({ ...repo, policyOverride: 'branches:\n  botPrefix: "craftops/"\n' }));
    db.prepare("INSERT INTO policy_versions (repo_id, version, yaml, workflow_md, author, note, created_at) VALUES (NULL, 1, ?, ?, '{}', NULL, '2026-01-15T12:00:00.000Z')").run(old, 'label `craftops`, branch `craftops/issue-1`');
    expect(parsePolicyYaml(old).ok).toBe(false);

    migrate(db, 'core', MIGRATIONS);
    const stored = db.prepare('SELECT yaml, workflow_md FROM policy_versions').get() as { yaml: string; workflow_md: string };
    expect(stored).toEqual({
      yaml: 'eligibility:\n  trustedLabels:\n    - agent\nbranches:\n  botPrefix: agent/\npublishing:\n  prBodyTemplate: "Closes #{issue}"\n',
      workflow_md: 'label `agent`, branch `agent/issue-1`',
    });
    expect(parsePolicyYaml(stored.yaml).ok).toBe(true);
    expect(createStore(db, () => Date.UTC(2026, 0, 15, 12)).repo('r1')?.policyOverride).toBe('branches:\n  botPrefix: agent/\n');
  });

  it('keeps task notes apart per task and removes them', () => {
    const { store } = setup();
    store.note.set('covered_by', 't1', '12');
    store.note.set('item_closed', 't1', '1');
    expect(store.note.get('covered_by', 't1')).toBe('12');
    expect(store.note.get('covered_by', 't2')).toBeNull();
    store.note.set('covered_by', 't1', null);
    expect(store.note.get('covered_by', 't1')).toBeNull();
    expect(store.note.get('item_closed', 't1')).toBe('1');
  });
});
