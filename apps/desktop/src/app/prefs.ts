import { useSyncExternalStore } from 'react';

/** Device-local UI preferences in localStorage (never secrets, never server state). */
const listeners = new Set<() => void>();
// parsed values are cached per raw string so useSyncExternalStore sees a stable reference
const cache = new Map<string, { raw: string | null; value: unknown }>();

export function readPref<T>(key: string, fallback: T): T {
  const raw = localStorage.getItem(key);
  const hit = cache.get(key);
  if (hit && hit.raw === raw) return hit.value as T;
  let value = fallback;
  if (raw !== null) {
    try {
      value = JSON.parse(raw) as T;
    } catch {
      // a corrupt entry behaves like a missing one
    }
  }
  cache.set(key, { raw, value });
  return value;
}

export function writePref<T>(key: string, value: T) {
  localStorage.setItem(key, JSON.stringify(value));
  listeners.forEach((l) => l());
}

const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => void listeners.delete(cb);
};

/** `fallback` must be a module-level constant (it is returned by reference while nothing is stored). */
export function usePref<T>(key: string, fallback: T): [T, (value: T) => void] {
  const value = useSyncExternalStore(subscribe, () => readPref(key, fallback));
  return [value, (next) => writePref(key, next)];
}

export const PREF = {
  /** which task states raise a desktop notification */
  notify: 'craftops.notify',
  taskView: 'craftops.tasks.view',
  savedViews: 'craftops.tasks.saved',
  /** the address a phone reaches the server at, for the pairing QR code */
  phoneAddress: 'craftops.pair.phoneAddress',
  /** when the newest inbox entry this device has shown happened (ms) */
  inboxSeen: 'craftops.inbox.seen',
} as const;

export interface NotifyPrefs {
  ready_for_merge: boolean;
  completed: boolean;
  blocked: boolean;
  failed: boolean;
}
export const DEFAULT_NOTIFY: NotifyPrefs = { ready_for_merge: true, completed: true, blocked: true, failed: true };
/** Preferences saved before a kind existed have no entry for it: it is on, like every default. */
export const withNotifyDefaults = (stored: Partial<NotifyPrefs>): NotifyPrefs => ({ ...DEFAULT_NOTIFY, ...stored });
