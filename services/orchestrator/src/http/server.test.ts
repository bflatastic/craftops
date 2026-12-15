import { createHmac } from 'node:crypto';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ActionResult,
  AgentAccount,
  ActivityEvent,
  API_PREFIX,
  ApiError,
  DEMO_PAIRING_CODE,
  Device,
  type DeviceRole,
  PairingCode,
  PairResponse,
  PolicyDocument,
  PolicyHistory,
  PolicyValidation,
  Repo,
  ROLE_RANK,
  ROUTES,
  ServerStatus,
  SetupHealth,
  Snapshot,
  Task,
  TaskDetail,
  UsageReport,
} from '@craftops/contracts';
import { createServer, type ServerOptions } from './server';
import { createStubCore } from './testing';

const url = (path: string) => API_PREFIX + path;
const ROLES = Object.keys(ROLE_RANK) as DeviceRole[];
const DAY = 24 * 60 * 60 * 1000;

/** Every authenticated route of the contract, with the lowest role allowed to call it and a valid request. */
const PROTECTED: Array<{ method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path: string; role: DeviceRole; body?: unknown; status?: number; schema?: z.ZodType }> = [
  { method: 'GET', path: ROUTES.snapshot, role: 'viewer', schema: Snapshot },
  { method: 'GET', path: ROUTES.mergedPullRequests, role: 'viewer', schema: z.array(Task).length(1) },
  { method: 'GET', path: ROUTES.task('t1'), role: 'viewer', schema: TaskDetail },
  { method: 'POST', path: ROUTES.tasks, role: 'operator', body: { repoId: 'r1', type: 'fix', title: 'Login loops', text: 'It redirects forever' }, schema: ActionResult },
  { method: 'POST', path: ROUTES.taskActions('t1'), role: 'operator', body: { action: 'pause' }, schema: ActionResult },
  { method: 'POST', path: ROUTES.sendFixes('t1'), role: 'operator', body: { targetTaskId: 'pr90', sourceHeadSha: 'bb94426', targetHeadSha: '0e05244' }, schema: ActionResult },
  { method: 'POST', path: ROUTES.tasksBulk, role: 'operator', body: { taskIds: ['t1', 'missing'], action: { action: 'reprioritize', priority: 0 } }, schema: z.array(ActionResult).length(2) },
  { method: 'POST', path: ROUTES.taskMessages('t1'), role: 'operator', body: { text: 'Use the existing dialog', attachments: [{ name: 'shot.png', mime: 'image/png', data: 'AAAA' }] }, schema: ActionResult },
  { method: 'POST', path: ROUTES.taskMessagesNow('t1'), role: 'operator', body: {}, schema: ActionResult },
  { method: 'DELETE', path: ROUTES.taskMessage('t1', 'm1'), role: 'operator', schema: ActionResult },
  { method: 'GET', path: ROUTES.taskAttachment('t1', 'm1', 0), role: 'viewer', status: 404, schema: ApiError },
  { method: 'POST', path: ROUTES.serverPause, role: 'operator', body: { reason: 'maintenance' }, schema: ServerStatus },
  { method: 'POST', path: ROUTES.serverResume, role: 'operator', body: {}, schema: ServerStatus },
  { method: 'GET', path: `${ROUTES.events}?limit=5&level=warn`, role: 'viewer', schema: z.array(ActivityEvent) },
  { method: 'GET', path: `${ROUTES.usage}?days=7`, role: 'viewer', schema: UsageReport },
  { method: 'GET', path: ROUTES.policy, role: 'viewer', schema: PolicyDocument },
  { method: 'POST', path: ROUTES.policyValidate, role: 'viewer', body: { repoId: null, yaml: 'review: {}' }, schema: PolicyValidation },
  { method: 'PUT', path: ROUTES.policy, role: 'admin', body: { repoId: 'r1', yaml: 'review: {}', note: 'tighten' }, schema: PolicyDocument },
  { method: 'GET', path: `${ROUTES.policyHistory}?repoId=r1`, role: 'viewer', schema: PolicyHistory },
  { method: 'GET', path: ROUTES.repos, role: 'viewer', schema: z.array(Repo) },
  { method: 'PATCH', path: ROUTES.repo('r1'), role: 'admin', body: { enabled: false }, schema: Repo },
  { method: 'POST', path: ROUTES.reposSync, role: 'admin', body: {}, schema: z.array(Repo) },
  { method: 'POST', path: ROUTES.repoRoadmap('r1'), role: 'operator', body: {}, schema: ActionResult },
  { method: 'POST', path: ROUTES.repoCompare('r1'), role: 'operator', body: { product: 'Example Studio', focus: 'Vector export' }, schema: ActionResult },
  { method: 'GET', path: ROUTES.setupHealth, role: 'viewer', schema: SetupHealth },
  { method: 'POST', path: ROUTES.accountSignIn, role: 'admin', body: { email: 'second@example.com' }, schema: AgentAccount },
  { method: 'POST', path: ROUTES.accountCode('account-2'), role: 'admin', body: { code: 'abcd#efgh' }, status: 404, schema: ApiError },
  { method: 'DELETE', path: ROUTES.account('default'), role: 'admin', status: 404, schema: ApiError },
  { method: 'GET', path: ROUTES.devices, role: 'viewer', schema: z.array(Device).min(1) },
  { method: 'POST', path: ROUTES.pairingCodes, role: 'admin', body: { role: 'viewer' }, schema: PairingCode },
  { method: 'DELETE', path: ROUTES.device('another-device'), role: 'admin', status: 404, schema: ApiError },
  { method: 'POST', path: ROUTES.pushToken, role: 'viewer', body: { expoPushToken: 'ExponentPushToken[abcdefgh]' }, status: 204 },
  { method: 'POST', path: ROUTES.backup, role: 'admin', body: {}, schema: z.object({ path: z.string(), bytes: z.number() }) },
];

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

