import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import fastify, { type FastifyInstance, type FastifyRequest, type FastifyServerOptions } from 'fastify';
import { z } from 'zod';
import {
  AccountCode,
  AccountSignIn,
  API_PREFIX,
  BulkTaskAction,
  CHAT_IMAGE,
  DeviceRole,
  EventQuery,
  NewTask,
  PairRequest,
  PolicyIssue,
  PolicyUpdate,
  PushRegistration,
  RepoPatch,
  ReferenceApp,
  ROLE_RANK,
  ROUTES,
  SendMessage,
  SendFixes,
  TaskAction,
  type ActionResult,
  type Actor,
  type ApiError,
  type Device,
  type PairResponse,
} from '@craftops/contracts';
import { normalizeWebhook, verifyWebhookSignature } from '@craftops/github';
import { isLoopback } from '../config';
import type { Core } from '../core/types';
import { createAuth, type Auth } from './auth';
import { createPushNotifier } from './push';
import { createRealtime, type RealtimeOptions, type Socket } from './realtime';

const BODY_LIMIT = 1024 * 1024;
/** GitHub caps deliveries at 25 MB; the events this service reads are far smaller. */
const WEBHOOK_BODY_LIMIT = 5 * 1024 * 1024;
const WS_MAX_FRAME = 64 * 1024;
const MINUTE = 60_000;
const API_RATE = { max: 600, timeWindow: MINUTE };
const PAIR_RATE = { max: 10, timeWindow: MINUTE };
/** failed logins from one address within a minute that are worth an audit record */
const FAILED_AUTH_BURST = 5;

const TAURI_ORIGINS = ['tauri://localhost', 'http://tauri.localhost', 'https://tauri.localhost'];
const LOCAL_DEV_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

type Access = 'public' | DeviceRole;

declare module 'fastify' {
  interface FastifyContextConfig {
    /** who may call the route; omitted means any paired device (viewer) */
    access?: Access;
  }
  interface FastifyRequest {
    device: Device | null;
  }
  interface FastifyInstance {
    auth: Auth;
  }
}

export interface ServerOptions {
  mode: 'demo' | 'live';
  version: string;
  /** the bind address: the demo pairing code is honoured only on loopback */
  host: string;
  dataDir: string;
  allowedOrigins?: string[];
  /** pairs the desktop app on this computer without a typed code (see AuthOptions.localKey) */
  localKey?: string;
  /** GitHub webhook secret; without one, deliveries are refused */
  webhookSecret?: string | null;
  tls?: { cert: string | Buffer; key: string | Buffer } | null;
  logger?: boolean;
  now?: () => number;
  /** used for Expo push delivery */
  fetch?: typeof fetch;
  realtime?: Pick<RealtimeOptions, 'authTimeoutMs' | 'revalidateMs'>;
}

export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const STATUS_CODES: Record<number, string> = { 400: 'bad_request', 404: 'not_found', 413: 'payload_too_large', 415: 'unsupported_media_type', 429: 'rate_limited' };
const apiError = (code: string, message: string): ApiError => ({ error: { code, message } });
const notFound = (what: string) => new HttpError(404, 'not_found', `${what} not found`);

// PolicyError lives in ../core, which this layer only knows through the Core interface, so it is recognised by shape
const PolicyIssues = z.array(PolicyIssue).min(1);
const policyIssues = (err: Error) => PolicyIssues.safeParse((err as { issues?: unknown }).issues).data ?? null;

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value ?? {});
  if (result.success) return result.data;
  const message = result.error.issues.map((issue) => `${issue.path.join('.') || 'request'}: ${issue.message}`).join('; ');
  throw new HttpError(400, 'invalid_request', message);
}

