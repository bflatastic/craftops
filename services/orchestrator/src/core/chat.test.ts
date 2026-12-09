import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { SendMessageBody } from '@craftops/contracts';
import { REPO, USER, gate, harness } from './testing';

const implementCalls = (h: ReturnType<typeof harness>) => h.claude.calls.filter((c) => c.role === 'implement');
const message = (text: string, over: Partial<SendMessageBody> = {}): SendMessageBody => ({ text, now: false, attachments: [], ...over });
/** past the time a stopped worker is given to exit */
const GRACE_MS = 60_000;

describe('chat with a task', () => {
  it('sends a resting task back to the implementer, who reads the message and its file and answers in the chat', async () => {
    const h = harness();
    await h.enable();
    const number = h.issue('Add a zoom reset shortcut');
    await h.settle();
    const before = h.task(number);
    expect(before.state).toBe('waiting_ci');

    const sent = await h.core.sendMessage(before.id, message('Also handle the keyboard shortcut', { attachments: [{ name: '../shot one.png', mime: 'image/png', data: Buffer.from('png-bytes').toString('base64') }] }), USER, 'Laptop');
    expect(sent).toEqual({ taskId: before.id, ok: true, error: null });
    const [queued] = h.detail(number).messages.filter((m) => m.role === 'user');
    expect(queued).toMatchObject({ status: 'queued', author: 'Laptop', text: 'Also handle the keyboard shortcut', attachments: [{ name: '../shot one.png', mime: 'image/png', size: 9 }] });
    // the file is on disk under a name that cannot leave its folder
    const file = h.core.attachment(before.id, queued!.id, 0)!;
    expect(file.path).toMatch(/0-_shot_one\.png$/);
    expect(readFileSync(file.path, 'utf8')).toBe('png-bytes');

    await h.settle();
    const [first, second] = implementCalls(h);
    expect(implementCalls(h)).toHaveLength(2);
    expect(second!.prompt).toContain('1. [new] Also handle the keyboard shortcut');
    expect(second!.prompt).toContain(`Attached file: ${file.path}`);
    expect(second!.readDirs).toHaveLength(1);
    expect(file.path.startsWith(second!.readDirs![0]!)).toBe(true);
    expect(first!.prompt).not.toContain('Messages from the operator');
    // the reviewer judges against the whole request
    expect(h.codex.calls.at(-1)!.prompt).toContain('1. Also handle the keyboard shortcut');

    const after = h.task(number);
    expect(after).toMatchObject({ state: 'waiting_ci', revision: 0 });
    expect(after.headSha).not.toBe(before.headSha);
    expect(h.github.item(REPO, after.prNumber!).pr!.headSha).toBe(after.headSha);
    const chat = h.detail(number).messages;
    expect(chat.find((m) => m.id === queued!.id)).toMatchObject({ status: 'delivered' });
    expect(chat.filter((m) => m.agent === 'implement').at(-1)).toMatchObject({ role: 'agent', text: 'Understood. I made the change you asked for.' });
    expect(chat.filter((m) => m.agent === 'review').at(-1)!.text).toMatch(/^Approved\. /);
    await h.core.stop();
  });

  it('keeps a message waiting while a run works, and "send now" stops that run and resumes its session', async () => {
    const h = harness();
    await h.enable();
    const held = gate();
    h.claude.script.implement = (_req, call) => (call === 0 ? { until: held.promise, sessionRef: 'session-a' } : {});
    const number = h.issue('Add a zoom reset shortcut');
    await h.pump();
    const task = h.task(number);
    expect(task.state).toBe('implementing');

    await h.core.sendMessage(task.id, message('Use the existing dialog'), USER, 'Laptop');
    await h.pump();
    expect(implementCalls(h)).toHaveLength(1);
    expect(h.detail(number).messages).toMatchObject([{ status: 'queued', runId: null }]);

    expect(h.core.sendQueuedNow(task.id, USER).ok).toBe(true);
    h.clock.advance(GRACE_MS);
    await h.settle();
    expect(implementCalls(h)).toHaveLength(2);
    expect(implementCalls(h)[1]).toMatchObject({ resumeSession: 'session-a', prompt: expect.stringContaining('1. [new] Use the existing dialog') });
    expect(h.detail(number).messages[0]).toMatchObject({ status: 'delivered' });
    expect(h.task(number).state).toBe('waiting_ci');
    held.open();
    await h.core.stop();
  });

  it('starts one turn per message: a turn that fails waits for a retry, which reads the message again', async () => {
    const h = harness();
    await h.enable();
    const number = h.issue('Add a zoom reset shortcut');
    await h.settle();
    const task = h.task(number);
    h.claude.script.implement = { fail: { failureClass: 'auth' } };
    await h.core.sendMessage(task.id, message('Rename the action'), USER, 'Laptop');
    await h.settle();
    await h.settle();
    expect(h.task(number).state).toBe('blocked');
    expect(implementCalls(h)).toHaveLength(2);
    expect(h.detail(number).messages.filter((m) => m.role === 'user')).toMatchObject([{ status: 'queued' }]);

    h.claude.script.implement = {};
    expect(h.core.taskAction(task.id, { action: 'retry' }, USER).ok).toBe(true);
    await h.settle();
    expect(implementCalls(h)).toHaveLength(3);
    expect(implementCalls(h)[2]!.prompt).toContain('1. [new] Rename the action');
    expect(h.detail(number).messages.filter((m) => m.role === 'user')).toMatchObject([{ status: 'delivered' }]);
    await h.core.stop();
  });

  it('answers a question without redoing the work: the commit and its review stand', async () => {
    const h = harness();
    await h.enable();
    const number = h.issue('Add a zoom reset shortcut');
    await h.settle();
    const before = h.task(number);
    const reviews = h.codex.calls.length;
    // the agent changes nothing this time
    h.workspace.changes = () => null;
    h.claude.script.implement = { output: { summary: 'No change', plan: '', commitTitle: '', description: '', commitType: 'chore', choices: [], testsChanged: false, askReporter: null, needsHuman: null, reply: 'It resets to 100 %, the same as the menu item.' } };
    await h.core.sendMessage(before.id, message('What zoom level does it reset to?'), USER, 'Laptop');
    await h.settle();

    const after = h.task(number);
    expect(after).toMatchObject({ state: 'waiting_ci', headSha: before.headSha, plan: before.plan });
    expect(h.codex.calls).toHaveLength(reviews);
    expect(h.detail(number).messages.at(-1)).toMatchObject({ role: 'agent', agent: 'implement', text: 'It resets to 100 %, the same as the menu item.' });
    await h.core.stop();
  });

  it('takes no message for a review of someone else’s pull request or a finished task, and gives a waiting message back', async () => {
    const h = harness();
    await h.enable();
    const number = h.issue('Add a zoom reset shortcut');
    const pr = h.pr('Fix ruler labels');
    await h.settle();
    const review = h.task(pr.number, 'pr_review');
    expect(h.detail(pr.number, 'pr_review').chatClosed).toMatch(/only reviews someone else/);
    expect(await h.core.sendMessage(review.id, message('hello'), USER, 'Laptop')).toMatchObject({ ok: false, error: expect.stringMatching(/only reviews someone else/) });
    expect(await h.core.sendMessage('missing', message('hello'), USER, 'Laptop')).toMatchObject({ ok: false, error: 'Task not found' });

    // automation is paused: the message waits and can be taken back
    const task = h.task(number);
    h.core.setPaused(true, null, USER);
    await h.core.sendMessage(task.id, message('Never mind'), USER, 'Laptop');
    await h.settle();
    const [waiting] = h.detail(number).messages.filter((m) => m.status === 'queued');
    expect(h.core.removeMessage(task.id, waiting!.id)).toMatchObject({ ok: true });
    expect(h.core.removeMessage(task.id, waiting!.id)).toMatchObject({ ok: false, error: 'That message was already read.' });
    expect(h.detail(number).messages.filter((m) => m.role === 'user')).toEqual([]);
    expect(h.core.sendQueuedNow(task.id, USER)).toMatchObject({ ok: false, error: 'No message is waiting.' });

    h.core.taskAction(task.id, { action: 'cancel' }, USER);
    expect(await h.core.sendMessage(task.id, message('too late'), USER, 'Laptop')).toMatchObject({ ok: false, error: 'This task is cancelled and takes no more messages.' });
    await h.core.stop();
  });
});