function setup(over: Partial<ServerOptions> = {}) {
  const core = createStubCore();
  const clock = { now: Date.parse('2026-06-01T00:00:00.000Z') };
  const app = createServer(core, { mode: 'live', version: '9.9.9', host: '127.0.0.1', dataDir: join('var', 'craftops'), now: () => clock.now, ...over });
  apps.push(app);
  const pair = (code: string, deviceName = 'Test device') => app.inject({ method: 'POST', url: url(ROUTES.pair), payload: { code, deviceName, platform: 'cli' } });
  const pairAs = async (role: DeviceRole) => PairResponse.parse((await pair(app.auth.createPairingCode(role).code, `${role} device`)).json());
  const call = (token: string | null, method: (typeof PROTECTED)[number]['method'], path: string, body?: unknown) =>
    app.inject({ method, url: url(path), headers: token ? { authorization: `Bearer ${token}` } : {}, ...(body === undefined ? {} : { payload: body as object }) });
  const errorCode = (res: { json(): unknown }) => ApiError.parse(res.json()).error.code;
  return { core, clock, app, pair, pairAs, call, errorCode };
}

describe('public surface', () => {
  it('health returns only ok, version and mode', async () => {
    const { app } = setup();
    const res = await app.inject({ method: 'GET', url: url(ROUTES.health) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, version: '9.9.9', mode: 'live' });
  });

  it('rejects every protected route without a token, with a bad token, and with the token in the query', async () => {
    const { app, call, errorCode, pairAs } = setup();
    const { token } = await pairAs('admin');
    for (const route of PROTECTED) {
      if (route.method === 'GET') expect((await app.inject({ method: 'HEAD', url: url(route.path) })).statusCode, `HEAD ${route.path}`).toBe(401);
      for (const res of [
        await call(null, route.method, route.path, route.body),
        await call('not-a-real-token', route.method, route.path, route.body),
        await call(null, route.method, `${route.path}${route.path.includes('?') ? '&' : '?'}token=${token}`, route.body),
      ]) {
        expect(res.statusCode, `${route.method} ${route.path}`).toBe(401);
        expect(errorCode(res)).toBe('unauthorized');
      }
    }
  });

  it('answers unknown routes and unknown ids with a 404 ApiError', async () => {
    const { app, call, errorCode, pairAs } = setup();
    const { token } = await pairAs('admin');
    expect(errorCode(await app.inject({ method: 'GET', url: '/nope' }))).toBe('not_found');
    for (const res of [
      await call(token, 'GET', ROUTES.task('missing')),
      await call(token, 'POST', ROUTES.taskActions('missing'), { action: 'retry' }),
      await call(token, 'PATCH', ROUTES.repo('missing'), { enabled: true }),
      await call(token, 'GET', `${ROUTES.policy}?repoId=missing`),
    ]) {
      expect(res.statusCode).toBe(404);
      expect(errorCode(res)).toBe('not_found');
    }
  });

  it('restricts CORS to Tauri, localhost dev and configured origins, and answers preflight without a token', async () => {
    const { app } = setup({ allowedOrigins: ['https://ops.example.com'] });
    const allowOrigin = async (origin: string) => (await app.inject({ method: 'GET', url: url(ROUTES.health), headers: { origin } })).headers['access-control-allow-origin'];
    for (const origin of ['tauri://localhost', 'http://tauri.localhost', 'https://tauri.localhost', 'http://localhost:5173', 'https://ops.example.com']) expect(await allowOrigin(origin)).toBe(origin);
    for (const origin of ['https://evil.example', 'http://localhost.evil.example', 'https://ops.example.com.evil.example']) expect(await allowOrigin(origin)).toBeUndefined();

    const preflight = await app.inject({ method: 'OPTIONS', url: url(ROUTES.policy), headers: { origin: 'tauri://localhost', 'access-control-request-method': 'PUT', 'access-control-request-headers': 'authorization,content-type' } });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers['access-control-allow-methods']).toContain('PUT');
  });
});

