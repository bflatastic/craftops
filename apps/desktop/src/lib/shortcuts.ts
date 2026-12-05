/** Global keyboard shortcuts as data: one table drives the handler and the `?` sheet. */
export interface Shortcut {
  /** `mod+k`, `mod+shift+p`, a single key (`/`, `?`, `Escape`) or a two-key chord (`g t`) */
  keys: string;
  action: string;
  label: string;
}

export interface KeyLike {
  key: string;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  target?: unknown;
}

const CHORD_MS = 1200;

/** Typing in a field must never trigger a single-key shortcut. */
export function isEditable(target: unknown): boolean {
  const el = target as { tagName?: string; isContentEditable?: boolean } | null;
  return !!el && (el.isContentEditable === true || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName ?? ''));
}

/**
 * Returns a function that maps key events to action ids (or null). Stateful only for chords: after the first key of
 * a chord the next key completes it within CHORD_MS, otherwise the chord is dropped.
 */
export function createShortcutHandler(shortcuts: readonly Shortcut[], now: () => number = Date.now) {
  const direct = new Map<string, string>();
  const chords = new Map<string, Map<string, string>>();
  for (const s of shortcuts) {
    const [first, second] = s.keys.split(' ') as [string, string | undefined];
    if (second) chords.set(first, (chords.get(first) ?? new Map<string, string>()).set(second, s.action));
    else direct.set(first, s.action);
  }
  let chord: { key: string; at: number } | null = null;

  return (e: KeyLike): string | null => {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && !e.altKey) return direct.get(`mod+${e.shiftKey ? 'shift+' : ''}${e.key.toLowerCase()}`) ?? null;
    if (e.altKey) return null;
    // Escape still closes things from inside a field; nothing else fires while typing
    if (isEditable(e.target)) return e.key === 'Escape' ? (direct.get('Escape') ?? null) : null;

    const pending = chord;
    chord = null;
    if (pending && now() - pending.at <= CHORD_MS) {
      const action = chords.get(pending.key)?.get(e.key);
      if (action) return action;
    }
    if (chords.has(e.key)) {
      chord = { key: e.key, at: now() };
      return null;
    }
    return direct.get(e.key) ?? null;
  };
}
