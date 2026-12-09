// @vitest-environment jsdom
import type { ChatMessage } from '@craftops/contracts';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, makeDetail, makeRun, makeTask, NOW, type Harness } from '../test/harness';
import { TaskChat } from './TaskChat';

const message = (over: Partial<ChatMessage>): ChatMessage => ({ id: 'm1', taskId: 't1', role: 'user', agent: null, author: 'Test device', text: 'Use the new zoom API', attachments: [], choices: [], status: 'delivered', runId: null, createdAt: NOW, ...over });
const field = () => screen.getByRole('textbox', { name: 'Message to the agent' });

let h: Harness;
let sent: unknown[];
beforeEach(async () => {
  h = createHarness();
  sent = [];
  h.routes.set('POST /tasks/t1/messages', (body) => (sent.push(body), { taskId: 't1', ok: true, error: null }));
  h.routes.set('POST /tasks/t2/messages', (body) => (sent.push(body), { taskId: 't2', ok: true, error: null }));
  await h.connect();
});
afterEach(() => {
  h.dispose();
  cleanup();
});

describe('task chat', () => {
  it('sends on Enter, keeps Shift+Enter for a new line, and clears the field once the server took the message', async () => {
    h.render(<TaskChat task={makeTask()} detail={makeDetail(makeTask())} />);
    fireEvent.change(field(), { target: { value: 'Also cover pinch zoom' } });
    fireEvent.keyDown(field(), { key: 'Enter', shiftKey: true });
    expect(sent).toEqual([]);
    fireEvent.keyDown(field(), { key: 'Enter' });
    await waitFor(() => expect(sent).toEqual([{ text: 'Also cover pinch zoom', now: false, attachments: [] }]));
    await waitFor(() => expect((field() as HTMLTextAreaElement).value).toBe(''));
  });

  it('sends a pasted file as base64 with the message', async () => {
    h.render(<TaskChat task={makeTask()} detail={makeDetail(makeTask())} />);
    fireEvent.paste(field(), { clipboardData: { files: [new File(['hello'], 'notes.txt', { type: 'text/plain' })] } });
    expect(screen.getByText('notes.txt')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sent).toEqual([{ text: '', now: false, attachments: [{ name: 'notes.txt', mime: 'text/plain', data: btoa('hello') }] }]));
  });

  it('while a run works: queues by default, offers Send now, and lists what still waits', async () => {
    // t2 has the running run `run1` in the snapshot
    const task = makeTask({ id: 't2', state: 'implementing' });
    const detail = { ...makeDetail(task), messages: [message({ id: 'read', taskId: 't2', text: 'Taken by the run', status: 'queued', runId: 'run1' }), message({ id: 'wait', taskId: 't2', text: 'Waiting its turn', status: 'queued' })] };
    let removed = '';
    h.routes.set('DELETE /tasks/t2/messages/wait', () => ((removed = 'wait'), { taskId: 't2', ok: true, error: null }));
    h.render(<TaskChat task={task} detail={detail} />);

    expect(within(screen.getByRole('list', { name: 'Chat' })).getByText('Taken by the run')).toBeTruthy();
    const queue = screen.getByRole('region', { name: 'Queued messages' });
    expect(within(queue).getByText('Waiting its turn')).toBeTruthy();
    expect(within(queue).queryByText('Taken by the run')).toBeNull();
    fireEvent.click(within(queue).getByRole('button', { name: 'Remove from the queue' }));
    await waitFor(() => expect(removed).toBe('wait'));

    fireEvent.change(field(), { target: { value: 'Stop, wrong file' } });
    expect(screen.getByRole('button', { name: 'Queue' })).toBeTruthy();
    fireEvent.keyDown(field(), { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(sent).toEqual([{ text: 'Stop, wrong file', now: true, attachments: [] }]));
  });

  it('shows why a closed chat takes no messages instead of the field', () => {
    const task = makeTask({ state: 'completed' });
    h.render(<TaskChat task={task} detail={{ ...makeDetail(task), chatClosed: 'This task is completed and takes no more messages.' }} />);
    expect(screen.getByText('This task is completed and takes no more messages.')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
  });
  it('keeps the work of finished runs in the thread: closed at first, read from the server when opened', async () => {
    const task = makeTask();
    const ended = { taskId: 't1', status: 'succeeded' as const, startedAt: NOW, endedAt: NOW };
    const detail = {
      ...makeDetail(task),
      runs: [makeRun({ ...ended, id: 'done' }), makeRun({ ...ended, id: 'silent', status: 'timeout', role: 'review', provider: 'codex' })],
      runLogs: ['done', 'silent'],
      messages: [message({ id: 'report', role: 'agent', agent: 'implement', author: 'claude', text: 'The zoom snaps to 100 % now.', runId: 'done' })],
    };
    let asked = 0;
    h.routes.set('GET /tasks/t1/runs/done/log', () => (asked++, { lines: ['Looking at the zoom handler.', '[Read] src/zoom.ts'] }));
    h.render(<TaskChat task={task} detail={detail} />);

    const [report, silent] = within(screen.getByRole('list', { name: 'Chat' })).getAllByRole('listitem');
    // a run that ended without a word stands in the thread too
    expect(silent!.textContent).toContain('Review · codex · timed out');
    expect(within(report!).getByText('The zoom snaps to 100 % now.')).toBeTruthy();
    expect(asked).toBe(0);
    fireEvent.click(within(report!).getByRole('button', { name: /Show what it did/ }));
    await waitFor(() => expect(within(report!).getAllByRole('listitem').map((step) => step.textContent)).toEqual(['Looking at the zoom handler.', 'Readsrc/zoom.ts']));
    fireEvent.click(within(report!).getByRole('button', { name: /Hide what it did/ }));
    expect(within(report!).queryByRole('list')).toBeNull();
  });

  it('puts the courses of a question under it, and sends the one picked as the answer', async () => {
    const task = makeTask({ state: 'blocked' });
    const choices = [{ label: 'Embed the font (Recommended)', description: 'Shows in every build.' }, { label: 'Use craft-fonts', description: 'Needs a change there first.' }];
    const question = message({ id: 'q', role: 'agent', agent: 'implement', author: 'claude', text: ['Where should **Figtree** live? See `assets/fonts/`.', '', '- in this repository', '- in craft-fonts'].join('\n'), choices });
    const view = h.render(<TaskChat task={task} detail={{ ...makeDetail(task), messages: [question] }} />);

    // the question reads as formatted text, not as its markup
    const thread = screen.getByRole('list', { name: 'Chat' });
    expect(within(thread).getByText('Figtree').tagName).toBe('STRONG');
    expect(within(thread).getByText('assets/fonts/').tagName).toBe('CODE');
    expect(thread.textContent).not.toContain('**');

    const picker = screen.getByRole('region', { name: 'Choose how to go on' });
    const send = within(picker).getByRole('button', { name: 'Send answer' });
    // nothing is sent before a course is picked
    expect(send.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(send);
    fireEvent.click(within(picker).getByRole('button', { name: /Use craft-fonts/ }));
    fireEvent.click(within(picker).getByRole('button', { name: /Embed the font/ }));
    expect(within(picker).getByRole('button', { name: /Embed the font/ }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(send);
    await waitFor(() => expect(sent).toEqual([{ text: 'Embed the font' }]));

    // answered: the picker is gone, as it is on a task that no longer waits
    view.unmount();
    const answered = h.render(<TaskChat task={task} detail={{ ...makeDetail(task), messages: [question, message({ id: 'a', text: 'Embed the font', status: 'queued' })] }} />);
    expect(screen.queryByRole('region', { name: 'Choose how to go on' })).toBeNull();
    answered.unmount();
    h.render(<TaskChat task={makeTask({ state: 'implementing' })} detail={{ ...makeDetail(task), messages: [question] }} />);
    expect(screen.queryByRole('region', { name: 'Choose how to go on' })).toBeNull();
  });

  it('shows what the working agent says and does as it happens, and only for the run that is working', async () => {
    const task = makeTask({ id: 't2', state: 'implementing' });
    h.render(<TaskChat task={task} detail={makeDetail(task)} />);
    const work = screen.getByRole('region', { name: 'Implement agent at work' });
    expect(within(work).queryByRole('list')).toBeNull();

    // on subscribing the server sends what the run logged so far, then what is new
    h.log('t2', 'run1', ['I will start with the zoom handler.', '[Read] src/zoom.ts'], true);
    await waitFor(() => expect(within(work).getAllByRole('listitem')).toHaveLength(2));
    h.log('t2', 'run1', ['[Bash] pnpm test', 'Two tests fail.', 'Fixing the rounding.']);
    await waitFor(() => expect(within(work).getAllByRole('listitem').map((step) => step.textContent)).toEqual(['I will start with the zoom handler.', 'Readsrc/zoom.ts', 'Runpnpm test', 'Two tests fail.\nFixing the rounding.']));
    expect(within(work).getByText('Implement · claude · working now')).toBeTruthy();

    // lines of another run are not this run's work
    h.log('t2', 'run-old', ['left over'], true);
    await waitFor(() => expect(within(work).queryByRole('list')).toBeNull());
  });
});
