import Storage from 'expo-sqlite/kv-store';
import { useSyncExternalStore } from 'react';

import { KV } from './session';
import { createStore } from './tiny-store';

/** When the newest inbox entry this device has shown happened (ms). */
const seen = createStore(Number(Storage.getItemSync(KV.inboxSeen)) || 0);

export const inboxSeen = seen.get;
export const useInboxSeen = () => useSyncExternalStore(seen.subscribe, seen.get);
export function markInboxSeen(at: number) {
  if (!(at > seen.get())) return;
  seen.set(at);
  void Storage.setItem(KV.inboxSeen, String(at)).catch(() => {});
}
