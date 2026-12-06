import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { API_PREFIX, ROUTES, ServerMessage, type Change, type ClientMessage, type DeviceRole } from '@craftops/contracts';
import { WS_CLOSE } from './realtime';
import { createServer } from './server';
import { createStubCore, makeTask } from './testing';

const DAY = 24 * 60 * 60 * 1000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const taskChange = (title: string): Change[] => [{ entity: 'task', data: makeTask({ title }) }];

const apps: FastifyInstance[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.close();
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function start() {
  const core = createStubCore();
  const clock = { now: Date.parse('2026-06-01T00:00:00.000Z') };
  const app = createServer(core, { mode: 'live', version: '9.9.9', host: '127.0.0.1', dataDir: join('var', 'craftops'), now: () => clock.now, realtime: { authTimeoutMs: 200, revalidateMs: 50 } });
  apps.push(app);
  await app.listen({ host: '127.0.0.1', port: 0 });
  const origin = `127.0.0.1:${(app.server.address() as AddressInfo).port}`;

  const pairAs = (role: DeviceRole) => {
    const paired = app.auth.pair({ code: app.auth.createPairingCode(role).code, deviceName: `${role} device`, platform: 'cli' });
    if (!paired) throw new Error('pairing failed');
    return paired;
  };

  /** A client socket whose every incoming frame must satisfy the contract's ServerMessage. */
  function connect(query = '') {
    const ws = new WebSocket(`ws://${origin}${API_PREFIX}${ROUTES.ws}${query}`);
    sockets.push(ws);
    const queue: ServerMessage[] = [];
    const waiting: Array<(message: ServerMessage) => void> = [];
    ws.onmessage = (event) => {
      const message = ServerMessage.parse(JSON.parse(String(event.data)));
      const waiter = waiting.shift();
      if (waiter) waiter(message);
      else queue.push(message);
    };
    const opened = new Promise<void>((resolve) => (ws.onopen = () => resolve()));
    const closed = new Promise<number>((resolve) => (ws.onclose = (event) => resolve(event.code)));
    return {
      queue,
      closed,
      next: () => (queue.length ? Promise.resolve(queue.shift()!) : new Promise<ServerMessage>((resolve) => waiting.push(resolve))),
      send: async (message: ClientMessage | string) => {
        await opened;
        ws.send(typeof message === 'string' ? message : JSON.stringify(message));
      },
    };
  }

  async function authed(token: string, lastSeq: number | null = null) {
    const client = connect();
    await client.send({ type: 'auth', token, lastSeq });
    return { ...client, ready: await client.next() };
  }

  const rest = (token: string, method: string, path: string, body?: unknown) =>
    fetch(`http://${origin}${API_PREFIX}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });

  return { core, clock, app, pairAs, connect, authed, rest };
}

describe('realtime authentication', () => {
  it('closes a socket that sends no auth frame in time', async () => {
    const { connect } = await start();
    const client = connect();
    expect(await client.closed).toBe(WS_CLOSE.authTimeout);
    expect(client.queue).toEqual([]);
  });

  it('never accepts a token from the URL', async () => {
    const { connect, pairAs } = await start();
    const { token } = pairAs('admin');
    for (const query of [`?token=${token}`, `?access_token=${token}`]) {
      const client = connect(query);
      expect(await client.next()).toMatchObject({ type: 'error', code: 'unauthorized' });
      expect(await client.closed).toBe(WS_CLOSE.unauthorized);
      expect(client.queue).toEqual([]);
    }
  });

  it('rejects a wrong token and a first frame that is not auth', async () => {
    const { connect, core } = await start();
    for (const frame of [{ type: 'auth', token: 'wrong', lastSeq: null }, { type: 'ping' }, 'not json'] as const) {
      const client = connect();
      await client.send(frame);
      expect(await client.next()).toMatchObject({ type: 'error', code: 'unauthorized' });
      expect(await client.closed).toBe(WS_CLOSE.unauthorized);
    }
    expect(core.listenerCount()).toBeGreaterThan(0);
  });
});

describe('realtime sync', () => {
  it('tells a client without a position to resync from the snapshot', async () => {
    const { authed, core, pairAs } = await start();
    core.emit(taskChange('one'));
    core.emit(taskChange('two'));
    const client = await authed(pairAs('viewer').token);
    expect(client.ready).toEqual({ type: 'ready', seq: 2, resync: true });
  });

  it('replays missed batches in order, then forwards live changes', async () => {
    const { authed, core, pairAs } = await start();
    for (const title of ['one', 'two', 'three']) core.emit(taskChange(title));
    const client = await authed(pairAs('viewer').token, 1);
    expect(client.ready).toEqual({ type: 'ready', seq: 1, resync: false });
    expect(await client.next()).toEqual({ type: 'change', seq: 2, changes: taskChange('two') });
    expect(await client.next()).toEqual({ type: 'change', seq: 3, changes: taskChange('three') });
    core.emit(taskChange('four'));
    expect(await client.next()).toEqual({ type: 'change', seq: 4, changes: taskChange('four') });
  });

  it('asks for a resync when the position is too old or ahead of the server', async () => {
    const { authed, core, pairAs } = await start();
    for (const title of ['one', 'two', 'three']) core.emit(taskChange(title));
    core.forgottenThrough = 1;
    const { token } = pairAs('viewer');
    expect((await authed(token, 1)).ready).toEqual({ type: 'ready', seq: 3, resync: true });
    expect((await authed(token, 99)).ready).toEqual({ type: 'ready', seq: 3, resync: true });
    expect((await authed(token, 3)).ready).toEqual({ type: 'ready', seq: 3, resync: false });
  });

  it('delivers a REST pause from one device to another device over its socket', async () => {
    const { authed, core, pairAs, rest } = await start();
    const desktop = pairAs('operator');
    const mobile = await authed(pairAs('viewer').token);
    const desktopSocket = await authed(desktop.token);

    const res = await rest(desktop.token, 'POST', ROUTES.serverPause, { reason: 'release freeze' });
    expect(res.status).toBe(200);
    expect(core.pauseCalls).toEqual([{ paused: true, reason: 'release freeze', actorId: desktop.device.id }]);

    const seen = await mobile.next();
    expect(seen).toMatchObject({ type: 'change', seq: 1, changes: [{ entity: 'server', data: { paused: true, pausedReason: 'release freeze' } }] });
    expect(await desktopSocket.next()).toEqual(seen);
  });
});

describe('realtime messages', () => {
  it('sends log lines only to sockets subscribed to that task, batched', async () => {
    const { authed, core, pairAs } = await start();
    const { token } = pairAs('viewer');
    const [a, b, c] = [await authed(token), await authed(token), await authed(token)];
    await a.send({ type: 'subscribe_logs', taskId: 't1' });
    await b.send({ type: 'subscribe_logs', taskId: 't2' });
    // a ping round trip proves the subscriptions were processed
    for (const client of [a, b]) {
      await client.send({ type: 'ping' });
      expect(await client.next()).toEqual({ type: 'pong' });
    }

    core.emitLog('t1', 'run1', ['line 1']);
    core.emitLog('t1', 'run1', ['line 2', 'line 3']);
    core.emitLog('t2', 'run9', ['other task']);
    expect(await a.next()).toEqual({ type: 'log', taskId: 't1', runId: 'run1', lines: ['line 1', 'line 2', 'line 3'] });
    expect(await b.next()).toEqual({ type: 'log', taskId: 't2', runId: 'run9', lines: ['other task'] });

    await a.send({ type: 'unsubscribe_logs', taskId: 't1' });
    await a.send({ type: 'ping' });
    expect(await a.next()).toEqual({ type: 'pong' });
    core.emitLog('t1', 'run1', ['after unsubscribe']);
    await sleep(250);
    expect([a.queue, b.queue, c.queue]).toEqual([[], [], []]);
  });
  it('sends what a working run has logged so far to a socket that starts to follow its task, then only what is new', async () => {
    const { authed, core, pairAs } = await start();
    const socket = await authed(pairAs('viewer').token);
    core.emitLog('t1', 'run1', ['line 1', 'line 2']);
    await socket.send({ type: 'subscribe_logs', taskId: 't1' });
    expect(await socket.next()).toEqual({ type: 'log', taskId: 't1', runId: 'run1', lines: ['line 1', 'line 2'], replay: true });
    core.emitLog('t1', 'run1', ['line 3']);
    expect(await socket.next()).toEqual({ type: 'log', taskId: 't1', runId: 'run1', lines: ['line 3'] });
  });

  it('answers bad frames with an error and keeps the socket open', async () => {
    const { authed, pairAs } = await start();
    const { token } = pairAs('viewer');
    const client = await authed(token);
    for (const frame of ['not json', JSON.stringify({ type: 'launch_missiles' }), JSON.stringify({ type: 'auth', token, lastSeq: null })]) {
      await client.send(frame);
      expect(await client.next()).toMatchObject({ type: 'error', code: 'bad_message' });
    }
    await client.send({ type: 'ping' });
    expect(await client.next()).toEqual({ type: 'pong' });
  });
});

describe('realtime lifecycle', () => {
  it('drops the socket of a device revoked from another process (CLI)', async () => {
    const { app, authed, pairAs } = await start();
    const viewer = pairAs('viewer');
    const client = await authed(viewer.token);
    app.auth.revoke(viewer.device.id);
    expect(await client.next()).toMatchObject({ type: 'error', code: 'unauthorized' });
    expect(await client.closed).toBe(WS_CLOSE.unauthorized);
  });

  it('closes the open sockets of a revoked device', async () => {
    const { authed, pairAs, rest } = await start();
    const admin = pairAs('admin');
    const viewer = pairAs('viewer');
    const doomed = await authed(viewer.token);
    const bystander = await authed(admin.token);

    expect((await rest(admin.token, 'DELETE', ROUTES.device(viewer.device.id))).status).toBe(204);
    expect(await doomed.next()).toMatchObject({ type: 'error', code: 'unauthorized' });
    expect(await doomed.closed).toBe(WS_CLOSE.unauthorized);
    expect((await rest(viewer.token, 'GET', ROUTES.snapshot)).status).toBe(401);

    await bystander.send({ type: 'ping' });
    expect(await bystander.next()).toEqual({ type: 'pong' });
  });

  it('drops a socket whose token expired while it was open', async () => {
    const { authed, clock, pairAs } = await start();
    const client = await authed(pairAs('viewer').token);
    clock.now += 90 * DAY;
    expect(await client.next()).toMatchObject({ type: 'error', code: 'unauthorized' });
    expect(await client.closed).toBe(WS_CLOSE.unauthorized);
  });

  it('closes sockets and removes its core listeners on shutdown', async () => {
    const { app, authed, core, pairAs } = await start();
    const client = await authed(pairAs('viewer').token);
    await app.close();
    expect(await client.closed).toBe(WS_CLOSE.goingAway);
    expect(core.listenerCount()).toBe(0);
  });
});
