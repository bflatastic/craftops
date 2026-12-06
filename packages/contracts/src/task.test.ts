import { describe, expect, it } from 'vitest';
import { automaticNote, awaitsStart, enableNote, resumeSummary, taskRef } from './task';

const PICK = ' Nothing else starts until you start it.';
const AUTOMATIC = ' In the 1 repository set to Automatic, the agents keep taking on every eligible issue and pull request, and spend budget, until you pause.';
const pick = { id: 'a', enabled: true, autoStart: false };
const automatic = { id: 'b', enabled: true, autoStart: true };
const off = { id: 'off', enabled: false, autoStart: true };
const started = '2026-01-01T00:00:00Z';

describe('awaitsStart', () => {
  it('holds a task nobody started, only where the user picks the work', () => {
    expect(awaitsStart({ state: 'discovered', startedAt: null }, pick)).toBe(true);
    expect(awaitsStart({ state: 'queued', startedAt: null }, pick)).toBe(true);
    expect(awaitsStart({ state: 'discovered', startedAt: started }, pick)).toBe(false);
    expect(awaitsStart({ state: 'discovered', startedAt: null }, automatic)).toBe(false);
    expect(awaitsStart({ state: 'discovered', startedAt: null }, undefined)).toBe(false);
  });

  it('holds a feature everywhere: one reading lists many, and each is a pull request', () => {
    expect(awaitsStart({ kind: 'feature', state: 'discovered', startedAt: null }, automatic)).toBe(true);
    expect(awaitsStart({ kind: 'feature', state: 'discovered', startedAt: started }, automatic)).toBe(false);
    expect(awaitsStart({ kind: 'roadmap', state: 'discovered', startedAt: null }, automatic)).toBe(false);
  });

  it('names a task by GitHub’s number, or by its own count where GitHub has none', () => {
    expect([taskRef({ kind: 'issue', number: 7 }), taskRef({ kind: 'pr_review', number: 8 }), taskRef({ kind: 'feature', number: 2 }), taskRef({ kind: 'roadmap', number: 1 })]).toEqual(['#7', '#8', 'Feature 2', 'Roadmap 1']);
  });

  it('leaves finished work alone, and work that is resumed or retried instead', () => {
    for (const state of ['completed', 'cancelled', 'paused', 'blocked', 'failed'] as const) expect(awaitsStart({ state, startedAt: null }, pick)).toBe(false);
  });
});

describe('resumeSummary', () => {
  it('counts only tasks that go on: started or in an automatic repository, not finished, not paused by hand, not waiting for a person', () => {
    const tasks = [
      { state: 'discovered', repoId: 'a', startedAt: null },
      { state: 'queued', repoId: 'a', startedAt: started },
      { state: 'discovered', repoId: 'b', startedAt: null },
      { state: 'waiting_ci', repoId: 'b', startedAt: started },
      { state: 'blocked', repoId: 'b', startedAt: started },
      { state: 'paused', repoId: 'a', startedAt: started },
      { state: 'completed', repoId: 'a', startedAt: started },
      { state: 'queued', repoId: 'off', startedAt: started },
    ] as const;
    expect(resumeSummary(tasks, [pick, automatic, off])).toBe(`Work starts or continues on 3 tasks in 2 repositories.${AUTOMATIC}`);
    expect(resumeSummary(tasks, [pick, off])).toBe(`Work starts or continues on 1 task in 1 repository.${PICK}`);
  });

  it('says so when nothing is started, and when no repository is enabled', () => {
    expect(resumeSummary([{ state: 'discovered', repoId: 'a', startedAt: null }], [pick])).toBe(`No started task is waiting.${PICK}`);
    expect(resumeSummary([{ state: 'queued', repoId: 'off', startedAt: started }], [off])).toBe('No repository is enabled, so nothing starts.');
  });
});

describe('what the apps say before a repository may do more', () => {
  it('says whether enabling starts anything', () => {
    expect(enableNote(pick)).toMatch(/^Nothing starts by itself\./);
    expect(enableNote(automatic)).toContain('starts as soon as it is enabled');
  });

  it('counts what would start when a repository is set to work by itself', () => {
    const tasks = [
      { state: 'discovered', repoId: 'a', startedAt: null },
      { state: 'queued', repoId: 'a', startedAt: started },
      { state: 'discovered', repoId: 'b', startedAt: null },
      // a feature goes on waiting to be picked
      { kind: 'feature', state: 'discovered', repoId: 'a', startedAt: null },
    ] as const;
    expect(automaticNote(pick, tasks)).toContain('starting with the 1 task waiting now');
    expect(automaticNote(pick, [])).not.toContain('starting with');
  });
});
