import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TASK_STATES } from '@craftops/contracts';
import { accountName, accountStatus, limitTone, limitUsed, planName, STATE_META, themes, toCss, type ThemeColors } from './index';

describe('subscription accounts', () => {
  it('words an account by the first thing that is true of it', () => {
    const account = { state: 'ready', outUntil: null, active: false } as const;
    expect(accountStatus({ ...account, state: 'signing_in', active: true })).toEqual({ label: 'Signing in', tone: 'info' });
    expect(accountStatus({ ...account, state: 'signed_out', outUntil: '2026-12-07T10:00:00Z' })).toEqual({ label: 'Signed out', tone: 'warning' });
    expect(accountStatus({ ...account, outUntil: '2026-12-07T10:00:00Z', active: true })).toMatchObject({ label: expect.stringMatching(/^Out until \d/), tone: 'warning' });
    expect(accountStatus({ ...account, active: true })).toEqual({ label: 'In use', tone: 'success' });
    expect(accountStatus(account)).toEqual({ label: 'Standing by', tone: 'neutral' });
    const claude = { provider: 'claude' as const, email: null };
    expect([accountName({ ...claude, id: 'default' }), accountName({ ...claude, id: 'account-1' }), accountName({ ...claude, id: 'default', email: 'a@example.com' })]).toEqual(['Claude Code on this computer', 'New account', 'a@example.com']);
    // every provider has an account of the computer's own, under an id that says whose it is
    expect([accountName({ id: 'codex:default', provider: 'codex', email: null }), accountName({ id: 'codex:account-1', provider: 'codex', email: null })]).toEqual(['Codex on this computer', 'New account']);
  });

  it('shows a limit as a rounded share with its reset, colored like the spend meters', () => {
    expect(limitUsed({ label: 'Week', percent: 71.6, resetsAt: null })).toBe('72%');
    expect(limitUsed({ label: 'Week', percent: 5, resetsAt: '2026-12-12T03:00:00Z' })).toMatch(/^5% · resets \S+/);
    expect(['max', 'max_20x', 'Claude Ultra'].map(planName)).toEqual(['Max', 'Max 20x', 'Claude Ultra']);
    expect([0, 79.9, 80, 99.9, 100, 140].map(limitTone)).toEqual(['accent', 'accent', 'warning', 'warning', 'danger', 'danger']);
  });
});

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
