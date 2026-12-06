import type { Policy } from '@craftops/contracts';

/** The kinds the server sends (`data.kind`); tied to the policy flags so a new kind fails to compile here. */
export type PushKind = Exclude<keyof Policy['notifications'], 'minIntervalSeconds'>;
export type NotifyPrefs = Record<PushKind, boolean>;

export const PUSH_KINDS: Record<PushKind, { label: string; description: string; interrupts: boolean }> = {
  prReady: { label: 'Ready for merge review', description: 'A pull request passed validation and review and is waiting for you.', interrupts: true },
  blocker: { label: 'Blocked tasks', description: 'A task needs a decision from you.', interrupts: true },
  merged: { label: 'Merged', description: 'A pull request was merged, by CraftOps or by someone on GitHub.', interrupts: true },
  failure: { label: 'Failures', description: 'A task ran out of retries, or a provider sign-in or quota problem.', interrupts: true },
  costThreshold: { label: 'Spending alerts', description: 'Spend crossed the alert threshold of a limit.', interrupts: false },
  health: { label: 'Server and repository health', description: 'Automation paused or resumed, or a repository became unreachable.', interrupts: false },
};
const KINDS = Object.keys(PUSH_KINDS) as PushKind[];

export const DEFAULT_PREFS: NotifyPrefs = { prReady: true, merged: true, blocker: true, failure: true, costThreshold: true, health: true };

/** Tolerant read of the stored preferences: anything missing or malformed falls back to "on". */
export function parsePrefs(raw: string | null): NotifyPrefs {
  let stored: Record<string, unknown> = {};
  try {
    const value: unknown = raw ? JSON.parse(raw) : null;
    if (value && typeof value === 'object') stored = value as Record<string, unknown>;
  } catch {
    // corrupt value: keep the defaults
  }
  return Object.fromEntries(KINDS.map((kind) => [kind, typeof stored[kind] === 'boolean' ? stored[kind] : DEFAULT_PREFS[kind]])) as NotifyPrefs;
}

const record = (data: unknown): Record<string, unknown> => (data && typeof data === 'object' ? (data as Record<string, unknown>) : {});

/**
 * How a notification that arrives while the app is open is presented.
 * A category the user switched off is dropped; only the kinds that need a person interrupt with a banner.
 * An unknown kind is listed quietly rather than dropped, so a newer server is never silenced by an older app.
 */
export function foregroundPresentation(prefs: NotifyPrefs, data: unknown): { banner: boolean; list: boolean } {
  const kind = record(data).kind;
  const known = typeof kind === 'string' && kind in PUSH_KINDS ? (kind as PushKind) : null;
  if (known && !prefs[known]) return { banner: false, list: false };
  return { banner: known ? PUSH_KINDS[known].interrupts : false, list: true };
}

/** The task a notification points at: `data.taskId`, or a `craftops://tasks/<id>` link in `data.url`. */
export function taskIdFromData(data: unknown): string | null {
  const { taskId, url } = record(data);
  if (typeof taskId === 'string' && taskId) return taskId;
  const fromUrl = typeof url === 'string' ? /^craftops:\/\/tasks\/([^/?#]+)/.exec(url)?.[1] : undefined;
  if (!fromUrl) return null;
  try {
    return decodeURIComponent(fromUrl);
  } catch {
    return null;
  }
}
