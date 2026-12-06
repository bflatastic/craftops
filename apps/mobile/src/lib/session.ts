import { ApiRequestError, createClient, type CraftOpsClient, type RealtimeState, type RunLog } from '@craftops/api-client';
import { Device, type PairResponse } from '@craftops/contracts';
import * as SecureStore from 'expo-secure-store';
import Storage from 'expo-sqlite/kv-store';
import { useCallback, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';

import { announce } from './announce';
import { decodeCache, encodeCache } from './cache';
import { connectionAnnouncement } from './selectors';
import { createStore } from './tiny-store';

/** The device token lives in the Keychain / Keystore only. */
const SESSION_KEY = 'craftops.session';
/** Non-secret local data (expo-sqlite key-value store). */
export const KV = { snapshot: 'craftops.snapshot', notifyPrefs: 'craftops.notify', push: 'craftops.push', inboxSeen: 'craftops.inboxSeen' } as const;
/** A burst of realtime changes becomes one write. */
const CACHE_WRITE_DELAY_MS = 2000;

export interface Session {
  serverUrl: string;
  token: string;
  device: Device;
}

interface Active {
  session: Session;
  client: CraftOpsClient;
  /** write the latest synced snapshot now (app is going to the background) */
  flush: () => void;
  stop: () => void;
}

export const errorMessage = (err: unknown, fallback: string) => (err instanceof Error && err.message ? err.message : fallback);

function start(session: Session): Active {
  const client = createClient({
    baseUrl: session.serverUrl,
    getToken: () => session.token,
    onUnauthorized: () => end('The server no longer accepts this device. Pair it again to continue.'),
  });
  const { realtime } = client;

  // last known state first, so the app opens on data instead of a spinner
  const cached = decodeCache(Storage.getItemSync(KV.snapshot), session.serverUrl);
  if (cached) realtime.hydrate(cached.snapshot, cached.syncedAt);

  let written = cached?.snapshot ?? null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const write = () => {
    timer = null;
    const { snapshot, syncedAt } = realtime.getState();
    if (!snapshot || syncedAt === null || snapshot === written) return;
    written = snapshot;
    void Storage.setItem(KV.snapshot, encodeCache(session.serverUrl, snapshot, syncedAt)).catch(() => {});
  };
  let saidOffline = false;
  const unsubscribe = realtime.subscribe(() => {
    const state = realtime.getState();
    // Announced here, once: the strip that shows it is mounted on every screen. Not while in the background,
    // where the system closes the socket as a matter of course.
    const spoken = AppState.currentState === 'active' ? connectionAnnouncement(state, saidOffline) : null;
    if (spoken) {
      saidOffline = state.status !== 'live';
      announce(spoken);
    }
    // only state the server confirmed is worth keeping
    if (state.status === 'live' && !state.stale && state.snapshot !== written) timer ??= setTimeout(write, CACHE_WRITE_DELAY_MS);
  });
  realtime.connect();

  return {
    session,
    client,
    flush() {
      if (!timer) return;
      clearTimeout(timer);
      write();
    },
    stop() {
      unsubscribe();
      if (timer) clearTimeout(timer);
      realtime.disconnect();
    },
  };
}

function readSession(): Session | null {
  try {
    const raw = SecureStore.getItem(SESSION_KEY);
    if (!raw) return null;
    // this runs while the app is starting: a damaged entry must mean "not paired", never a crash on every launch
    const { serverUrl, token, device } = JSON.parse(raw) as Partial<Session>;
    const parsed = Device.safeParse(device);
    return typeof serverUrl === 'string' && typeof token === 'string' && parsed.success ? { serverUrl, token, device: parsed.data } : null;
  } catch {
    return null;
  }
}

const store = createStore({ paired: false, notice: null as string | null, pushRegistered: Storage.getItemSync(KV.push) === '1' });
// Kept after sign-out so screens that are still unmounting can read their (disconnected) client.
let active: Active | null = null;

function begin(session: Session) {
  active = start(session);
  store.set({ ...store.get(), paired: true, notice: null });
}

function end(notice: string | null) {
  if (store.get().paired) {
    active?.stop();
    void SecureStore.deleteItemAsync(SESSION_KEY).catch(() => {});
    void Storage.multiRemove([KV.snapshot, KV.push]).catch(() => {});
  }
  store.set({ paired: false, notice, pushRegistered: false });
}

const saved = readSession();
if (saved) begin(saved);

// Reconnect as soon as the app is in front again; persist before it can be suspended.
AppState.addEventListener('change', (next) => {
  if (!store.get().paired || !active) return;
  if (next === 'active') active.client.realtime.retryNow();
  else active.flush();
});

/** The paired server. Only call from screens behind the pairing guard. */
export function getActive(): Active {
  if (!active) throw new Error('No paired server');
  return active;
}

/** Stores the token from a successful pairing and connects. Throws when the Keychain refuses the write. */
export function signIn(serverUrl: string, pair: PairResponse) {
  const session: Session = { serverUrl, token: pair.token, device: pair.device };
  SecureStore.setItem(SESSION_KEY, JSON.stringify(session));
  begin(session);
}

/**
 * Revokes this device's token on the server, then forgets it locally.
 * Resolves to the error when the server could not be told: the token is then still valid and nothing is cleared.
 */
export async function signOut(): Promise<string | null> {
  if (!active || !store.get().paired) return null;
  try {
    await active.client.api.revokeDevice(active.session.device.id);
  } catch (err) {
    // 401: the server already dropped this device, which is what we wanted
    if (!(err instanceof ApiRequestError && err.status === 401)) return errorMessage(err, 'The server could not be reached.');
  }
  end(null);
  return null;
}

/** Forget the token on this phone without telling the server (used when it cannot be reached). */
export const forgetDevice = () => end(null);

export function markPushRegistered() {
  Storage.setItemSync(KV.push, '1');
  store.set({ ...store.get(), pushRegistered: true });
}

/** How long a control waits for the store to show what the server already confirmed over HTTP. */
const SETTLE_TIMEOUT_MS = 10_000;

/** Resolves once the realtime store satisfies `done` — at once if it already does, and after a bounded wait regardless. */
export function until(done: (state: RealtimeState) => boolean): Promise<void> {
  const { realtime } = getActive().client;
  return new Promise((resolve) => {
    if (done(realtime.getState())) return resolve();
    const finish = () => {
      clearTimeout(timer);
      unsubscribe();
      resolve();
    };
    const timer = setTimeout(finish, SETTLE_TIMEOUT_MS);
    const unsubscribe = realtime.subscribe(() => done(realtime.getState()) && finish());
  });
}

/** Pull-to-refresh: refetch authoritative state, or retry the connection when offline. Resolves to whether the server is reachable. */
export async function resync(): Promise<boolean> {
  const { realtime } = getActive().client;
  await realtime.refresh();
  // offline, refresh() only starts a reconnect and returns at once: wait (bounded) for that attempt's outcome
  await until((state) => state.status !== 'connecting');
  return realtime.getState().status === 'live';
}

export const usePaired = () => useSyncExternalStore(store.subscribe, () => store.get().paired);
export const useSessionNotice = () => useSyncExternalStore(store.subscribe, () => store.get().notice);
export const usePushRegistered = () => useSyncExternalStore(store.subscribe, () => store.get().pushRegistered);

/**
 * Subscribes to one slice of the realtime store. `select` must return a stable reference for unchanged state
 * (a snapshot slice or a primitive), so a change elsewhere does not re-render the caller.
 */
export function useRealtime<T>(select: (state: RealtimeState) => T): T {
  const { realtime } = getActive().client;
  return useSyncExternalStore(realtime.subscribe, () => select(realtime.getState()));
}

/** What the run working on a task has logged so far, followed live while the caller is mounted. */
export function useRunLog(taskId: string): RunLog | undefined {
  const { realtime } = getActive().client;
  // one function per task: a new one on every render would unsubscribe and subscribe again each time
  const subscribe = useCallback((onChange: () => void) => realtime.subscribeLogs(taskId, onChange), [realtime, taskId]);
  return useSyncExternalStore(subscribe, () => realtime.runLog(taskId));
}
