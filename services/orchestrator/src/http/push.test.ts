import { describe, expect, it } from 'vitest';
import type { Change } from '@craftops/contracts';
import { createAuth } from './auth';
import { createPushNotifier } from './push';
import { createStubCore, makeRepo, makeRun, makeTask, makeUsage } from './testing';

const TOKEN = 'ExponentPushToken[abcdefgh]';
const settle = () => new Promise((resolve) => setImmediate(resolve));

function setup(mode: 'demo' | 'live' = 'live', respond: () => Promise<Response> = async () => Response.json({ data: [{ status: 'ok' }] })) {
  const core = createStubCore();
  const clock = { now: Date.parse('2026-06-01T00:00:00.000Z') };
  const auth = createAuth(core.db, { now: () => clock.now });
  const paired = auth.pair({ code: auth.createPairingCode('viewer').code, deviceName: 'Phone', platform: 'ios' });
  auth.setPushToken(paired!.device.id, TOKEN);

  const sent: Array<{ to: string; title: string; body: string; data: { kind: string; taskId: string | null } }> = [];
  const urls: string[] = [];
  const errors: unknown[] = [];
  const fetchStub = (async (input: string | URL | Request, init?: RequestInit) => {
    urls.push(String(input));
    sent.push(...JSON.parse(String(init?.body)));
    return respond();
  }) as typeof fetch;
  const stop = createPushNotifier(core, auth, { mode, fetch: fetchStub, now: () => clock.now, onError: (err) => errors.push(err) });
  const emit = async (...changes: Change[]) => {
    core.emit(changes);
    await settle();
  };
  const task = (state: Parameters<typeof makeTask>[0] & object) => ({ entity: 'task', data: makeTask(state) }) satisfies Change;
  return { core, clock, auth, sent, urls, errors, stop, emit, task };
}

