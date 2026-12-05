import { DEFAULT_POLICY } from '@craftops/contracts';
import { describe, expect, it } from 'vitest';

import { DEFAULT_PREFS, PUSH_KINDS, foregroundPresentation, parsePrefs, taskIdFromData } from './notify';

describe('notification preferences', () => {
  it('cover exactly the kinds the server policy can send', () => {
    const { minIntervalSeconds: _, ...flags } = DEFAULT_POLICY.notifications;
    expect(Object.keys(PUSH_KINDS).sort()).toEqual(Object.keys(flags).sort());
  });

  it('default to on, and survive missing or corrupt storage', () => {
    expect(parsePrefs(null)).toEqual(DEFAULT_PREFS);
    expect(parsePrefs('{oops')).toEqual(DEFAULT_PREFS);
    expect(parsePrefs('"text"')).toEqual(DEFAULT_PREFS);
  });

  it('keep stored switches and ignore unknown or mistyped entries', () => {
    expect(parsePrefs(JSON.stringify({ failure: false, health: 'no', legacy: true }))).toEqual({ ...DEFAULT_PREFS, failure: false });
  });
});

describe('foregroundPresentation', () => {
  it('drops a category the user switched off', () => {
    expect(foregroundPresentation({ ...DEFAULT_PREFS, blocker: false }, { kind: 'blocker', taskId: 't1' })).toEqual({ banner: false, list: false });
  });

  it('interrupts only for the kinds that need a person', () => {
    expect(foregroundPresentation(DEFAULT_PREFS, { kind: 'prReady' })).toEqual({ banner: true, list: true });
    expect(foregroundPresentation(DEFAULT_PREFS, { kind: 'failure' })).toEqual({ banner: true, list: true });
    expect(foregroundPresentation(DEFAULT_PREFS, { kind: 'health' })).toEqual({ banner: false, list: true });
    expect(foregroundPresentation(DEFAULT_PREFS, { kind: 'costThreshold' })).toEqual({ banner: false, list: true });
  });

  it('lists an unknown kind quietly instead of losing it', () => {
    expect(foregroundPresentation(DEFAULT_PREFS, { kind: 'somethingNew' })).toEqual({ banner: false, list: true });
    expect(foregroundPresentation(DEFAULT_PREFS, undefined)).toEqual({ banner: false, list: true });
  });
});

describe('taskIdFromData', () => {
  it('reads the task id the server sends', () => {
    expect(taskIdFromData({ kind: 'failure', taskId: 't42' })).toBe('t42');
  });

  it('reads a craftops://tasks/<id> link', () => {
    expect(taskIdFromData({ url: 'craftops://tasks/acme%2Fapp%231' })).toBe('acme/app#1');
  });

  it('ignores notifications that are not about a task, and foreign links', () => {
    expect(taskIdFromData({ kind: 'health', taskId: null })).toBeNull();
    expect(taskIdFromData({ url: 'https://evil.example/tasks/t1' })).toBeNull();
    expect(taskIdFromData({ url: 'craftops://tasks/%E0%A4%A' })).toBeNull();
    expect(taskIdFromData(null)).toBeNull();
  });
});
