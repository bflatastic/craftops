import {
  API_PREFIX,
  ROUTES,
  ServerMessage,
  isMergedPullRequest,
  type AccountSignIn,
  type ActionResult,
  type AgentAccount,
  type ActivityEvent,
  type Change,
  type ClientMessage,
  type Device,
  type DeviceRole,
  type EventQuery,
  type NewTask,
  type PairRequest,
  type PairResponse,
  type PairingCode,
  type PolicyDocument,
  type PolicyIssue,
  type PolicyUpdate,
  type PolicyValidation,
  type PolicyVersion,
  type Repo,
  type RepoPatch,
  type ReferenceApp,
  type Run,
  type SendFixes,
  type SendMessage,
  type ServerStatus,
  type SetupHealth,
  type Snapshot,
  type Task,
  type TaskAction,
  type TaskDetail,
  type UsageReport,
} from '@craftops/contracts';

export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** per-field problems, sent with a 422 from PUT /policy */
    readonly issues: PolicyIssue[] = [],
  ) {
    super(message);
    this.name = 'ApiRequestError';
  }
  /** the request never reached the server (offline, DNS, refused) */
  get network() {
    return this.status === 0;
  }
}

/** A rejected result (`ok: false`) is an error, never a silent no-op. */
export function accepted<T extends Pick<ActionResult, 'ok' | 'error'>>(result: T): T {
  if (!result.ok) throw new Error(result.error ?? 'The server refused the action.');
  return result;
}

export interface ClientOptions {
  /** server origin, e.g. http://127.0.0.1:7420 — no trailing path */
  baseUrl: string;
  /** read on every request so a re-pair takes effect immediately */
  getToken: () => string | null;
  fetch?: typeof fetch;
  WebSocket?: typeof WebSocket;
  /** called when the server rejects the token; the app should return to pairing */
  onUnauthorized?: () => void;
}

export type ConnectionStatus = 'idle' | 'connecting' | 'live' | 'offline' | 'unauthorized';

export interface RealtimeState {
  status: ConnectionStatus;
  /** Invalidates merge history on resync or a relevant task batch, independently of agent heartbeats. */
  mergeHistoryRevision?: number;
  /** authoritative state plus applied changes; null until the first sync (or the cached copy when offline) */
  snapshot: Snapshot | null;
  /** epoch ms of the last successful sync with the server */
  syncedAt: number | null;
  /** true when `snapshot` may be out of date: not live, or loaded from a cache */
  stale: boolean;
  /** last connection problem in plain language, null when live */
  error: string | null;
}

const FINISHED_RUNS_KEPT = 200;
const EVENTS_KEPT = 200;
const MAX_BUFFERED_BATCHES = 500;
type ChangeBatch = Extract<ServerMessage, { type: 'change' }>;

/** Snapshots share the same set across agent heartbeats until running task membership changes. */
export function makeRunningTaskSelector() {
  const cache = new WeakMap<Run[], ReadonlySet<string>>();
  const empty: ReadonlySet<string> = new Set();
  let previous = empty;
  return (state: RealtimeState): ReadonlySet<string> => {
    const runs = state.snapshot?.runs;
    if (!runs) return empty;
    const cached = cache.get(runs);
    if (cached) return cached;
    const ids = new Set<string>();
    for (const run of runs) if (run.status === 'running') ids.add(run.taskId);
    if (ids.size !== previous.size || [...ids].some((id) => !previous.has(id))) previous = ids;
    cache.set(runs, previous);
    return previous;
  };
}

const upsert = <T extends { id: string }>(list: T[], item: T): T[] => {
  const i = list.findIndex((x) => x.id === item.id);
  if (i === -1) return [...list, item];
  const next = list.slice();
  next[i] = item;
  return next;
};