/** `ROUTES.task` and friends build concrete paths; this turns one into its `:id` route pattern. */
const pattern = (route: (id: string) => string) => decodeURIComponent(route(':id'));
const found = <T>(value: T | null, what: string): T => {
  if (value === null) throw notFound(what);
  return value;
};
const deviceOf = (req: FastifyRequest): Device => {
  if (!req.device) throw new HttpError(401, 'unauthorized', 'Not paired');
  return req.device;
};
const actorOf = (req: FastifyRequest): Actor => ({ kind: 'user', id: deviceOf(req).id });

const PauseBody = z.object({ reason: z.string().max(200).optional() });
const UsageQuery = z.object({ days: z.coerce.number().int().min(1).max(366).default(30) });
const RepoQuery = z.object({ repoId: z.string().optional() });
const PairingCodeBody = z.object({ role: DeviceRole });
type Id = { Params: { id: string } };
type MessageId = { Params: { id: string; messageId: string } };
/** one message with its files as base64 inside JSON (CHAT_LIMITS.bytes grows by a third), plus the text */
const CHAT_BODY_LIMIT = 36 * 1024 * 1024;
const MESSAGE_ROUTE = decodeURIComponent(ROUTES.taskMessage(':id', ':messageId'));
/** the only types shown in place; every other file is a download, whatever it says it is */

