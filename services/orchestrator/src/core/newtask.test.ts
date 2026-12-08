import { describe, expect, it } from 'vitest';
import { DEFAULT_POLICY, NewTask } from '@craftops/contracts';
import { USER, harness } from './testing';

/** A new task as the HTTP layer hands it over: parsed, defaults filled in. */
const asked = (input: NewTask) => NewTask.parse(input);

describe('tasks a person writes themselves', () => {
  it('builds a feature from their words at once, on its own branch, with what they wrote as the first chat message', async () => {
    const h = harness();
    // the repository waits for a person to pick its work: a task they wrote does not
    const repo = await h.enable('draft_pr', false);
    const made = await h.core.createTask(
      asked({ repoId: repo.id, type: 'feature', title: '  Shortcuts   can be changed ', text: 'Every shortcut is listed in Settings and can be rebound.', attachments: [{ name: 'figma.png', mime: 'image/png', data: Buffer.from('png').toString('base64') }] }),
      USER,
      'Laptop',
    );
    expect(made).toEqual({ taskId: h.task(1, 'feature').id, ok: true, error: null });
    expect(h.task(1, 'feature')).toMatchObject({ title: 'Shortcuts can be changed', brief: 'Every shortcut is listed in Settings and can be rebound.', author: 'Laptop', startedAt: expect.any(String), url: 'https://github.com/acme/app' });
    await h.settle();

    const done = h.task(1, 'feature');
    expect(done).toMatchObject({ state: 'waiting_ci', branch: 'agent/feature-1-shortcuts-can-be-changed', prNumber: expect.any(Number) });
    const implement = h.claude.calls.find((c) => c.role === 'implement' && c.prompt.startsWith('Feature 1 in acme/app'))!;
    expect(implement.prompt).toMatch(/Messages from the operator[^]*\[new\] Every shortcut is listed in Settings and can be rebound\.\n\s+Attached file: .*figma\.png/);
    expect(h.detail(1, 'feature').messages[0]).toMatchObject({ role: 'user', author: 'Laptop', text: 'Every shortcut is listed in Settings and can be rebound.', attachments: [{ name: 'figma.png', mime: 'image/png', size: 3 }] });
    expect(h.eventTypes()).toContain('task.created');
    // a second one counts on
    expect((await h.core.createTask(asked({ repoId: repo.id, type: 'feature', title: 'Another' }), USER, 'Laptop')).taskId).toBe(h.task(2, 'feature').id);
    expect(h.task(2, 'feature').brief).toBeNull();
  });

  it('works on a fix by the rules for issues and bug fixes, and names its branch and prompt as a fix', async () => {
    const h = harness();
    const repo = await h.enable('draft_pr', false);
    await h.core.createTask(asked({ repoId: repo.id, type: 'fix', title: 'Export crashes on an empty canvas', text: 'Export with nothing on the canvas throws.' }), USER, 'Laptop');
    await h.settle();

    expect(h.task(1, 'fix')).toMatchObject({ state: 'waiting_ci', branch: 'agent/fix-1-export-crashes-on-an-empty-canvas' });
    const implement = h.claude.calls.find((c) => c.role === 'implement' && c.prompt.startsWith('Bug fix 1 in acme/app'))!;
    expect(implement.system).toContain('## Bug fixes');
    // the agent's own builds and tests take turns: the rule goes with every run that can write, and with no other
    expect(implement.builds).toEqual({ slots: DEFAULT_POLICY.concurrency.builds, commands: DEFAULT_POLICY.concurrency.buildCommands });
    expect(h.claude.calls.filter((c) => c.readOnly).every((c) => c.builds === undefined)).toBe(true);
    expect(implement.system).not.toContain('When building a feature');
    const pr = h.github.publications().filter((c) => c.method === 'createDraftPr').map((c) => c.args[1] as { body: string })[0]!;
    expect(pr.body).not.toMatch(/#\d|Closes/);
  });

  it('sends the open task of an issue to work, with what was written as its instructions', async () => {
    const h = harness();
    const repo = await h.enable('draft_pr', false);
    h.issue('Zoom resets on reload');
    await h.settle();
    expect(h.task(1)).toMatchObject({ state: 'discovered', startedAt: null });

    const sent = await h.core.createTask(asked({ repoId: repo.id, type: 'issue', issue: 1, text: 'Keep the zoom per document.' }), USER, 'Laptop');
    expect(sent).toEqual({ taskId: h.task(1).id, ok: true, error: null });
    await h.settle();
    expect(h.task(1).state).toBe('waiting_ci');
    expect(h.claude.calls.find((c) => c.role === 'implement')!.prompt).toContain('[new] Keep the zoom per document.');
    // nothing new was made for it
    expect(h.tasks()).toHaveLength(1);
    // it is at work already, and nothing was said: there is nothing to do
    expect(await h.core.createTask(asked({ repoId: repo.id, type: 'issue', issue: 1 }), USER, 'Laptop')).toMatchObject({ ok: false, error: expect.stringMatching(/^Issue #1 is already waiting ci\./) });
  });

  it('refuses what it cannot start, and makes nothing', async () => {
    const h = harness();
    // known, and not enabled yet
    const repo = (await h.core.syncRepos(USER))[0]!;
    const feature = { repoId: repo.id, type: 'feature', title: 'Anything' } as const;
    expect(await h.core.createTask(asked(feature), USER, 'Laptop')).toEqual({ taskId: '', ok: false, error: 'Enable this repository first.' });
    await h.enable('draft_pr', false);
    expect(await h.core.createTask(asked({ ...feature, repoId: 'nowhere' }), USER, 'Laptop')).toMatchObject({ ok: false, error: 'Repository not found' });
    expect(await h.core.createTask(asked({ repoId: repo.id, type: 'issue', issue: 9 }), USER, 'Laptop')).toMatchObject({ ok: false, error: expect.stringMatching(/^No open task tracks issue #9 of acme\/app\./) });
    const tooMany = Array.from({ length: 11 }, (_, i) => ({ name: `${i}.txt`, mime: 'text/plain', data: '' }));
    expect(NewTask.safeParse({ ...feature, attachments: tooMany }).success).toBe(false);
    expect(NewTask.safeParse({ ...feature, title: '  ' }).success).toBe(false);
    expect(NewTask.safeParse({ repoId: repo.id, type: 'issue' }).success).toBe(false);
    expect(h.tasks()).toEqual([]);
  });
});
