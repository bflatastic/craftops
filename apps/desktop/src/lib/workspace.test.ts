import { describe, expect, it } from 'vitest';
import { makeDetail, makeRun, makeTask } from '../test/fixtures';
import { bounds, fitCamera, neighbor, reveal, wire, zoomAround } from './flowGeometry';
import { filterOf, handoffs, pageOf, taskBranches, workspaceTasks } from './workspace';

describe('workspace branches', () => {
  it('places live work first and interleaves busy repositories without duplicating tasks', () => {
    const tasks = Array.from({ length: 600 }, (_, index) => makeTask({
      id: 't' + index, repoId: index === 24 ? 'r2' : 'r1', number: index, branch: 'agent/fix-' + index,
      state: index === 88 ? 'completed' : index === 35 ? 'ready_for_merge' : 'queued',
    }));
    const active = new Set(['t0', 't1', 't24']);
    const names = new Map([['r1', 'acme/app'], ['r2', 'acme/export']]);
    const { rows, counts } = workspaceTasks(tasks, names, active, '', '', 'open');
    expect(rows.slice(0, 4).map((r) => r.id)).toEqual(['t0', 't24', 't1', 't35']);
    expect(new Set(rows.map((r) => r.id)).size).toBe(599);
    expect(counts).toMatchObject({ open: 599, all: 600, running: 3, ready: 1 });
    expect(workspaceTasks(tasks, names, active, '', 'export fix-24', 'running').rows).toEqual([tasks[24]]);
    expect(workspaceTasks(tasks, names, active, 'r1', '#88', 'all').rows).toEqual([tasks[88]]);
    expect(pageOf(rows, 99999, 4).items.length).toBe(3);
    expect(pageOf(rows, NaN, 5).start).toBe(0);
    expect(filterOf('__proto__')).toBe('open');
  });

  it('keeps finished dependencies separate from confirmed blockers, ignores stale detail and bounds cycles', () => {
    const waiting = makeTask({ state: 'waiting_dependency', dependsOn: ['done', 'lock', 't1', 'missing'] });
    const done = makeTask({ id: 'done', state: 'completed' });
    const other = makeTask({ id: 'lock', dependsOn: ['t1'] });
    const tasks = [waiting, done, other];
    const detail = { ...makeDetail(waiting), blockedByTaskIds: ['lock', 'lock'] };
    const result = taskBranches(waiting, tasks, detail);
    expect(result.before.map(({ id, relation }) => [id, relation])).toEqual([['lock', 'Blocked by'], ['done', 'Depends on'], ['missing', 'Depends on']]);
    expect(result.after).toEqual([{ id: 'lock', task: other, relation: 'Dependent' }]);
    expect(taskBranches({ ...waiting, version: 2 }, tasks, detail).before.every((b) => b.relation === 'Depends on')).toBe(true);
  });

  it('orders true run history and never revives an older live run', () => {
    const detail = makeDetail(makeTask({ id: 't2' }));
    detail.runs = [makeRun({ id: 'gone' }), makeRun({ id: 'test', status: 'succeeded', fencingToken: 3 }), makeRun({ id: 'code', status: 'failed', fencingToken: 2 })];
    expect(handoffs('t2', detail, 'active').map((r) => r.id)).toEqual(['code', 'test', 'active']);
    expect(handoffs('t1', detail, undefined)).toEqual([]);
  });
});

describe('workspace viewport', () => {
  const a = { id: 'a', x: -420, y: 0, width: 220, height: 100 };
  const b = { ...a, id: 'b', x: 300, y: 220 };
  const c = { ...a, id: 'c', x: -420, y: 300 };
  const nodes = [a, b, c];
  const size = { width: 680, height: 520 };

  it('centers negative coordinates and keeps zoom locked to the pointer', () => {
    const view = fitCamera(nodes, size);
    const diagram = bounds(nodes);
    expect(view.x + (diagram.left + diagram.width / 2) * view.zoom).toBeCloseTo(340);
    const anchor = { x: 100, y: 180 };
    const next = zoomAround(view, 1.5, anchor);
    expect((next.x - anchor.x) / next.zoom).toBeCloseTo((view.x - anchor.x) / view.zoom);
    expect((next.y - anchor.y) / next.zoom).toBeCloseTo((view.y - anchor.y) / view.zoom);
    expect(zoomAround(view, 99, anchor).zoom).toBe(2.25);
    expect(zoomAround(view, 0, anchor).zoom).toBe(0.25);
  });

  it('routes wires from edges and reveals an offscreen keyboard target', () => {
    expect(wire(a, c)).toBe('M-420,50 L-420,250');
    expect(wire(a, b, true)).toMatch(/^M-310,0 .* L190,220$/);
    expect(neighbor(nodes, a, 'ArrowDown')).toBe(c);
    expect(neighbor(nodes, c, 'ArrowRight')).toBe(b);
    expect(neighbor(nodes, b, 'ArrowRight')).toBeUndefined();
    const moved = reveal({ x: 0, y: 0, zoom: 1 }, a, size);
    expect(moved.x + a.x).toBe(340);
    expect(moved.y + a.y).toBe(260);
  });
});
