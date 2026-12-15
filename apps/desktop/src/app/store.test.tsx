// @vitest-environment jsdom
import { BUILD_WAIT } from '@craftops/contracts';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { createHarness, makeRun, makeSnapshot, makeTask, NOW, type Harness } from '../test/harness';
import { StatusBadge } from '../ui';
import { useServer, useTaskWait } from './store';

let h: Harness;
afterEach(() => {
  h.dispose();
  cleanup();
});

it('updates the badge only when a writer starts or enters or leaves the build queue', async () => {
  const task = makeTask({ state: 'implementing', stateReason: 'Waiting for a free writing agent within build capacity (9 of 9 in use)' });
  const run = makeRun({ taskId: task.id });
  h = createHarness(makeSnapshot({ tasks: [task], runs: [] }));
  await h.connect();
  let renders = 0;
  function Probe() {
    renders++;
    return <StatusBadge state={task.state} wait={useTaskWait(task)} />;
  }
  h.render(<Probe />);
  expect(screen.getByText('Waiting for agent')).toBeTruthy();
  act(() => h.push([{ entity: 'run', data: run }]));
  expect(screen.getByText('Implementing')).toBeTruthy();
  const before = renders;
  act(() => h.push([{ entity: 'run', data: { ...run, lastActivity: 'Reading tests' } }]));
  expect(renders).toBe(before);
  act(() => h.push([{ entity: 'run', data: { ...run, lastActivity: BUILD_WAIT } }]));
  expect(screen.getByText('Build queued')).toBeTruthy();
  act(() => h.push([{ entity: 'run', data: { ...run, lastActivity: 'Bash: cargo test' } }]));
  expect(screen.getByText('Implementing')).toBeTruthy();
});

it('shows running jobs through pause, handoff and cancellation without rerendering on heartbeats', async () => {
  const ai = makeRun();
  const validation = makeRun({ id: 'check', taskId: 't3', role: 'validate', stage: 'validating' });
  const snapshot = makeSnapshot({ runs: [ai, validation] });
  const server = { ...snapshot.server, paused: true, slots: { aiLimit: 16, validationLimit: 3, aiActive: 9, validationActive: 2 } };
  h = createHarness({ ...snapshot, server });
  await h.connect();
  const seen: ReturnType<typeof useServer>[] = [];
  function Probe() {
    seen.push(useServer());
    return null;
  }
  h.render(<Probe />);
  const latest = () => seen.at(-1);
  expect(latest()).toMatchObject({ paused: true, slots: { aiLimit: 16, validationLimit: 3, aiActive: 1, validationActive: 1 } });
  expect(h.client.realtime.getState().snapshot?.server.slots.aiActive).toBe(9);
  const initial = seen.length;
  act(() => h.push([
    { entity: 'run', data: { ...ai, lastActivity: 'Building', heartbeatAt: '2026-12-14T01:00:00Z' } },
    { entity: 'server', data: server },
  ]));
  act(() => h.push([{ entity: 'run', data: { ...validation, lastActivity: 'Testing' } }]));
  expect(seen).toHaveLength(initial);
  act(() => h.push([
    { entity: 'run', data: { ...ai, status: 'cancelled', endedAt: NOW } },
    { entity: 'run', data: { ...validation, status: 'succeeded', endedAt: NOW } },
  ]));
  expect(latest()?.slots).toMatchObject({ aiActive: 0, validationActive: 0 });
  act(() => h.push([{ entity: 'server', data: { ...server, paused: false, slots: { ...server.slots, aiLimit: 4 } } }]));
  expect(latest()).toMatchObject({ paused: false, slots: { aiLimit: 4, aiActive: 0, validationActive: 0 } });
  act(() => h.push([{ entity: 'run', data: makeRun({ id: 'review', role: 'review', stage: 'reviewing' }) }]));
  expect(latest()?.slots).toMatchObject({ aiActive: 1, validationActive: 0 });
});