describe('push notifier', () => {
  it('announces a PR that is ready for review, once', async () => {
    const { emit, sent, task, urls } = setup();
    await emit(task({ state: 'ready_for_merge', prNumber: 12 }));
    expect(urls).toEqual(['https://exp.host/--/api/v2/push/send']);
    expect(sent).toEqual([{ to: TOKEN, title: 'PR ready for your review', body: '#12 Fix the canvas', data: { kind: 'prReady', taskId: 't1' } }]);

    // the same state reported again (a version bump, a usage update) is not a new event
    await emit(task({ state: 'ready_for_merge', prNumber: 12, version: 2 }));
    expect(sent).toHaveLength(1);
  });

  it('announces a merge, whoever merged it, unless the rules switch that off', async () => {
    const { core, emit, sent, task } = setup();
    await emit(task({ state: 'ready_for_merge', prNumber: 12 }));
    await emit(task({ state: 'completed', prNumber: 12, stateReason: 'Pull request #12 was merged by CraftOps' }));
    expect(sent.map((message) => [message.title, message.body, message.data.kind])).toEqual([['PR ready for your review', '#12 Fix the canvas', 'prReady'], ['Pull request merged', '#12 Fix the canvas', 'merged']]);

    core.notifications = { merged: false };
    await emit(task({ id: 't2', state: 'completed', number: 9 }));
    expect(sent).toHaveLength(2);
  });

  it('stays quiet for routine stage changes', async () => {
    const { emit, sent, task } = setup();
    for (const state of ['planning', 'implementing', 'validating', 'reviewing', 'draft_pr', 'waiting_ci', 'closed', 'cancelled'] as const) await emit(task({ state }));
    await emit({ entity: 'run', data: makeRun({ status: 'failed', failureClass: 'timeout' }) }, { entity: 'repo', data: makeRepo() });
    expect(sent).toEqual([]);
  });

  it('holds back a repeat of the same kind for the same task until the minimum interval has passed', async () => {
    const { clock, emit, sent, task } = setup();
    const flap = async () => {
      await emit(task({ state: 'blocked', stateReason: 'needs a decision' }));
      await emit(task({ state: 'queued' }));
    };
    await flap();
    clock.now += 59_000;
    await flap();
    expect(sent.map((m) => m.title)).toEqual(['Task blocked']);
    // another task, or another kind, is not held back by it
    await emit(task({ id: 't2', state: 'blocked' }), task({ state: 'failed' }));
    expect(sent.map((m) => [m.title, m.data.taskId])).toEqual([['Task blocked', 't1'], ['Task blocked', 't2'], ['Task failed', 't1']]);
    clock.now += 1000;
    await emit(task({ state: 'queued' }));
    await flap();
    expect(sent).toHaveLength(4);
  });

  it('respects each notification flag in the policy', async () => {
    const { core, emit, sent, task } = setup();
    core.notifications = { prReady: false, merged: false, blocker: false, failure: false, costThreshold: false, health: false };
    await emit(task({ state: 'ready_for_merge' }));
    await emit(task({ state: 'blocked' }));
    await emit(task({ state: 'failed' }));
    await emit(task({ state: 'completed' }));
    await emit({ entity: 'run', data: makeRun({ status: 'failed', failureClass: 'auth' }) });
    await emit({ entity: 'usage', data: makeUsage({ todayUsd: 24 }) });
    await emit({ entity: 'server', data: { ...core.snapshot().server, paused: true } });
    expect(sent).toEqual([]);

    core.notifications = { failure: true };
    await emit(task({ state: 'queued' }));
    await emit(task({ state: 'failed' }));
    expect(sent.map((m) => m.data.kind)).toEqual(['failure']);
  });

  it('alerts on provider sign-in and quota failures, spend crossing the threshold, pause changes and repository health', async () => {
    const { core, emit, sent } = setup();
    await emit({ entity: 'run', data: makeRun({ status: 'failed', failureClass: 'auth', failureDetail: 'token rejected' }) });
    // a second task hitting the same provider problem is the same alert
    await emit({ entity: 'run', data: makeRun({ id: 'run2', taskId: 't2', status: 'failed', failureClass: 'auth' }) });
    await emit({ entity: 'run', data: makeRun({ status: 'failed', failureClass: 'quota', provider: 'codex' }) });
    expect(sent.map((m) => m.title)).toEqual(['Claude sign-in needs attention', 'Codex quota reached']);

    sent.length = 0;
    await emit({ entity: 'usage', data: makeUsage({ todayUsd: 19.99, monthUsd: 100 }) });
    await emit({ entity: 'usage', data: makeUsage({ todayUsd: 20, monthUsd: 100 }) });
    await emit({ entity: 'usage', data: makeUsage({ todayUsd: 24, monthUsd: 100 }) });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ title: 'Spending alert', body: '$20.00 spent today: 80% of the $25.00 limit.' });

    sent.length = 0;
    const server = core.snapshot().server;
    await emit({ entity: 'server', data: { ...server, paused: true, pausedReason: 'budget reached' } });
    await emit({ entity: 'server', data: { ...server, paused: true, pausedReason: 'budget reached', policyVersion: 2 } });
    await emit({ entity: 'server', data: { ...server, paused: false } });
    await emit({ entity: 'repo', data: makeRepo({ health: 'unreachable', healthDetail: 'App uninstalled' }) });
    expect(sent.map((m) => [m.title, m.body])).toEqual([['Automation paused', 'budget reached'], ['Automation resumed', 'CraftOps is picking up work again.'], ['acme/app is unreachable', 'App uninstalled']]);
  });

  it('sends nothing in demo mode and records an event instead', async () => {
    const { core, emit, sent, task } = setup('demo');
    await emit(task({ state: 'ready_for_merge' }));
    expect(sent).toEqual([]);
    expect(core.audits).toMatchObject([{ type: 'push.simulated', data: { kind: 'prReady', taskId: 't1' } }]);
  });

  it('reports a failed send without throwing into the core, and forgets tokens Expo no longer knows', async () => {
    const failing = setup('live', async () => new Response('nope', { status: 500 }));
    expect(() => failing.core.emit([failing.task({ state: 'failed' })])).not.toThrow();
    await settle();
    expect(failing.errors).toHaveLength(1);

    const gone = setup('live', async () => Response.json({ data: [{ status: 'error', details: { error: 'DeviceNotRegistered' } }] }));
    await gone.emit(gone.task({ state: 'failed' }));
    expect(gone.auth.pushTokens()).toEqual([]);
  });

  it('stops listening when stopped', async () => {
    const { emit, sent, stop, task } = setup();
    stop();
    await emit(task({ state: 'failed' }));
    expect(sent).toEqual([]);
  });
});
