import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TASK_STATES } from '@craftops/contracts';
import { STATE_META, themes, toCss, type ThemeColors } from './index';

const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};

describe.each(Object.entries(themes))('%s theme', (_name, c: ThemeColors) => {
  const surfaces = [c.bg, c.surface, c.surfaceRaised, c.surfaceActive];
  it('body and muted text meet WCAG AA (4.5:1) on every surface', () => {
    for (const s of surfaces) for (const t of [c.text, c.textMuted]) expect(contrast(t, s), `${t} on ${s}`).toBeGreaterThanOrEqual(4.5);
  });
  it('status and accent colors meet AA as text on base surfaces and on their own tint', () => {
    for (const [fg, tint] of [[c.accentText, c.accentSubtle], [c.success, c.successSubtle], [c.warning, c.warningSubtle], [c.danger, c.dangerSubtle], [c.info, c.infoSubtle]] as const)
      for (const s of [c.bg, c.surface, tint]) expect(contrast(fg, s), `${fg} on ${s}`).toBeGreaterThanOrEqual(4.5);
  });
  it('accent fill, focus ring and faint text meet 3:1 / 4.5:1 where required', () => {
    expect(contrast(c.onAccent, c.accent)).toBeGreaterThanOrEqual(4.5);
    for (const s of surfaces) for (const ui of [c.focusRing, c.accent]) expect(contrast(ui, s), `${ui} on ${s}`).toBeGreaterThanOrEqual(3);
    for (const s of [c.bg, c.surface]) expect(contrast(c.textFaint, s)).toBeGreaterThanOrEqual(3);
  });
});

it('every task state has presentation metadata', () => {
  expect(Object.keys(STATE_META).sort()).toEqual([...TASK_STATES].sort());
});

it('tokens.css is in sync with the TypeScript source', () => {
  expect(readFileSync(new URL('../tokens.css', import.meta.url), 'utf8')).toBe(toCss());
});