// Snapshots put active runs first, so trimming the front would evict the longest-running agents.
function upsertRun(runs: Run[], run: Run): Run[] {
  const next = upsert(runs, run);
  if (run.status === 'running' || next.length <= FINISHED_RUNS_KEPT) return next;
  let finished = 0;
  let oldest = -1;
  let earliest = '';
  for (const [i, r] of next.entries()) {
    if (r.status === 'running') continue;
    finished++;
    const end = r.endedAt ?? r.heartbeatAt;
    if (oldest === -1 || end < earliest) {
      oldest = i;
      earliest = end;
    }
  }
  if (finished > FINISHED_RUNS_KEPT) next.splice(oldest, 1);
  return next;
}

/** Pure reducer: exported for tests and for clients that keep their own store. */
export function applyChanges(snapshot: Snapshot, seq: number, changes: Change[]): Snapshot {
  return reduceBatch(snapshot, seq, changes).snapshot;
}

function reduceBatch(snapshot: Snapshot, seq: number, changes: Change[], revision = 0) {
  const next = { ...snapshot, seq };
  let mergesChanged = false;
  for (const c of changes) {
    switch (c.entity) {
      case 'task': {
        const current = next.tasks.find((t) => t.id === c.data.id);
        // a late duplicate must never roll a task back
        if (!current || current.version <= c.data.version) {
          next.tasks = upsert(next.tasks, c.data);
          if (isMergedPullRequest(c.data) || (current && isMergedPullRequest(current))) mergesChanged = true;
        }
        break;
      }
      case 'task_deleted':
        // The deleted PR may be older than the finished tasks carried by the snapshot.
        mergesChanged = true;
        next.tasks = next.tasks.filter((t) => t.id !== c.data.id);
        next.runs = next.runs.filter((r) => r.taskId !== c.data.id);
        next.recentEvents = next.recentEvents.filter((e) => e.taskId !== c.data.id);
        break;
      case 'run':
        next.runs = upsertRun(next.runs, c.data);
        break;
      case 'repo':
        next.repos = upsert(next.repos, c.data);
        break;
      case 'server':
        next.server = c.data;
        break;
      case 'usage':
        next.usage = c.data;
        break;
      case 'accounts':
        next.accounts = c.data;
        break;
      case 'event':
        next.recentEvents = [c.data, ...next.recentEvents].slice(0, EVENTS_KEPT);
        break;
    }
  }
  return { snapshot: next, mergeHistoryRevision: revision + Number(mergesChanged) };
}

