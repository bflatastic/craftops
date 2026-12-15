// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { createHarness, makeDetail, makeRun, makeSnapshot, makeTask, NOW, type Harness } from '../test/harness';
import { Tasks } from './Tasks';

let h: Harness;
afterEach(() => {
  h.dispose();
  cleanup();
});

const log = () => within(screen.getByRole('list', { name: 'Task log' }));
const task = makeTask({ id: 't2', state: 'implementing' });
const first = makeRun();
const finished = makeRun({ status: 'succeeded', endedAt: NOW });
const next = makeRun({ id: 'run2', provider: 'codex', role: 'review', stage: 'reviewing', fencingToken: 2 });

async function openTask() {
  h = createHarness(makeSnapshot({ tasks: [task], runs: [first] }));
  h.routes.set('GET /tasks/t2', () => ({ ...makeDetail(task), runs: [first], logTail: ['Implementing zoom'] }));
  await h.connect();
  h.render(<Tasks taskId={task.id} />, '#/tasks/t2?view=tree');
  await screen.findByText(/1 run ·/);
}

function handoff() {
  act(() => h.push([{ entity: 'run', data: finished }, { entity: 'run', data: next }]));
}

it('keeps the latest log isolated across a handoff, delayed responses and reconnects', async () => {
  await openTask();
  fireEvent.click(screen.getByRole('tab', { name: 'Logs' }));
  expect(log().getByText('Implementing zoom')).toBeTruthy();
  let respond!: () => void;
  const pending = new Promise<void>((resolve) => { respond = resolve; });
  h.routes.set('GET /tasks/t2', async () => {
    await pending;
    return { ...makeDetail(task), runs: [finished, next], logTail: ['Reviewing changes'] };
  });
  handoff();
  expect(screen.queryByText('Implementing zoom')).toBeNull();
  respond();
  await screen.findByText('Reviewing changes');
  act(() => {
    h.log(task.id, first.id, ['Late output from implementer'], true);
    h.log(task.id, next.id, ['Reviewing changes', 'Checking browser support'], true);
    h.log(task.id, next.id, ['Checks passed']);
  });
  await waitFor(() => expect(log().getByText('Checks passed')).toBeTruthy());
  expect(log().getAllByText('Reviewing changes')).toHaveLength(1);
  expect(log().getByText('Checking browser support')).toBeTruthy();
  expect(log().queryByText('Late output from implementer')).toBeNull();
});

it('keeps a selected run pinned while a new agent takes over the same task', async () => {
  await openTask();
  const tree = within(screen.getByRole('tree', { name: 'Workflow tree' }));
  fireEvent.click(tree.getByRole('treeitem', { name: /Implement .*Running/ }));
  expect(log().getByText('Implementing zoom')).toBeTruthy();
  h.routes.set('GET /tasks/t2', () => ({ ...makeDetail(task), runs: [finished, next], logTail: ['Reviewing changes'], runLogs: [finished.id] }));
  h.routes.set('GET /tasks/t2/runs/run1/log', () => ({ lines: ['Saved zoom output'] }));
  handoff();
  expect(await screen.findByText('Saved zoom output')).toBeTruthy();
  expect(screen.queryByText('Reviewing changes')).toBeNull();
  expect(tree.getAllByRole('treeitem', { name: /Fix canvas zoom/ })).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Latest log' }));
  expect(log().getByText('Reviewing changes')).toBeTruthy();
});
