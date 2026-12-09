import { describe, expect, it } from 'vitest';
import type { ScreenPort } from '@craftops/contracts';
import { gate, harness, USER } from './testing';

const SCREEN_ON = 'screen:\n  control: true\n';

describe('screen control and web access', () => {
  it('lets a run ask for the screen only where the rules say so, and never a run without a workspace', async () => {
    const off = harness();
    await off.enable();
    off.issue('Without the screen');
    await off.settle();
    expect([...off.claude.calls, ...off.codex.calls].filter((call) => call.screen)).toEqual([]);

    const on = harness();
    on.policy(SCREEN_ON);
    await on.enable();
    on.issue('With the screen');
    await on.settle();
    const calls = [...on.claude.calls, ...on.codex.calls];
    expect(calls.map((call) => call.role).sort()).toEqual(['implement', 'review', 'triage']);
    for (const call of calls) expect(call.screen, call.role).toBe(call.cwd === null ? undefined : true);
  });

  it('lets a run use the web only where the rules say so, and never a run without a workspace', async () => {
    const off = harness();
    off.policy('web:\n  access: false\n');
    await off.enable();
    off.issue('Without the web');
    await off.settle();
    expect([...off.claude.calls, ...off.codex.calls].filter((call) => call.web)).toEqual([]);

    // nothing said: agents have the web, as Claude Code does
    const on = harness();
    await on.enable();
    on.issue('With the web');
    await on.settle();
    const calls = [...on.claude.calls, ...on.codex.calls];
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call.web, call.role).toBe(call.cwd === null ? undefined : true);
  });

  it('lets a Claude run load the checkout’s own agent setup only while the work has not changed it', async () => {
    const h = harness();
    await h.enable();
    const clean = h.issue('Leaves the setup alone');
    await h.settle();
    const implement = (number: number) => h.claude.calls.filter((call) => call.role === 'implement' && call.prompt.includes(`#${number}`));
    expect(implement(clean).map((call) => call.projectSetup)).toEqual([true]);
    // a run without a checkout, and a provider that has no such setup, are never told
    expect(h.claude.calls.filter((call) => call.cwd === null && call.projectSetup)).toEqual([]);
    expect(h.codex.calls.filter((call) => call.projectSetup)).toEqual([]);

    // a checkout whose setup is not the base branch's (a stranger's pull request, what an earlier run left): the run starts without it and says why
    const t = harness();
    await t.enable();
    t.workspace.setupChanges = async () => ['.claude/settings.json', 'docs/CLAUDE.md'];
    const planted = t.issue('Comes with a setup of its own');
    await t.settle();
    expect(t.claude.calls.filter((call) => call.projectSetup)).toEqual([]);
    const { runs, task } = t.detail(planted);
    const run = runs.find((r) => r.role === 'implement')!;
    expect(t.core.runLog(task.id, run.id)!.join('\n')).toContain('Claude Code setup is not loaded for this run, because the work changes it: .claude/settings.json, docs/CLAUDE.md.');

    // and one that cannot be compared is not loaded either
    const unknown = harness();
    await unknown.enable();
    unknown.workspace.setupChanges = async () => Promise.reject(new Error('git failed'));
    unknown.issue('Cannot be compared');
    await unknown.settle();
    expect(unknown.claude.calls.filter((call) => call.role === 'implement').map((call) => call.projectSetup)).toEqual([undefined]);
  });

  it('holds work that changes the agent setup for a person, whatever the rules say is restricted', async () => {
    const h = harness();
    h.policy('paths:\n  restricted: []\n');
    await h.enable();
    h.workspace.changes = () => ['src/x.ts', 'docs/CLAUDE.md'];
    const number = h.issue('Rewrites the instructions');
    await h.settle();
    expect(h.task(number)).toMatchObject({ state: 'blocked', stateReason: 'Change touches restricted path docs/CLAUDE.md — needs human review' });
    expect(h.workspace.pushes).toEqual([]);
  });

  it('pauses the task whose run had the screen when the person at the computer takes it back', async () => {
    let takeBack = (_runId: string) => {};
    const screen: ScreenPort = { available: () => ({ ok: true, detail: '' }), act: async () => ({ text: '' }), release: () => {}, onTakenBack: (listener) => ((takeBack = listener), () => {}) };
    const h = harness({ screen });
    h.policy(SCREEN_ON);
    await h.enable();
    const held = gate();
    h.claude.script.implement = { until: held.promise };
    const number = h.issue('Check it on screen');
    await h.pump(8);
    expect(h.task(number).state).toBe('implementing');
    const run = h.detail(number).runs.find((r) => r.status === 'running')!;

    // a run that is not going on changes nothing
    takeBack('no-such-run');
    expect(h.task(number).state).toBe('implementing');

    takeBack(run.id);
    held.open();
    await h.core.idle();
    expect(h.task(number)).toMatchObject({ state: 'paused', stateReason: 'You took the screen back. Resume the task when it may use the screen again.' });
    expect(h.detail(number).runs.find((r) => r.id === run.id)).toMatchObject({ status: 'cancelled' });
    // it waits for the person: nothing starts it again by itself
    await h.settle();
    expect(h.task(number).state).toBe('paused');
    expect(h.core.taskAction(h.task(number).id, { action: 'resume' }, USER).ok).toBe(true);
  });
});
