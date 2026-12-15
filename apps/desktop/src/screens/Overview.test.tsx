// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { createHarness, makeRepo, makeRun, makeSnapshot, type Harness } from '../test/harness';
import { Overview } from './Overview';

let h: Harness;
afterEach(() => {
  h.dispose();
  cleanup();
});

it('links to all workflows and active tasks, and keeps long agent activity accessible by keyboard', async () => {
  const activity = 'Bash: pnpm test ' + 'src/very-long-directory/'.repeat(7) + 'unit.test.ts';
  const snapshot = makeSnapshot({ runs: [makeRun({ lastActivity: activity })] });
  snapshot.server.slots.aiLimit = 16;
  h = createHarness(snapshot);
  await h.connect();
  h.render(<Overview />);
  expect(screen.getByRole('link', { name: 'Workflow tree' }).getAttribute('href')).toBe('#/tasks?view=tree');
  expect(screen.getByRole('link', { name: 'View in tree' }).getAttribute('href')).toBe('#/tasks?view=tree&status=running');
  const slots = within(screen.getByRole('list', { name: 'Agent slots' }));
  expect(slots.getByText('15 idle slots')).toBeTruthy();
  const link = slots.getByRole('link', { name: '#102 Add export dialog' });
  expect(link.getAttribute('href')).toBe('#/tasks/t2');
  act(() => link.focus());
  expect((await screen.findByRole('tooltip')).textContent).toContain(activity);
});

it('marks the last snapshot as stale when the connection drops', async () => {
  h = createHarness();
  await h.connect();
  h.render(<Overview />);
  expect(screen.getByText('Running')).toBeTruthy();
  act(() => h.goOffline());
  expect(screen.getByText('Last snapshot')).toBeTruthy();
  expect(screen.queryByText('Running')).toBeNull();
  expect(screen.getByRole('heading', { name: 'Agents at last sync' })).toBeTruthy();
});

it('links each repository to its live workflows and its own review queue, prioritizing sync failures', async () => {
  h = createHarness(makeSnapshot({ repos: [makeRepo(), makeRepo({ id: 'r2', name: 'docs', health: 'unreachable', healthDetail: 'Sync failed' })] }));
  await h.connect();
  h.render(<Overview />);
  const repos = within(screen.getByRole('list', { name: 'Repository activity' }));
  expect(repos.getAllByRole('listitem')[0]?.textContent).toContain('Sync failed');
  expect(repos.getByRole('link', { name: 'acme/app, 1 running' }).getAttribute('href')).toBe('#/tasks?view=tree&status=running&repo=r1');
  expect(repos.getByRole('link', { name: 'acme/app, 1 ready for merge review' }).getAttribute('href')).toBe('#/pull-requests?segment=ready&repo=r1');
  expect(repos.getByRole('link', { name: 'acme/app, 1 blocked or failed' })).toBeTruthy();
});

it('keeps the full team reachable when the slot limit is lowered mid-run', async () => {
  const runs = Array.from({ length: 16 }, (_, i) => makeRun({ id: `run-${i}`, taskId: `task-${i}` }));
  h = createHarness(makeSnapshot({ runs }));
  await h.connect();
  h.render(<Overview />);
  const slots = within(screen.getByRole('list', { name: 'Agent slots' }));
  expect(slots.getAllByRole('link')).toHaveLength(5);
  fireEvent.click(slots.getByRole('button', { name: 'Show all 16 agents' }));
  expect(slots.getAllByRole('link')).toHaveLength(16);
  fireEvent.click(slots.getByRole('button', { name: 'Show fewer agents' }));
  expect(slots.getAllByRole('link')).toHaveLength(5);
});
