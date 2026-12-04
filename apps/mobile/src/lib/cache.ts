import { Snapshot } from '@craftops/contracts';

const VERSION = 1;

export interface CachedSnapshot {
  snapshot: Snapshot;
  /** epoch ms of the sync that produced it */
  syncedAt: number;
}

export const encodeCache = (serverUrl: string, snapshot: Snapshot, syncedAt: number) => JSON.stringify({ v: VERSION, serverUrl, syncedAt, snapshot });

/** Null unless the cache is intact, current and from this server: another server's data must never be shown as this one's. */
export function decodeCache(raw: string | null, serverUrl: string): CachedSnapshot | null {
  if (!raw) return null;
  try {
    const data = JSON.parse(raw) as { v?: unknown; serverUrl?: unknown; syncedAt?: unknown; snapshot?: unknown };
    if (data.v !== VERSION || data.serverUrl !== serverUrl || typeof data.syncedAt !== 'number') return null;
    const parsed = Snapshot.safeParse(data.snapshot);
    return parsed.success ? { snapshot: parsed.data, syncedAt: data.syncedAt } : null;
  } catch {
    return null;
  }
}
