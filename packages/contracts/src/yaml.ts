/**
 * Minimal YAML writer for the Rules editors of the apps (plain data only: maps, lists, strings, numbers, booleans, null).
 * There is deliberately no parser in the apps: the server validates and returns the effective policy.
 */
type Json = Record<string, unknown>;

export const isMap = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const isCollection = (value: unknown): value is Json | unknown[] => (Array.isArray(value) ? value.length > 0 : isMap(value) && Object.keys(value).length > 0);

// anything outside this conservative shape is double-quoted; JSON string syntax is valid YAML
const PLAIN = /^[A-Za-z_][A-Za-z0-9_./-]*$/;
const RESERVED = /^(true|false|null|yes|no|on|off|y|n)$/i;

function scalar(value: unknown): string {
  if (typeof value === 'string') return PLAIN.test(value) && !RESERVED.test(value) ? value : JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
  if (typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return '[]';
  if (isMap(value)) return '{}';
  return 'null';
}

function lines(value: Json | unknown[], pad: string): string[] {
  const deeper = `${pad}  `;
  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      if (!isCollection(item)) return [`${pad}- ${scalar(item)}`];
      // "- key: value": the first child line carries the dash in place of its indent
      const [first = '', ...rest] = lines(item, deeper);
      return [`${pad}- ${first.slice(deeper.length)}`, ...rest];
    });
  }
  return Object.entries(value)
    .filter(([, v]) => v !== undefined)
    .flatMap(([key, v]) => (isCollection(v) ? [`${pad}${scalar(key)}:`, ...lines(v, deeper)] : [`${pad}${scalar(key)}: ${scalar(v)}`]));
}

export function toYaml(value: unknown): string {
  return `${isCollection(value) ? lines(value, '').join('\n') : scalar(value)}\n`;
}

/**
 * The part of `value` that differs from `base`, or undefined when nothing does. Mirrors the server's override
 * merge (maps merge key by key, everything else is replaced), so `merge(base, changedFrom(value, base))` is `value`.
 */
// shortcut: a key removed from a map cannot be expressed in an override (the merge would bring it back); edit the YAML by hand for that
export function changedFrom(value: unknown, base: unknown): unknown {
  if (isMap(value) && isMap(base)) {
    const out: Json = {};
    for (const [key, v] of Object.entries(value)) {
      const changed = changedFrom(v, base[key]);
      if (changed !== undefined) out[key] = changed;
    }
    return Object.keys(out).length ? out : undefined;
  }
  return JSON.stringify(value) === JSON.stringify(base) ? undefined : value;
}