describe('pairing', () => {
  it('pairs the desktop app on the same computer with the local key, and nobody else', async () => {
    const localKey = 'ab'.repeat(32);
    const { app, pair, errorCode } = setup({ localKey });
    for (const name of ['Desktop', 'Desktop again']) expect(PairResponse.parse((await pair(localKey, name)).json()).device).toMatchObject({ name, role: 'admin' });

    const elsewhere = await app.inject({ method: 'POST', url: url(ROUTES.pair), remoteAddress: '10.0.0.5', payload: { code: localKey, deviceName: 'Laptop', platform: 'cli' } });
    expect([elsewhere.statusCode, errorCode(elsewhere)]).toEqual([403, 'invalid_pairing_code']);
    expect((await pair('cd'.repeat(32))).statusCode).toBe(403);
    // a server that was given no key accepts none
    expect((await setup().pair(localKey)).statusCode).toBe(403);
  });

  it('exchanges a code for a token exactly once and stores only hashes', async () => {
    const { app, core, pair, call } = setup();
    const { code } = app.auth.createPairingCode('operator');
    expect(code).toMatch(/^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);

    const res = await pair(code.toLowerCase().replace('-', ' '), 'Pixel');
    expect(res.statusCode).toBe(200);
    const paired = PairResponse.parse(res.json());
    expect(paired.device).toMatchObject({ name: 'Pixel', platform: 'cli', role: 'operator', current: true });
    expect(Date.parse(paired.device.expiresAt ?? '')).toBe(Date.parse('2026-06-01T00:00:00.000Z') + 90 * DAY);
    expect(Buffer.from(paired.token, 'base64url')).toHaveLength(32);
    expect((await call(paired.token, 'GET', ROUTES.snapshot)).statusCode).toBe(200);

    const stored = JSON.stringify([core.db.prepare('SELECT * FROM devices').all(), core.db.prepare('SELECT * FROM pairing_codes').all()]);
    expect(stored).not.toContain(paired.token);
    expect(stored).not.toContain(code);
    expect(stored).not.toContain(code.replace('-', ''));
    expect(core.audits.map((a) => a.type)).toContain('device.paired');

    const reused = await pair(code);
    expect(reused.statusCode).toBe(403);
    expect(ApiError.parse(reused.json()).error.code).toBe('invalid_pairing_code');
  });

  it('rejects a wrong code and an expired code', async () => {
    const { app, clock, pair } = setup();
    expect((await pair('ABCD-EFGH')).statusCode).toBe(403);
    const { code } = app.auth.createPairingCode('admin');
    clock.now += 10 * 60 * 1000;
    expect((await pair(code)).statusCode).toBe(403);
  });

  it('validates the pairing body', async () => {
    const { pair, app, errorCode } = setup();
    const res = await app.inject({ method: 'POST', url: url(ROUTES.pair), payload: { code: 'ABCD-EFGH', deviceName: '', platform: 'toaster' } });
    expect(res.statusCode).toBe(400);
    expect(errorCode(res)).toBe('invalid_request');
    expect((await pair('x')).statusCode).toBe(400);
  });

  it('rate limits pairing attempts per address', async () => {
    const { pair, errorCode, core } = setup();
    for (let i = 0; i < 10; i++) expect((await pair('WRNG-CODE')).statusCode).toBe(403);
    const limited = await pair('WRNG-CODE');
    expect(limited.statusCode).toBe(429);
    expect(errorCode(limited)).toBe('rate_limited');
    expect(core.audits.filter((a) => a.type === 'auth.failed_burst')).toHaveLength(1);
  });

  it('accepts the demo code only in demo mode on a loopback bind', async () => {
    const demo = setup({ mode: 'demo' });
    for (const name of ['first', 'second']) {
      const paired = PairResponse.parse((await demo.pair(DEMO_PAIRING_CODE, name)).json());
      expect(paired.device.role).toBe('admin');
    }
    expect((await setup({ mode: 'demo', host: '0.0.0.0' }).pair(DEMO_PAIRING_CODE)).statusCode).toBe(403);
    expect((await setup({ mode: 'demo', host: '100.64.0.7' }).pair(DEMO_PAIRING_CODE)).statusCode).toBe(403);
    expect((await setup({ mode: 'live' }).pair(DEMO_PAIRING_CODE)).statusCode).toBe(403);
  });
});