export function createClient(opts: ClientOptions) {
  const doFetch = opts.fetch ?? globalThis.fetch.bind(globalThis);
  const WS = opts.WebSocket ?? globalThis.WebSocket;
  const base = opts.baseUrl.replace(/\/+$/, '') + API_PREFIX;
  const bearer = (token: string | null): Record<string, string> => (token ? { authorization: `Bearer ${token}` } : {});

  /** The authenticated call itself: `request` reads JSON from it, `attachment` the bytes. Throws for every answer that is not ok. */
  async function call(method: string, path: string, body?: unknown, query?: Record<string, unknown>): Promise<Response> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    const token = opts.getToken();
    let res: Response;
    try {
      res = await doFetch(base + path + (qs.size ? `?${qs}` : ''), {
        method,
        headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...bearer(token) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      throw new ApiRequestError(0, 'network', err instanceof Error ? err.message : 'Network request failed');
    }
    if (!res.ok) {
      const json = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string }; issues?: PolicyIssue[] } | null;
      if (res.status === 401 && token) opts.onUnauthorized?.();
      throw new ApiRequestError(res.status, json?.error?.code ?? 'error', json?.error?.message ?? `Request failed (${res.status})`, json?.issues);
    }
    return res;
  }
  async function request<T>(method: string, path: string, body?: unknown, query?: Record<string, unknown>): Promise<T> {
    const res = await call(method, path, body, query);
    return (res.status === 204 ? undefined : await res.json().catch(() => null)) as T;
  }

  const api = {
    health: () => request<{ ok: boolean; version: string; mode: 'demo' | 'live' }>('GET', ROUTES.health),
    pair: (body: PairRequest) => request<PairResponse>('POST', ROUTES.pair, body),
    snapshot: () => request<Snapshot>('GET', ROUTES.snapshot),
    mergedPullRequests: () => request<Task[]>('GET', ROUTES.mergedPullRequests),
    task: (id: string) => request<TaskDetail>('GET', ROUTES.task(id)),
    createTask: (task: NewTask) => request<ActionResult>('POST', ROUTES.tasks, task),
    taskAction: (id: string, action: TaskAction) => request<ActionResult>('POST', ROUTES.taskActions(id), action),
    sendFixes: (id: string, input: SendFixes) => request<ActionResult>('POST', ROUTES.sendFixes(id), input),
    sendMessage: (id: string, message: SendMessage) => request<ActionResult>('POST', ROUTES.taskMessages(id), message),
    /** stops the run in progress so the waiting messages are read at once */
    sendQueuedNow: (id: string) => request<ActionResult>('POST', ROUTES.taskMessagesNow(id), {}),
    removeMessage: (id: string, messageId: string) => request<ActionResult>('DELETE', ROUTES.taskMessage(id, messageId)),
    /** what a finished run logged, as the lines `runSteps` reads */
    runLog: (id: string, runId: string) => request<{ lines: string[] }>('GET', ROUTES.taskRunLog(id, runId)).then((log) => log.lines),
    /** the bytes of a file attached to a message */
    attachment: (id: string, messageId: string, index: number) => call('GET', ROUTES.taskAttachment(id, messageId, index)).then((res) => res.blob()),
    /** the same file as an address plus the header that allows reading it, for an image view that loads addresses itself */
    attachmentSource: (id: string, messageId: string, index: number) => ({ uri: base + ROUTES.taskAttachment(id, messageId, index), headers: bearer(opts.getToken()) }),
    bulkAction: (taskIds: string[], action: TaskAction) => request<ActionResult[]>('POST', ROUTES.tasksBulk, { taskIds, action }),
    pause: (reason?: string) => request<ServerStatus>('POST', ROUTES.serverPause, { reason }),
    resume: () => request<ServerStatus>('POST', ROUTES.serverResume, {}),
    events: (query: Partial<EventQuery> = {}) => request<ActivityEvent[]>('GET', ROUTES.events, undefined, query),
    usage: (days = 30) => request<UsageReport>('GET', ROUTES.usage, undefined, { days }),
    policy: (repoId: string | null = null) => request<PolicyDocument>('GET', ROUTES.policy, undefined, { repoId }),
    validatePolicy: (repoId: string | null, yaml: string) => request<PolicyValidation>('POST', ROUTES.policyValidate, { repoId, yaml }),
    updatePolicy: (input: PolicyUpdate) => request<PolicyDocument>('PUT', ROUTES.policy, input),
    policyHistory: (repoId: string | null = null) => request<PolicyVersion[]>('GET', ROUTES.policyHistory, undefined, { repoId }),
    repos: () => request<Repo[]>('GET', ROUTES.repos),
    patchRepo: (id: string, patch: RepoPatch) => request<Repo>('PATCH', ROUTES.repo(id), patch),
    syncRepos: () => request<Repo[]>('POST', ROUTES.reposSync, {}),
    readRoadmap: (repoId: string) => request<ActionResult>('POST', ROUTES.repoRoadmap(repoId), {}),
    compareReference: (repoId: string, reference: ReferenceApp) => request<ActionResult>('POST', ROUTES.repoCompare(repoId), reference),
    setupHealth: () => request<SetupHealth>('GET', ROUTES.setupHealth),
    signInAccount: (input: AccountSignIn = {}) => request<AgentAccount>('POST', ROUTES.accountSignIn, input),
    submitAccountCode: (id: string, code: string) => request<void>('POST', ROUTES.accountCode(id), { code }),
    removeAccount: (id: string) => request<void>('DELETE', ROUTES.account(id)),
    devices: () => request<Device[]>('GET', ROUTES.devices),
    createPairingCode: (role: DeviceRole) => request<PairingCode>('POST', ROUTES.pairingCodes, { role }),
    revokeDevice: (id: string) => request<void>('DELETE', ROUTES.device(id)),
    registerPushToken: (expoPushToken: string) => request<void>('POST', ROUTES.pushToken, { expoPushToken }),
    backup: () => request<{ path: string; bytes: number }>('POST', ROUTES.backup, {}),
  };

  /* ───────────── realtime store (useSyncExternalStore-compatible) ───────────── */

  let state: RealtimeState = { status: 'idle', snapshot: null, syncedAt: null, stale: true, error: null };
  const listeners = new Set<() => void>();
  const logListeners = new Map<string, Set<LogListener>>();
  /** What the run working on each followed task has logged so far. An entry is replaced, never changed, so it can be a store snapshot. */
  const runLogs = new Map<string, RunLog>();
  let socket: WebSocket | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  let wanted = false;
  /** false while the snapshot came from a local cache: its seq cannot be replayed from */
  let canReplay = false;
  let sync: { pending: ChangeBatch[]; done: Promise<void> } | null = null;

  const set = (patch: Partial<RealtimeState>) => {
    state = { ...state, ...patch };
    listeners.forEach((l) => l());
  };
  const send = (msg: ClientMessage) => {
    if (socket?.readyState === 1) socket.send(JSON.stringify(msg));
  };

  // Share one request per connection. Publish the snapshot and any newer changes together,
  // so a slow HTTP response cannot roll back rows that have already arrived over the socket.
  function resync(ws: WebSocket, first?: ChangeBatch): Promise<void> {
    if (sync) return sync.done;
    const pending = first ? [first] : [];
    const done = loadSnapshot(ws, pending);
    sync = { pending, done };
    return done;
  }

  async function loadSnapshot(ws: WebSocket, pending: ChangeBatch[]): Promise<void> {
    try {
      let snapshot = await api.snapshot();
      if (socket !== ws || !wanted) return;
      sync = null;
      for (const batch of pending) {
        if (batch.seq <= snapshot.seq) continue;
        // A gap during the fetch needs one newer snapshot, never a partial replay.
        if (batch.seq !== snapshot.seq + 1) return resync(ws);
        snapshot = applyChanges(snapshot, batch.seq, batch.changes);
      }
      canReplay = true;
      set({ snapshot, mergeHistoryRevision: (state.mergeHistoryRevision ?? 0) + 1, syncedAt: Date.now(), status: 'live', stale: false, error: null });
    } catch (err) {
      if (socket !== ws || !wanted) return;
      sync = null;
      // the socket is up but the snapshot failed: drop it so the normal backoff path retries both
      set({ stale: true, error: err instanceof Error ? err.message : 'Sync failed' });
      ws.close();
    }
  }

  function scheduleReconnect() {
    if (!wanted || retry) return;
    // exponential backoff with jitter, capped at 30s
    const delay = Math.min(30_000, 500 * 2 ** attempt++) * (0.5 + Math.random() / 2);
    retry = setTimeout(() => {
      retry = null;
      open();
    }, delay);
  }

  function open() {
    const token = opts.getToken();
    if (!wanted || socket) return;
    if (!token) return set({ status: 'unauthorized', stale: true, error: 'Not paired with a server' });
    set({ status: state.status === 'live' ? 'live' : 'connecting' });
    const ws = new WS(base.replace(/^http/, 'ws') + ROUTES.ws);
    socket = ws;
    // the token travels in the first frame, never in the URL
    ws.onopen = () => send({ type: 'auth', token, lastSeq: canReplay && state.snapshot ? state.snapshot.seq : null });
    ws.onmessage = (ev) => {
      if (socket !== ws || !wanted) return;
      const parsed = ServerMessage.safeParse(JSON.parse(String(ev.data)));
      if (!parsed.success) return;
      const msg = parsed.data;
      if (msg.type === 'ready') {
        attempt = 0;
        for (const taskId of logListeners.keys()) send({ type: 'subscribe_logs', taskId });
        if (msg.resync || !state.snapshot) void resync(ws);
        else set({ status: 'live', stale: false, error: null, syncedAt: Date.now() });
      } else if (msg.type === 'change') {
        if (sync) {
          // Bound memory on a stalled connection. A dropped prefix is handled by the gap check.
          if (sync.pending.length >= MAX_BUFFERED_BATCHES) sync.pending.length = 0;
          sync.pending.push(msg);
          return;
        }
        const snap = state.snapshot;
        if (!snap || msg.seq <= snap.seq) return;
        // a gap means we missed a batch: discard and reload authoritative state
        if (msg.seq !== snap.seq + 1) return void resync(ws, msg);
        set({ ...reduceBatch(snap, msg.seq, msg.changes, state.mergeHistoryRevision), syncedAt: Date.now() });
      } else if (msg.type === 'log') {
        const listening = logListeners.get(msg.taskId);
        if (!listening) return;
        const kept = runLogs.get(msg.taskId);
        // a replay is the whole run so far, and another run starts over
        const lines = msg.replay || kept?.runId !== msg.runId ? msg.lines : [...kept.lines, ...msg.lines].slice(-RUN_LOG_LINES);
        runLogs.set(msg.taskId, { runId: msg.runId, lines });
        listening.forEach((l) => l(msg.lines, msg.replay === true));
      } else if (msg.type === 'error' && msg.code === 'unauthorized') {
        wanted = false;
        set({ status: 'unauthorized', stale: true, error: msg.message });
        opts.onUnauthorized?.();
      }
    };
    ws.onclose = () => {
      if (socket !== ws) return;
      socket = null;
      sync = null;
      if (state.status !== 'unauthorized') set({ status: wanted ? 'offline' : 'idle', stale: true, error: wanted ? 'Connection lost — retrying' : null });
      scheduleReconnect();
    };
    ws.onerror = () => ws.close();
  }

  const realtime = {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** Show a locally cached snapshot (marked stale) until the server answers. */
    hydrate(snapshot: Snapshot, syncedAt: number) {
      if (!state.snapshot) set({ snapshot, syncedAt, stale: true });
    },
    connect() {
      wanted = true;
      attempt = 0;
      open();
    },
    disconnect() {
      wanted = false;
      if (retry) clearTimeout(retry);
      retry = null;
      socket?.close();
      socket = null;
      sync = null;
      set({ status: 'idle', stale: true });
    },
    /** Manual refresh (pull-to-refresh): refetch the snapshot when connected, otherwise retry the connection now. */
    async refresh() {
      if (socket?.readyState === 1) await resync(socket);
      else realtime.retryNow();
    },
    /** What the run working on a task has logged so far, while `subscribeLogs` follows that task. The same object until it changes. */
    runLog: (taskId: string): RunLog | undefined => runLogs.get(taskId),
    /** Reconnect immediately (app foregrounded, network came back). */
    retryNow() {
      if (!wanted || socket) return;
      if (retry) clearTimeout(retry);
      retry = null;
      attempt = 0;
      open();
    },
    /**
     * Live sanitized log lines for one task. Returns the unsubscribe function. `replay`: the lines are everything the
     * working run has logged so far, sent once after subscribing (and after a reconnect), not lines that are new.
     */
    subscribeLogs(taskId: string, listener: LogListener) {
      let set_ = logListeners.get(taskId);
      if (!set_) {
        logListeners.set(taskId, (set_ = new Set()));
        send({ type: 'subscribe_logs', taskId });
      }
      set_.add(listener);
      return () => {
        set_.delete(listener);
        if (set_.size === 0) {
          logListeners.delete(taskId);
          runLogs.delete(taskId);
          send({ type: 'unsubscribe_logs', taskId });
        }
      };
    },
  };

  return { api, realtime };
}

export type CraftOpsClient = ReturnType<typeof createClient>;
export interface RunLog {
  runId: string;
  lines: readonly string[];
}
type LogListener = (lines: string[], replay: boolean) => void;
/** as many lines as the server keeps of a run */
const RUN_LOG_LINES = 500;
