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
    await off.enable();
    off.issue('Without the web');
    await off.settle();
    expect([...off.claude.calls, ...off.codex.calls].filter((call) => call.web)).toEqual([]);

    const on = harness();
    on.policy('web:\n  access: true\n');
    await on.enable();
    on.issue('With the web');
    await on.settle();
    const calls = [...on.claude.calls, ...on.codex.calls];
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call.web, call.role).toBe(call.cwd === null ? undefined : true);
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