describe('devices and roles', () => {
  it.each(ROLES)('%s gets exactly the routes its role allows, and every answer matches the contract', async (role) => {
    const { call, errorCode, pairAs } = setup();
    const { token } = await pairAs(role);
    for (const route of PROTECTED) {
      const res = await call(token, route.method, route.path, route.body);
      const label = `${role} ${route.method} ${route.path}`;
      if (ROLE_RANK[role] < ROLE_RANK[route.role]) {
        expect(res.statusCode, label).toBe(403);
        expect(errorCode(res)).toBe('forbidden');
      } else {
        expect(res.statusCode, label).toBe(route.status ?? 200);
        if (route.schema) expect(route.schema.safeParse(res.json()).error, label).toBeUndefined();
      }
    }
  });

  it('lets only an admin delete tasks, one at a time or in bulk', async () => {
    const { call, errorCode, pairAs } = setup();
    const operator = await pairAs('operator');
    const admin = await pairAs('admin');
    for (const [path, body] of [[ROUTES.taskActions('t1'), { action: 'delete' }], [ROUTES.tasksBulk, { taskIds: ['t1'], action: { action: 'delete' } }]] as const) {
      const refused = await call(operator.token, 'POST', path, body);
      expect([refused.statusCode, errorCode(refused)], path).toEqual([403, 'forbidden']);
      expect((await call(admin.token, 'POST', path, body)).statusCode, path).toBe(200);
    }
  });

  it('passes authorized actions to the core with the device as actor', async () => {
    const { call, core, pairAs } = setup();
    const operator = await pairAs('operator');
    expect(ServerStatus.parse((await call(operator.token, 'POST', ROUTES.serverPause, { reason: ' deploy freeze ' })).json()).paused).toBe(true);
    await call(operator.token, 'POST', ROUTES.serverResume, {});
    expect(core.pauseCalls).toEqual([
      { paused: true, reason: 'deploy freeze', actorId: operator.device.id },
      { paused: false, reason: null, actorId: operator.device.id },
    ]);
    const admin = await pairAs('admin');
    await call(admin.token, 'POST', ROUTES.backup, {});
    expect(core.backupDirs).toEqual([join('var', 'craftops', 'backups')]);
  });

  it('registers a Claude account: starts the sign-in, passes the code on, and forgets the account when asked', async () => {
    const { call, core, errorCode, pairAs } = setup();
    const { token, device } = await pairAs('admin');
    const bad = await call(token, 'POST', ROUTES.accountSignIn, { email: 'not an address' });
    expect([bad.statusCode, errorCode(bad)]).toEqual([400, 'invalid_request']);

    const started = AgentAccount.parse((await call(token, 'POST', ROUTES.accountSignIn, { email: 'second@example.com' })).json());
    expect(started).toMatchObject({ email: 'second@example.com', state: 'signing_in' });
    expect(started.signInUrl).toMatch(/^https:/);
    expect((await call(token, 'POST', ROUTES.accountCode(started.id), { code: '  abcd#efgh  ' })).statusCode).toBe(204);
    expect(core.accounts!.calls).toEqual([{ email: 'second@example.com' }, { id: started.id, code: 'abcd#efgh' }]);
    expect(core.accounts!.list().find((account) => account.id === started.id)).toMatchObject({ state: 'ready' });

    expect((await call(token, 'DELETE', ROUTES.account(started.id))).statusCode).toBe(204);
    expect(core.accounts!.list().map((account) => account.id)).toEqual(['default', 'account-2', 'codex:default']);
    // another provider's account is asked for by name, and signs in with a code that is typed on its page
    const codex = AgentAccount.parse((await call(token, 'POST', ROUTES.accountSignIn, { provider: 'codex' })).json());
    expect(codex).toMatchObject({ provider: 'codex', state: 'signing_in', signInCode: expect.any(String) });
    expect((await call(token, 'POST', ROUTES.accountSignIn, { provider: 'gemini' })).statusCode).toBe(400);
    expect((await call(token, 'DELETE', ROUTES.account(codex.id))).statusCode).toBe(204);
    expect(core.audits.filter((event) => event.type.startsWith('account.')).map((event) => [event.type, event.actor?.id])).toEqual([['account.sign_in', device.id], ['account.removed', device.id], ['account.sign_in', device.id], ['account.removed', device.id]]);
    // nothing of the sign-in is written to the activity log
    expect(JSON.stringify(core.audits)).not.toMatch(/second@example|abcd/);

    core.accounts = null;
    const none = await call(token, 'POST', ROUTES.accountSignIn, {});
    expect([none.statusCode, errorCode(none)]).toEqual([404, 'not_found']);
  });

  it('revokes a device: its token stops working at once', async () => {
    const { call, core, pairAs } = setup();
    const admin = await pairAs('admin');
    const viewer = await pairAs('viewer');
    const operator = await pairAs('operator');

    expect((await call(viewer.token, 'DELETE', ROUTES.device(operator.device.id))).statusCode).toBe(403);
    expect((await call(admin.token, 'DELETE', ROUTES.device(operator.device.id))).statusCode).toBe(204);
    expect((await call(operator.token, 'GET', ROUTES.snapshot)).statusCode).toBe(401);
    // a device may always remove itself, whatever its role
    expect((await call(viewer.token, 'DELETE', ROUTES.device(viewer.device.id))).statusCode).toBe(204);
    expect((await call(viewer.token, 'GET', ROUTES.snapshot)).statusCode).toBe(401);

    const devices = z.array(Device).parse((await call(admin.token, 'GET', ROUTES.devices)).json());
    expect(devices.map((d) => [d.id, d.current])).toEqual([[admin.device.id, true]]);
    expect(core.audits.filter((a) => a.type === 'device.revoked')).toHaveLength(2);
  });

  it('rejects an expired token', async () => {
    const { call, clock, pairAs } = setup();
    const { token } = await pairAs('admin');
    clock.now += 90 * DAY - 1000;
    expect((await call(token, 'GET', ROUTES.snapshot)).statusCode).toBe(200);
    clock.now += 1000;
    expect((await call(token, 'GET', ROUTES.snapshot)).statusCode).toBe(401);
  });

  it('updates lastSeenAt at most once a minute', async () => {
    const { call, clock, pairAs } = setup();
    const { token } = await pairAs('viewer');
    const lastSeen = async () => z.array(Device).parse((await call(token, 'GET', ROUTES.devices)).json())[0]?.lastSeenAt;
    const first = await lastSeen();
    expect(first).toBe(new Date(clock.now).toISOString());
    clock.now += 59_000;
    expect(await lastSeen()).toBe(first);
    clock.now += 1000;
    expect(await lastSeen()).toBe(new Date(clock.now).toISOString());
  });

  it('stores the push token for the calling device', async () => {
    const { app, call, pairAs } = setup();
    const { token } = await pairAs('viewer');
    expect((await call(token, 'POST', ROUTES.pushToken, { expoPushToken: 'short' })).statusCode).toBe(400);
    expect((await call(token, 'POST', ROUTES.pushToken, { expoPushToken: 'ExponentPushToken[abcdefgh]' })).statusCode).toBe(204);
    expect(app.auth.pushTokens()).toEqual(['ExponentPushToken[abcdefgh]']);
  });

  it('records a burst of failed sign-ins once', async () => {
    const { call, core } = setup();
    for (let i = 0; i < 8; i++) await call('wrong-token', 'GET', ROUTES.snapshot);
    expect(core.audits.filter((a) => a.type === 'auth.failed_burst')).toHaveLength(1);
  });
});