/** The whole client-facing surface: REST under API_PREFIX, the realtime socket, and push. Holds no state beyond devices. */
export function createServer(core: Core, opts: ServerOptions): FastifyInstance {
  const now = opts.now ?? Date.now;
  const auth = createAuth(core.db, { demoCode: opts.mode === 'demo' && isLoopback(opts.host), localKey: opts.localKey, now });

  const failures = new Map<string, { count: number; since: number }>();
  const authFailed = (ip: string) => {
    const at = now();
    if (failures.size > 5000) failures.clear();
    let entry = failures.get(ip);
    if (!entry || at - entry.since > MINUTE) failures.set(ip, (entry = { count: 0, since: at }));
    if (++entry.count === FAILED_AUTH_BURST) {
      core.audit({ type: 'auth.failed_burst', level: 'warn', message: `${FAILED_AUTH_BURST} failed sign-in attempts from ${ip} within a minute`, actor: { kind: 'system', id: 'http' }, data: { ip } });
    }
  };

  const realtime = createRealtime(core, auth, { ...opts.realtime, onAuthFailure: authFailed });

  const app = fastify({
    bodyLimit: BODY_LIMIT,
    https: opts.tls ?? null,
    // the query string is dropped and headers are never serialized, so no token can reach the log
    logger: opts.logger ? { serializers: { req: (req: FastifyRequest) => ({ method: req.method, url: req.url.split('?')[0], remoteAddress: req.ip }) } } : false,
    // one instance type for HTTP and HTTPS: nothing below depends on the transport
  } as FastifyServerOptions) as unknown as FastifyInstance;

  app.decorate('auth', auth);
  app.decorateRequest('device', null);

  const stopPush = createPushNotifier(core, auth, { mode: opts.mode, fetch: opts.fetch, now, onError: (err) => app.log.warn({ err }, 'push notification failed') });
  app.addHook('preClose', async () => {
    stopPush();
    realtime.close();
  });

  app.setNotFoundHandler((_req, reply) => reply.code(404).send(apiError('not_found', 'No such route')));
  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    const issues = policyIssues(err);
    if (issues) return reply.code(422).send({ ...apiError('policy_invalid', err.message), issues });
    const status = err.statusCode ?? 500;
    if (status >= 500 && !(err instanceof HttpError)) {
      // details stay in the server log; the client never sees a stack or an internal message
      req.log.error({ err }, 'request failed');
      return reply.code(500).send(apiError('internal', 'Internal server error'));
    }
    return reply.code(status).send(apiError(err instanceof HttpError ? err.code : (STATUS_CODES[status] ?? 'bad_request'), err.message));
  });

  const origins = new Set([...TAURI_ORIGINS, ...(opts.allowedOrigins ?? [])]);
  app.register(cors, {
    origin: (origin, cb) => cb(null, !!origin && (origins.has(origin) || LOCAL_DEV_ORIGIN.test(origin))),
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    allowedHeaders: ['authorization', 'content-type'],
    maxAge: 600,
  });
  app.register(rateLimit, API_RATE);
  app.register(websocket, { options: { maxPayload: WS_MAX_FRAME } });

  // registered as a plugin so its auth hook runs after the CORS and rate-limit hooks above
  app.register(
    async (api) => {
      const operator = { config: { access: 'operator' } } as const;
      const admin = { config: { access: 'admin' } } as const;
      const open = { config: { access: 'public' } } as const;

      api.addHook('onRequest', async (req) => {
        const access = req.routeOptions.config.access ?? 'viewer';
        if (access === 'public') return;
        const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
        const device = token ? auth.authenticate(token) : null;
        if (!device) {
          // a request with no token is not a sign-in attempt
          if (token) authFailed(req.ip);
          throw new HttpError(401, 'unauthorized', 'Missing, invalid or expired device token');
        }
        if (ROLE_RANK[device.role] < ROLE_RANK[access]) throw new HttpError(403, 'forbidden', `This needs the ${access} role; this device is a ${device.role}`);
        req.device = device;
      });

      /** Deleting removes a task's cost from the usage figures, which the budgets are checked against: that is an admin's call. */
      const adminIfDelete = (req: FastifyRequest, action: TaskAction): TaskAction => {
        if (action.action === 'delete' && ROLE_RANK[deviceOf(req).role] < ROLE_RANK.admin) throw new HttpError(403, 'forbidden', `Deleting a task needs the admin role; this device is paired as ${deviceOf(req).role}`);
        return action;
      };

      /** null/empty = the global policy; an unknown repository is a 404 rather than a silent fallback to global */
      const repoScope = (repoId: string | null | undefined): string | null => {
        if (!repoId) return null;
        if (!core.repos().some((repo) => repo.id === repoId)) throw notFound('Repository');
        return repoId;
      };

      api.get(ROUTES.health, open, () => ({ ok: true, version: opts.version, mode: opts.mode }));

      api.post(ROUTES.pair, { config: { access: 'public', rateLimit: PAIR_RATE } }, (req): PairResponse => {
        const paired = auth.pair(parse(PairRequest, req.body), isLoopback(req.ip));
        if (!paired) {
          authFailed(req.ip);
          // 403, not 401: clients treat 401 as "my stored token is dead"
          throw new HttpError(403, 'invalid_pairing_code', 'That pairing code is not valid. Codes work once and expire after 10 minutes.');
        }
        const { token, device } = paired;
        core.audit({ type: 'device.paired', level: 'info', message: `Device "${device.name}" paired as ${device.role}`, actor: { kind: 'user', id: device.id }, data: { deviceId: device.id, platform: device.platform, role: device.role } });
        return { token, device, server: core.snapshot().server };
      });

      api.get(ROUTES.snapshot, () => core.snapshot());
      api.get(ROUTES.mergedPullRequests, () => core.mergedPullRequests());
      api.post(ROUTES.tasks, { ...operator, bodyLimit: CHAT_BODY_LIMIT }, (req) => core.createTask(parse(NewTask, req.body), actorOf(req), deviceOf(req).name));
      api.get<Id>(pattern(ROUTES.task), (req) => found(core.taskDetail(req.params.id), 'Task'));
      api.post<Id>(pattern(ROUTES.taskActions), operator, (req) => {
        const action = adminIfDelete(req, parse(TaskAction, req.body));
        found(core.taskDetail(req.params.id), 'Task');
        return core.taskAction(req.params.id, action, actorOf(req));
      });
      api.post<Id>(pattern(ROUTES.sendFixes), operator, (req) => core.sendFixes(req.params.id, parse(SendFixes, req.body), actorOf(req)));
      api.post(ROUTES.tasksBulk, operator, (req) => {
        const { taskIds, action } = parse(BulkTaskAction, req.body);
        adminIfDelete(req, action);
        const actor = actorOf(req);
        return [...new Set(taskIds)].map((taskId): ActionResult => {
          try {
            return core.taskAction(taskId, action, actor);
          } catch (err) {
            // every task gets an outcome, even if one of them hits a bug
            req.log.error({ err, taskId }, 'bulk task action failed');
            return { taskId, ok: false, error: 'Internal server error' };
          }
        });
      });

      api.post<Id>(pattern(ROUTES.taskMessages), { ...operator, bodyLimit: CHAT_BODY_LIMIT }, (req) => core.sendMessage(req.params.id, parse(SendMessage, req.body), actorOf(req), deviceOf(req).name));
      api.post<Id>(pattern(ROUTES.taskMessagesNow), operator, (req) => core.sendQueuedNow(req.params.id, actorOf(req)));
      api.delete<MessageId>(MESSAGE_ROUTE, operator, (req) => core.removeMessage(req.params.id, req.params.messageId));
      api.get<{ Params: MessageId['Params'] & { index: string } }>(`${MESSAGE_ROUTE}/attachments/:index`, (req, reply) => {
        const file = found(core.attachment(req.params.id, req.params.messageId, Number(req.params.index)), 'Attachment');
        const inline = CHAT_IMAGE.test(file.mime);
        return reply
          .header('content-type', inline ? file.mime : 'application/octet-stream')
          .header('content-disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.name)}`)
          .header('x-content-type-options', 'nosniff')
          .send(createReadStream(file.path));
      });

      api.get<{ Params: { id: string; runId: string } }>(decodeURIComponent(ROUTES.taskRunLog(':id', ':runId')), (req) => ({ lines: found(core.runLog(req.params.id, req.params.runId), 'Run log') }));

      api.post(ROUTES.serverPause, operator, (req) => core.setPaused(true, parse(PauseBody, req.body).reason?.trim() || null, actorOf(req)));
      api.post(ROUTES.serverResume, operator, (req) => core.setPaused(false, null, actorOf(req)));

      api.get(ROUTES.events, (req) => core.events(parse(EventQuery, req.query)));
      api.get(ROUTES.usage, (req) => core.usage(parse(UsageQuery, req.query).days));

      api.get(ROUTES.policy, (req) => core.policy(repoScope(parse(RepoQuery, req.query).repoId)));
      api.get(ROUTES.policyHistory, (req) => core.policyHistory(repoScope(parse(RepoQuery, req.query).repoId)));
      api.post(ROUTES.policyValidate, (req) => {
        const body = parse(PolicyUpdate, req.body);
        return core.validatePolicy(repoScope(body.repoId), body.yaml);
      });
      api.put(ROUTES.policy, admin, (req) => {
        const body = parse(PolicyUpdate, req.body);
        return core.updatePolicy({ ...body, repoId: repoScope(body.repoId) }, actorOf(req));
      });

      api.get(ROUTES.repos, () => core.repos());
      api.patch<Id>(pattern(ROUTES.repo), admin, (req) => found(core.patchRepo(req.params.id, parse(RepoPatch, req.body), actorOf(req)), 'Repository'));
      api.post(ROUTES.reposSync, admin, (req) => core.syncRepos(actorOf(req)));
      api.post<Id>(pattern(ROUTES.repoRoadmap), operator, (req) => core.readRoadmap(req.params.id, actorOf(req)));
      api.post<Id>(pattern(ROUTES.repoCompare), operator, (req) => core.readRoadmap(req.params.id, actorOf(req), parse(ReferenceApp, req.body)));
      api.get(ROUTES.setupHealth, () => core.setupHealth());

      const accounts = () => found(core.accounts, 'Accounts');
      api.post(ROUTES.accountSignIn, admin, async (req) => {
        const account = found(await accounts().signIn(parse(AccountSignIn, req.body)), 'Account');
        core.audit({ type: 'account.sign_in', level: 'info', message: `${actorOf(req).id} started a Claude sign-in`, actor: actorOf(req) });
        return account;
      });
      api.post<Id>(pattern(ROUTES.accountCode), admin, (req, reply) => {
        found(accounts().submitCode(req.params.id, parse(AccountCode, req.body).code) || null, 'Sign-in');
        return reply.code(204).send();
      });
      api.delete<Id>(pattern(ROUTES.account), admin, async (req, reply) => {
        found((await accounts().remove(req.params.id)) || null, 'Account');
        core.audit({ type: 'account.removed', level: 'info', message: `${actorOf(req).id} removed a Claude account`, actor: actorOf(req) });
        return reply.code(204).send();
      });

      api.get(ROUTES.devices, (req) => auth.devices(deviceOf(req).id));
      api.post(ROUTES.pairingCodes, admin, (req) => {
        const code = auth.createPairingCode(parse(PairingCodeBody, req.body).role);
        core.audit({ type: 'device.pairing_code_created', level: 'info', message: `Pairing code created for a new ${code.role} device`, actor: actorOf(req), data: { role: code.role, expiresAt: code.expiresAt } });
        return code;
      });
      api.delete<Id>(pattern(ROUTES.device), (req, reply) => {
        const me = deviceOf(req);
        if (req.params.id !== me.id && ROLE_RANK[me.role] < ROLE_RANK.admin) throw new HttpError(403, 'forbidden', 'Only an admin can remove another device');
        const removed = found(auth.revoke(req.params.id), 'Device');
        realtime.closeDevice(removed.id);
        core.audit({ type: 'device.revoked', level: 'warn', message: `Device "${removed.name}" was revoked`, actor: { kind: 'user', id: me.id }, data: { deviceId: removed.id, role: removed.role } });
        return reply.code(204).send();
      });
      api.post(ROUTES.pushToken, (req, reply) => {
        auth.setPushToken(deviceOf(req).id, parse(PushRegistration, req.body).expoPushToken);
        return reply.code(204).send();
      });

      api.post(ROUTES.backup, admin, () => core.backup(join(opts.dataDir, 'backups')));

      api.get(ROUTES.ws, { websocket: true, config: { access: 'public' } }, (socket: Socket, req) => {
        realtime.accept(socket, { ip: req.ip, tokenInUrl: /[?&](access_)?token=/i.test(req.url) });
      });

      // its own scope: only this route reads the body as raw bytes
      api.register(async (hooks) => {
        hooks.removeAllContentTypeParsers();
        // the signature covers the exact bytes GitHub sent, so nothing may parse them first
        hooks.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
        hooks.post(ROUTES.githubWebhook, { config: { access: 'public' }, bodyLimit: WEBHOOK_BODY_LIMIT }, (req, reply) => {
          if (!opts.webhookSecret) throw new HttpError(503, 'webhooks_not_configured', 'No GitHub webhook secret is configured on this server');
          const signature = req.headers['x-hub-signature-256'];
          if (!Buffer.isBuffer(req.body) || typeof signature !== 'string' || !verifyWebhookSignature(opts.webhookSecret, req.body, signature)) {
            throw new HttpError(401, 'bad_signature', 'Webhook signature verification failed');
          }
          let payload: unknown;
          try {
            payload = JSON.parse(req.body.toString('utf8'));
          } catch {
            throw new HttpError(400, 'invalid_request', 'Webhook body is not JSON');
          }
          const event = normalizeWebhook(req.headers, payload);
          // accepted: understood and queued now. duplicate: this delivery id was already ingested.
          const accepted = event !== null && core.ingestWebhook(event);
          return reply.code(202).send({ accepted, duplicate: event !== null && !accepted });
        });
      });
    },
    { prefix: API_PREFIX },
  );

  return app;
}
