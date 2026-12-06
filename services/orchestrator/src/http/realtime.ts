import { ClientMessage, type ServerMessage } from '@craftops/contracts';
import type { Core } from '../core/types';
import type { Auth } from './auth';

const AUTH_TIMEOUT_MS = 5000;
const REVALIDATE_MS = 60_000;
const LOG_FLUSH_MS = 100;
/** log lines held per client while it is slow; older lines are dropped first */
const LOG_BUFFER_LINES = 2000;
/** above this the socket is busy: hold logs back instead of queueing more */
const LOG_HOLD_BYTES = 256 * 1024;
/** changes cannot be dropped (seq gap), so a client this far behind is closed and resyncs on reconnect */
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const MAX_LOG_SUBSCRIPTIONS = 100;
const OPEN = 1;

/** Close codes (4000-4999 are application-defined). */
export const WS_CLOSE = { unauthorized: 4401, authTimeout: 4408, goingAway: 1001 } as const;

/** The part of a `ws` socket used here (its type package is not installed). */
export interface Socket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  on(event: 'message', listener: (data: Buffer) => void): void;
  on(event: 'close' | 'error', listener: () => void): void;
}

interface Client {
  socket: Socket;
  /** null until the auth frame is accepted */
  deviceId: string | null;
  logTasks: Set<string>;
  /** `replay`: everything the run logged before the client subscribed, see `ServerMessage` */
  logs: Array<{ taskId: string; runId: string; lines: string[]; replay?: true }>;
  logLines: number;
}

export interface RealtimeOptions {
  authTimeoutMs?: number;
  /** how often open sockets are checked against the device table */
  revalidateMs?: number;
  onAuthFailure?: (ip: string) => void;
}