describe('validation and errors', () => {
  it('hands every event filter to the core, type prefix and correlation id included', async () => {
    const { call, core, pairAs } = setup();
    const { token } = await pairAs('viewer');
    const queries: unknown[] = [];
    core.events = (query) => (queries.push(query), []);
    const res = await call(token, 'GET', `${ROUTES.events}?typePrefix=task.&correlationId=delivery-1&level=warn`);
    expect(res.statusCode).toBe(200);
    expect(queries).toEqual([{ typePrefix: 'task.', correlationId: 'delivery-1', level: 'warn', limit: 100 }]);
  });

  it('answers invalid bodies and queries with a 400 ApiError', async () => {
    const { app, call, errorCode, pairAs } = setup();
    const { token } = await pairAs('admin');
    for (const res of [
      await call(token, 'POST', ROUTES.taskActions('t1'), { action: 'explode' }),
      await call(token, 'POST', ROUTES.taskActions('t1'), { action: 'reprioritize', priority: 9 }),
      await call(token, 'POST', ROUTES.taskActions('t1')),
      await call(token, 'POST', ROUTES.tasksBulk, { taskIds: [], action: { action: 'pause' } }),
      await call(token, 'GET', `${ROUTES.events}?limit=9999`),
      await call(token, 'GET', `${ROUTES.usage}?days=abc`),
      await call(token, 'PUT', ROUTES.policy, { repoId: null }),
      await call(token, 'PATCH', ROUTES.repo('r1'), { mode: 'yolo' }),
      await call(token, 'POST', ROUTES.pairingCodes, { role: 'root' }),
      await app.inject({ method: 'POST', url: url(ROUTES.serverPause), headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, payload: '{not json' }),
    ]) {
      expect(res.statusCode, res.body).toBe(400);
      expect(['invalid_request', 'bad_request']).toContain(errorCode(res));
    }
  });

  it('maps a PolicyError to 422 with its issues', async () => {
    const { call, errorCode, pairAs } = setup();
    const { token } = await pairAs('admin');
    const res = await call(token, 'PUT', ROUTES.policy, { yaml: 'invalid' });
    expect(res.statusCode).toBe(422);
    expect(errorCode(res)).toBe('policy_invalid');
    expect(res.json().issues).toEqual([{ path: 'concurrency.global', message: 'must be at least 1' }]);
  });

  it('never leaks internal error details', async () => {
    const { call, pairAs } = setup();
    const { token } = await pairAs('admin');
    const res = await call(token, 'PUT', ROUTES.policy, { yaml: 'crash' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: 'internal', message: 'Internal server error' } });
  });
});

