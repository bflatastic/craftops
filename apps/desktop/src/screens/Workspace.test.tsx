// @vitest-environment jsdom
import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createHarness, makeDetail, makeRepo, makeRun, makeSnapshot, makeTask, type Harness } from '../test/harness';
import { Workspace } from './Workspace';

let h: Harness;
afterEach(() => {
  cleanup();
  h.dispose();
  localStorage.clear();
});

const space = () => within(screen.getByRole('region', { name: 'Repository and agent flow' }));
const flow = () => within(screen.getByRole('region', { name: 'Task dependencies and agent handoffs' }));
const inspector = () => within(screen.getByRole('complementary', { name: 'Workspace inspector' }));

it('opens the live agent, shares a single history read, and restores the workspace after focus', async () => {
  const snapshot = makeSnapshot();
  const load = vi.fn(() => ({ ...makeDetail(snapshot.tasks[1]!), runs: [makeRun(), makeRun({ id: 'plan', status: 'succeeded', role: 'triage' })] }));
  h = createHarness(snapshot);
  h.routes.set('GET /tasks/t2', load);
  await h.connect();
  h.render(<Workspace />, '#/workspace?filter=running');
  expect(load).not.toHaveBeenCalled();
  fireEvent.click(space().getByRole('button', { name: /Implement .*Running/ }));
  expect((await inspector().findByRole('tab', { name: 'Output' })).getAttribute('aria-selected')).toBe('true');
  fireEvent.click(inspector().getByRole('button', { name: 'Focus task' }));
  expect(flow().getByRole('button', { name: /Triage .*Succeeded/ })).toBeTruthy();
  fireEvent.click(flow().getByRole('button', { name: /Triage .*Succeeded/ }));
  expect(location.hash).toContain('run=plan');
  expect(load).toHaveBeenCalledOnce();
  fireEvent.keyDown(document.body, { key: 'Escape' });
  expect(screen.queryByRole('complementary')).toBeNull();
  expect(flow().getByRole('button', { name: /Add export dialog/ })).toBeTruthy();
  fireEvent.keyDown(document.body, { key: 'Escape' });
  expect(location.hash).toBe('#/workspace?filter=running');
});

it('traces blockers outside the current repository and follows the route back', async () => {
  const task = makeTask({ state: 'waiting_scope_lock' });
  const lock = makeTask({ id: 't2', title: 'Lock holder', number: 202, repoId: 'r2' });
  const waiting = makeTask({ id: 't3', title: 'Downstream', dependsOn: [task.id] });
  h = createHarness(makeSnapshot({ repos: [makeRepo(), makeRepo({ id: 'r2', name: 'tools' })], tasks: [task, lock, waiting], runs: [] }));
  h.routes.set('GET /tasks/t1', () => ({ ...makeDetail(task), blockedByTaskIds: ['t2'] }));
  await h.connect();
  h.render(<Workspace />, '#/workspace?repo=r1&filter=waiting');
  fireEvent.click(space().getByRole('button', { name: 'Focus #101' }));
  expect(flow().getByRole('button', { name: /Downstream/ })).toBeTruthy();
  fireEvent.click(await flow().findByRole('button', { name: /Blocked by.*Lock holder/ }));
  expect(inspector().getByRole('heading', { name: /Lock holder/ })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Previous task' }));
  expect(flow().getByRole('button', { name: /Fix canvas zoom/ })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'All branches' }));
  expect(location.hash).toBe('#/workspace?repo=r1&filter=waiting');
});

it('shows the last known agent when paused and opens the exact PR in its queue', async () => {
  const snapshot = makeSnapshot();
  snapshot.server.paused = true;
  const run = makeRun({ taskId: 't4', role: 'review', stage: 'reviewing', status: 'succeeded', endedAt: '2026-12-05T10:02:00.000Z' });
  snapshot.runs = [run, { ...run, id: 'previous', fencingToken: 0, status: 'failed' }];
  h = createHarness(snapshot);
  h.routes.set('GET /tasks/t4', () => ({ ...makeDetail(snapshot.tasks[3]!), runs: snapshot.runs }));
  await h.connect();
  h.render(<Workspace />, '#/workspace?filter=ready');
  expect(space().getByRole('button', { name: /Orchestrator\s*Paused\s*0 of 2 agents/ })).toBeTruthy();
  expect(space().queryByRole('button', { name: /Review .*Failed/ })).toBeNull();
  fireEvent.click(space().getByRole('button', { name: /Review .*Succeeded/ }));
  expect((await inspector().findByRole('link', { name: 'Inspect PR' })).getAttribute('href')).toBe('#/pull-requests?segment=ready&inspect=t4');
  expect(location.hash).toContain('run=run1');
});

it('keeps a bounded diagram, finds closed work, and supports layout controls without starting jobs', async () => {
  const tasks = Array.from({ length: 40 }, (_, i) => makeTask({ id: 'item' + i, number: i, title: 'Work ' + i, state: i === 29 ? 'completed' : 'queued' }));
  h = createHarness(makeSnapshot({ tasks, runs: [] }));
  await h.connect();
  h.render(<Workspace />, '#/workspace');
  expect(space().getAllByRole('button', { name: /Focus #/ })).toHaveLength(4);
  fireEvent.click(screen.getByRole('button', { name: 'Next tasks' }));
  expect(location.hash).toContain('page=2');
  fireEvent.click(space().getByRole('button', { name: 'Collapse acme/app' }));
  expect(space().queryByRole('button', { name: /Focus #/ })).toBeNull();
  fireEvent.click(space().getByRole('button', { name: 'Expand acme/app' }));
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Work 29' } });
  expect(space().getByRole('button', { name: 'Focus #29' })).toBeTruthy();
  const zoom = screen.getByRole('button', { name: 'Actual size' });
  const initial = zoom.textContent;
  fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
  expect(zoom.textContent).not.toBe(initial);
  fireEvent.click(screen.getByRole('button', { name: 'Reset layout' }));
  expect(zoom.textContent).toBe(initial);
  const scheduler = space().getByRole('button', { name: /Orchestrator/ });
  fireEvent.keyDown(scheduler, { key: 'ArrowDown' });
  expect(document.activeElement?.textContent).toContain('acme/app');
  fireEvent.click(screen.getByRole('button', { name: 'New task' }));
  expect(screen.getByRole('complementary', { name: 'New workspace task' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(space().getByRole('button', { name: 'Focus #29' })).toBeTruthy();
});
