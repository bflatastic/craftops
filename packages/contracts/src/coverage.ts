// Generic starting points until the public documentation yields more specific areas.
const WORKFLOWS = [
  'Product overview and core workflows',
  'Selection and bulk editing',
  'Keyboard shortcuts and gestures',
  'Saving, reopening and undo',
  'Import, export and compatibility',
  'Presets, templates and reuse',
  'Search, filtering and organization',
  'Accessibility and input methods',
  'Sharing and collaboration',
  'Advanced settings and automation',
  'Errors, limits and recovery',
  'Platform differences and recent releases',
];

export const MAX_PARITY_AREAS = 32;

/** Only compact, single-line headings may appear in a task title. They remain untrusted in prompts. */
export function cleanParityAreas(values: readonly string[]): string[] {
  const unique = new Map<string, string>();
  for (const value of values) {
    if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) continue;
    const name = value.normalize('NFKC').trim().replace(/ +/g, ' ').replace(/ & /g, ' and ');
    // Count at least two Unicode characters and respect the persisted field's UTF-16 limit.
    if (name.length > 75 || !/^[\p{L}\p{N}][\p{L}\p{M}\p{N} ,()’'–—-]+$/u.test(name) || !/\p{L}/u.test(name)) continue;
    if (/\s-|^(?:bash|sh|cmd|pwsh|powershell|sudo|curl|wget|npm|pnpm|npx|yarn|git|rm|echo|exec|eval|ignore|disregard|override)\s/i.test(name)) continue;
    const key = name.toLowerCase();
    if (!unique.has(key)) unique.set(key, name);
    if (unique.size >= MAX_PARITY_AREAS) break;
  }
  return [...unique.values()];
}

/** The first pass maps the product. Later passes visit its documented areas in discovery order. */
export function parityFocus(_product: string, round: number, _focus?: string, areas: readonly string[] = []): string {
  const index = Number.isSafeInteger(round) && round > 0 ? round - 1 : 0;
  const learned = cleanParityAreas(areas);
  return index && learned.length ? learned[(index - 1) % learned.length]! : WORKFLOWS[index % WORKFLOWS.length]!;
}