/** One core subscription fanned out to every authenticated socket, so all clients see the same batches in the same order. */
export function createRealtime(core: Core, auth: Auth, opts: RealtimeOptions = {}) {
  const clients = new Set<Client>();
  let seq = core.snapshot().seq;
  let flushTimer: NodeJS.Timeout | null = null;

  const sendFrame = (client: Client, frame: string) => {
    if (client.socket.readyState !== OPEN) return;
    if (client.socket.bufferedAmount > MAX_BUFFERED_BYTES) return client.socket.terminate();
    client.socket.send(frame);
  };
  const send = (client: Client, message: ServerMessage) => sendFrame(client, JSON.stringify(message));
  const reject = (client: Client, message: string) => {
    send(client, { type: 'error', code: 'unauthorized', message });
    client.socket.close(WS_CLOSE.unauthorized, 'unauthorized');
  };

  const offChange = core.onChange((batch) => {
    seq = batch.seq;
    const frame = JSON.stringify({ type: 'change', seq: batch.seq, changes: batch.changes } satisfies ServerMessage);
    for (const client of clients) if (client.deviceId) sendFrame(client, frame);
  });

  // catches what no request tells this process about: a token expiring, or a device revoked from the CLI
  const revalidate = setInterval(() => {
    for (const client of clients) if (client.deviceId && !auth.isActive(client.deviceId)) reject(client, 'This device was revoked or its token expired');
  }, opts.revalidateMs ?? REVALIDATE_MS);
  revalidate.unref();

  const flushLogs = () => {
    flushTimer = null;
    for (const client of clients) {
      if (!client.logs.length) continue;
      if (client.socket.bufferedAmount > LOG_HOLD_BYTES) {
        flushTimer ??= setTimeout(flushLogs, LOG_FLUSH_MS);
        continue;
      }
      let open: Extract<ServerMessage, { type: 'log' }> | null = null;
      for (const entry of client.logs) {
        if (!client.logTasks.has(entry.taskId)) continue;
        if (open && open.taskId === entry.taskId && open.runId === entry.runId && !entry.replay) open.lines = open.lines.concat(entry.lines);
        else {
          if (open) send(client, open);
          open = { type: 'log', taskId: entry.taskId, runId: entry.runId, lines: entry.lines, ...(entry.replay && { replay: true }) };
        }
      }
      if (open) send(client, open);
      client.logs = [];
      client.logLines = 0;
    }
  };

  const offLog = core.onLog((taskId, runId, lines) => {
    for (const client of clients) {
      if (!client.logTasks.has(taskId)) continue;
      client.logs.push({ taskId, runId, lines });
      client.logLines += lines.length;
      while (client.logLines > LOG_BUFFER_LINES && client.logs.length > 1) client.logLines -= client.logs.shift()!.lines.length;
      flushTimer ??= setTimeout(flushLogs, LOG_FLUSH_MS);
    }
  });

  /** A client that starts to follow a task whose run is already working first gets what that run has logged so far. */
  function replayLog(client: Client, taskId: string): void {
    const live = core.liveLog(taskId);
    if (!live) return;
    // lines of this task that still wait to be sent are part of what is replayed
    client.logs = client.logs.filter((entry) => entry.taskId !== taskId);
    client.logs.push({ taskId, ...live, replay: true });
    client.logLines = client.logs.reduce((sum, entry) => sum + entry.lines.length, 0);
    flushTimer ??= setTimeout(flushLogs, LOG_FLUSH_MS);
  }

  function authenticate(client: Client, message: ClientMessage | null, ip: string): boolean {
    const device = message?.type === 'auth' ? auth.authenticate(message.token) : null;
    if (message?.type !== 'auth' || !device) {
      if (message?.type === 'auth') opts.onAuthFailure?.(ip);
      reject(client, message?.type === 'auth' ? 'Invalid, expired or revoked device token' : 'The first frame must be an auth message');
      return false;
    }
    client.deviceId = device.id;
    // synchronous from here to the end, so no batch can slip between the replay and live forwarding
    const { lastSeq } = message;
    const missed = lastSeq === null || lastSeq > seq ? null : core.changesSince(lastSeq);
    if (lastSeq === null || !missed) send(client, { type: 'ready', seq, resync: true });
    else {
      // seq is the client's own position; the replayed batches that follow bring it up to date
      send(client, { type: 'ready', seq: lastSeq, resync: false });
      for (const batch of missed) send(client, { type: 'change', seq: batch.seq, changes: batch.changes });
    }
    return true;
  }

  return {
    /** Takes over a freshly upgraded socket. The token is only ever read from the first frame. */
    accept(socket: Socket, request: { ip: string; tokenInUrl: boolean }) {
      const client: Client = { socket, deviceId: null, logTasks: new Set(), logs: [], logLines: 0 };
      clients.add(client);
      const authTimer = setTimeout(() => socket.close(WS_CLOSE.authTimeout, 'auth timeout'), opts.authTimeoutMs ?? AUTH_TIMEOUT_MS);
      socket.on('close', () => {
        clearTimeout(authTimer);
        clients.delete(client);
      });
      socket.on('error', () => socket.close());
      if (request.tokenInUrl) return reject(client, 'Send the device token in the auth frame, never in the URL');

      socket.on('message', (data) => {
        // frames that arrive after a rejection, while the close handshake is in flight, get no second try
        if (socket.readyState !== OPEN) return;
        let message: ClientMessage | null = null;
        try {
          message = ClientMessage.parse(JSON.parse(data.toString()));
        } catch {
          // handled below: null means "not a valid frame"
        }
        if (!client.deviceId) {
          if (authenticate(client, message, request.ip)) clearTimeout(authTimer);
          return;
        }
        switch (message?.type) {
          case 'ping':
            return send(client, { type: 'pong' });
          case 'subscribe_logs':
            if (client.logTasks.size >= MAX_LOG_SUBSCRIPTIONS) return send(client, { type: 'error', code: 'rate_limited', message: 'Too many log subscriptions on this connection' });
            client.logTasks.add(message.taskId);
            return replayLog(client, message.taskId);
          case 'unsubscribe_logs':
            return void client.logTasks.delete(message.taskId);
          default:
            return send(client, { type: 'error', code: 'bad_message', message: 'Unrecognized message' });
        }
      });
    },

    /** Revocation: the device's sockets are told why and closed at once. */
    closeDevice(deviceId: string) {
      for (const client of clients) if (client.deviceId === deviceId) reject(client, 'This device was revoked');
    },

    close() {
      offChange();
      offLog();
      clearInterval(revalidate);
      if (flushTimer) clearTimeout(flushTimer);
      for (const client of clients) client.socket.close(WS_CLOSE.goingAway, 'server shutting down');
    },
  };
}

export type Realtime = ReturnType<typeof createRealtime>;
