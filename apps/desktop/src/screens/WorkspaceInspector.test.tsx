// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHarness, makeDetail, makeRun, makeSnapshot, makeTask, NOW, type Harness } from '../test/harness';
import { WorkspaceInspector } from './WorkspaceInspector';

const task = makeTask({ id: 't2', number: 102, state: 'implementing', title: 'Add export dialog', branch: 'agent/export', headSha: '12345678', prNumber: 108, dependsOn: ['t1', 't3'] });
const running = makeRun();
const previous = makeRun({ id: 'earlier', role: 'plan', status: 'succeeded', endedAt: NOW });
const detail = { ...makeDetail(task), blockedByTaskIds: ['t1'], runs: [previous, running], runLogs: [previous.id], logTail: ['Working on export'] };
const props = () => ({ taskId: task.id, query: { data: { ...detail }, error: null, loading: false, reload: vi.fn() }, onClose: vi.fn(), onSelect: vi.fn(), onFocusTask: vi.fn() });
const tab = (name: string) => fireEvent.click(screen.getByRole('tab', { name }));
const composer = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message to the agent' });
let h: Harness;
beforeEach(async () => {
  const tasks = [task, makeTask(), makeTask({ id: 't3', number: 103, title: 'Choose export folder' }), makeTask({ id: 't4', number: 104, title: 'Bulk export', dependsOn: [task.id] })];
  h = createHarness(makeSnapshot({ tasks, runs: [running] }));
  await h.connect();
});
afterEach(() => {
  cleanup();
  h.dispose();
});

it('distinguishes scope blockers, prerequisites and downstream tasks, with an exit back to the diagram', () => {
  const inspector = props();
  h.render(<WorkspaceInspector {...inspector} />, '#/workspace?task=t2&repo=r1');
  expect(screen.getByRole('link', { name: 'PR #108' }).getAttribute('href')).toBe('https://github.com/acme/app/pull/108');
  expect(screen.getByRole('link', { name: 'Open task' }).getAttribute('href')).toBe('#/tasks/t2?workspace=task%3Dt2%26repo%3Dr1');
  expect(screen.getByText('agent/export')).toBeTruthy();
  for (const [name, id] of [['Blocked by', 't1'], ['Depends on', 't3'], ['Required by', 't4']] as const) {
    fireEvent.click(within(screen.getByRole('region', { name })).getByRole('button'));
    expect(inspector.onSelect).toHaveBeenLastCalledWith(id);
  }
  fireEvent.click(screen.getByRole('button', { name: 'Focus task' }));
  expect(inspector.onFocusTask).toHaveBeenCalledWith(task.id);
  fireEvent.click(screen.getByRole('button', { name: 'Close inspector' }));
  expect(inspector.onClose).toHaveBeenCalledOnce();
});

it('pins a saved run, follows live output again and shows current test evidence and files', async () => {
  h.routes.set('GET /tasks/t2/runs/earlier/log', () => ({ lines: ['Planned the new export action.'] }));
  const inspector = props();
  inspector.query.data.checks = [{ id: 'c', taskId: task.id, sha: task.headSha!, name: 'Export test', source: 'ci', required: true, status: 'failed', command: 'pnpm test', durationMs: 80, outputTail: 'Export failed', url: null, finishedAt: NOW }];
  inspector.query.data.changedFiles = [{ status: 'added', path: 'src/export.ts', additions: 12, deletions: 0 }];
  function Pane() {
    const [run, setRun] = useState<string | null>(null);
    return <WorkspaceInspector {...inspector} runId={run} onSelect={(_, id) => setRun(id ?? null)} />;
  }
  h.render(<Pane />);
  fireEvent.click(screen.getByRole('button', { name: /Open Roadmap output .*Succeeded/ }));
  expect(await screen.findByText('Planned the new export action.')).toBeTruthy();
  expect(screen.queryByText('Working on export')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Latest log' }));
  expect(screen.getByText('Working on export')).toBeTruthy();
  act(() => h.log(task.id, running.id, ['Exporting file'], true));
  expect(await screen.findByText('Exporting file')).toBeTruthy();
  tab('Checks');
  fireEvent.click(screen.getByRole('button', { name: /Export test/ }));
  expect(screen.getByText('Export failed')).toBeTruthy();
  tab('Files');
  expect(screen.getByText('src/export.ts')).toBeTruthy();
  act(() => h.push([{ entity: 'task', data: { ...task, version: 2, headSha: '23456789' } }]));
  expect(screen.queryByText('src/export.ts')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(inspector.query.reload).toHaveBeenCalledOnce();
});

it('retains drafts across tab and node changes without leaking them to another task or duplicating a pending send', async () => {
  let resolve!: () => void;
  const pending = new Promise<void>((done) => { resolve = done; });
  const send = vi.fn(async () => {
    await pending;
    return { taskId: task.id, ok: true, error: null };
  });
  h.routes.set('POST /tasks/t2/messages', send);
  const inspector = props();
  const view = h.render(<WorkspaceInspector {...inspector} />);
  tab('Chat');
  fireEvent.change(composer(), { target: { value: 'Check the SVG export' } });
  fireEvent.paste(composer(), { clipboardData: { files: [new File(['steps'], 'case.txt')] } });
  tab('Context');
  view.unmount();
  const other = h.render(<WorkspaceInspector {...props()} taskId="t1" query={{ ...inspector.query, data: makeDetail(makeTask()) }} />);
  tab('Chat');
  expect(composer().value).toBe('');
  expect(screen.queryByText('case.txt')).toBeNull();
  other.unmount();
  h.render(<WorkspaceInspector {...inspector} />);
  tab('Chat');
  expect(composer().value).toBe('Check the SVG export');
  expect(screen.getByText('case.txt')).toBeTruthy();
  fireEvent.keyDown(composer(), { key: 'Enter' });
  tab('Context');
  tab('Chat');
  fireEvent.keyDown(composer(), { key: 'Enter' });
  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  resolve();
  await waitFor(() => expect(composer().value).toBe(''));
  expect(screen.queryByText('case.txt')).toBeNull();
  expect(send).toHaveBeenCalledOnce();
});

it('keeps snapshot context available offline while gating task and message actions', () => {
  h.render(<WorkspaceInspector {...props()} />);
  act(() => h.goOffline());
  expect(screen.getByText('agent/export')).toBeTruthy();
  expect(screen.getByRole('button', { name: /Pause.*Offline/ }).getAttribute('aria-disabled')).toBe('true');
  tab('Chat');
  fireEvent.change(composer(), { target: { value: 'Test the export' } });
  expect(screen.getByRole('button', { name: /Queue.*Offline/ }).getAttribute('aria-disabled')).toBe('true');
});

it('requires confirmation before cancelling a task from the diagram', async () => {
  const action = vi.fn((_body: unknown) => ({ taskId: task.id, ok: true, error: null }));
  h.routes.set('POST /tasks/t2/actions', action);
  h.render(<WorkspaceInspector {...props()} />);
  fireEvent.keyDown(screen.getByRole('button', { name: 'More task actions' }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Cancel' }));
  const dialog = await screen.findByRole('alertdialog', { name: 'Cancel task #102?' });
  expect(action).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel task' }));
  await waitFor(() => expect(action).toHaveBeenCalledOnce());
  expect(action.mock.calls[0]?.[0]).toEqual({ action: 'cancel' });
});