describe('GitHub webhook', () => {
  const secret = 'whsec-test';
  const body = JSON.stringify({ action: 'opened', issue: { number: 3 }, repository: { full_name: 'acme/app' } });
  const sign = (key: string) => `sha256=${createHmac('sha256', key).update(body).digest('hex')}`;
  const deliver = (app: FastifyInstance, signature: string | null, delivery = 'delivery-1') =>
    app.inject({
      method: 'POST',
      url: url(ROUTES.githubWebhook),
      headers: { 'content-type': 'application/json', 'x-github-event': 'issues', 'x-github-delivery': delivery, ...(signature ? { 'x-hub-signature-256': signature } : {}) },
      payload: body,
    });

  it('accepts a signed delivery once and reports a duplicate', async () => {
    const { app } = setup({ webhookSecret: secret });
    const first = await deliver(app, sign(secret));
    expect(first.statusCode).toBe(202);
    expect(first.json()).toEqual({ accepted: true, duplicate: false });
    const again = await deliver(app, sign(secret));
    expect(again.statusCode).toBe(202);
    expect(again.json()).toEqual({ accepted: false, duplicate: true });
  });

  it('rejects a wrong or missing signature', async () => {
    const { app, errorCode } = setup({ webhookSecret: secret });
    for (const res of [await deliver(app, sign('another-secret')), await deliver(app, null), await deliver(app, 'sha256=nonsense')]) {
      expect(res.statusCode).toBe(401);
      expect(errorCode(res)).toBe('bad_signature');
    }
  });

  it('refuses deliveries when no secret is configured', async () => {
    const { app, errorCode } = setup();
    const res = await deliver(app, sign(secret));
    expect(res.statusCode).toBe(503);
    expect(errorCode(res)).toBe('webhooks_not_configured');
  });
});
