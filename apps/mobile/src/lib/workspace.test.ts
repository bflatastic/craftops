import { describe, expect, it } from 'vitest';

import { event, run, task } from './test-data';
import { taskFlow, workspaceRows } from './workspace';

describe('Workspace branches', () => {
  const many = Array.from({ length: 6 }, (_, i) => task({ id: String(i), repoId: 'r1' }));
  const another = task({ id: 'another', repoId: 'r2' });
  const working = new Set(['4', '5']);

  it('groups by repository with running tasks first and keeps the next repository in reach', () => {
    const rows = workspaceRows([another, ...many], working, new Set());
    expect(rows.map((row) => row.key)).toEqual(['repo:r1', 'task:4', 'task:5', 'task:0', 'task:1', 'more:r1', 'repo:r2', 'task:another']);
    expect(rows[0]).toMatchObject({ count: 6, working: 2 });
    expect(rows[4]).toMatchObject({ last: false });
    expect(rows[5]).toMatchObject({ remaining: 2 });
    expect(rows.at(-1)).toMatchObject({ last: true });
  });

  it('retains totals while folded and exposes every task when only one repository is shown', () => {
    expect(workspaceRows(many, working, new Set(['r1']))).toEqual([
      { key: 'repo:r1', id: 'r1', type: 'repo', count: 6, working: 2, folded: true },
    ]);
    expect(workspaceRows(many, working, new Set()).map((row) => row.key)).toEqual(['repo:r1', 'task:4', 'task:5', 'task:0', 'task:1', 'task:2', 'task:3']);
    expect(workspaceRows([], working, new Set())).toEqual([]);
  });
});

describe('Focused task flow', () => {
  const focus = task({ dependsOn: ['a', 'a', 'b', 't1', ''] });
  const child = task({ id: 'child', dependsOn: [focus.id] });
  const detail = {
    task: focus,
    runs: [run({ id: 'first', status: 'succeeded' }), run({ id: 'expired' }), run({ id: 'second', fencingToken: 2, status: 'failed' })],
    blockedByTaskIds: ['b', 't1', 'b', 'c'],
    timeline: [],
    runLogs: ['second'],
  };

  it('distinguishes actual blockers from declared dependencies and downstream work, excluding duplicate and self links', () => {
    const flow = taskFlow(focus, [focus, child], detail);
    expect(flow.upstream).toEqual([
      { id: 'b', relation: 'Blocked by' }, { id: 'c', relation: 'Blocked by' }, { id: 'a', relation: 'Depends on' },
    ]);
    expect(flow.downstream).toEqual([{ id: 'child', relation: 'Depends on this task' }]);
  });

  it('uses the snapshot for active work and current task history for finished steps, latest first', () => {
    const flow = taskFlow(focus, [], detail, run({ id: 'live', fencingToken: 3 }));
    expect(flow.runs.map((r) => r.id)).toEqual(['live', 'second', 'first']);
    expect(flow.logs).toEqual(new Set(['second']));
    expect(detail.runs.map((r) => r.id)).toEqual(['first', 'expired', 'second']);
  });

  it('does not display another task’s runs or duplicate a run during a handoff', () => {
    const mixed = { ...detail, runs: [...detail.runs, run({ id: 'foreign', status: 'failed', taskId: 'other' })] };
    const result = taskFlow(focus, [], mixed, run({ id: 'second' }));
    expect(result.runs.map((r) => [r.id, r.status])).toEqual([['second', 'running'], ['first', 'succeeded']]);
    expect(taskFlow(focus, [], mixed, run({ id: 'foreign', taskId: 'other' })).runs.map((r) => r.id)).toEqual(['second', 'first']);
  });

  it('keeps real dependencies and the live run while hiding obsolete history and scope locks', () => {
    for (const fetched of [null, { ...detail, task: task({ version: 2 }) }, { ...detail, task: task({ id: 'other' }) }, { ...detail, task: task({ headSha: 'changed' }) }]) {
      const flow = taskFlow(focus, [child], fetched, run());
      expect(flow.historyLoaded).toBe(false);
      expect(flow.upstream.map((item) => item.relation)).toEqual(['Depends on', 'Depends on']);
      expect(flow.downstream).toHaveLength(1);
      expect(flow.runs).toEqual([run()]);
      expect(flow.logs.size).toBe(0);
    }
  });

  it('links comparison proposals even outside the filtered snapshot and avoids labeling them as blockers', () => {
    const roadmap = task({ kind: 'roadmap' });
    const timeline = [event(1, { type: 'roadmap.compared', data: { featureIds: ['child', 'outside', 'child', 't1'] } })];
    const flow = taskFlow(roadmap, [child], { ...detail, task: roadmap, timeline });
    expect(flow.upstream).toEqual([]);
    expect(flow.downstream).toEqual([{ id: 'child', relation: 'Proposed feature' }, { id: 'outside', relation: 'Proposed feature' }]);
  });
});
