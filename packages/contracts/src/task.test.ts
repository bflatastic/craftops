import { describe, expect, it } from 'vitest';
import { resumeSummary } from './task';

const AFTER = ' After that the agents keep taking on every eligible issue and pull request in the enabled repositories, and spend budget, until you pause.';
const repos = [{ id: 'a', enabled: true }, { id: 'b', enabled: true }, { id: 'off', enabled: false }];

describe('resumeSummary', () => {
  it('counts only tasks that would start: not finished, not paused by hand, not waiting for a person, in an enabled repository', () => {
    const tasks = [
      { state: 'discovered', repoId: 'a' },
      { state: 'queued', repoId: 'a' },
      { state: 'waiting_ci', repoId: 'b' },
      { state: 'blocked', repoId: 'b' },
      { state: 'paused', repoId: 'a' },
      { state: 'completed', repoId: 'a' },
      { state: 'queued', repoId: 'off' },
    ] as const;
    expect(resumeSummary(tasks, repos)).toBe(`Work starts or continues on 3 tasks in 2 repositories.${AFTER}`);
    expect(resumeSummary(tasks.slice(1, 2), repos)).toBe(`Work starts or continues on 1 task in 1 repository.${AFTER}`);
  });

  it('says so when nothing is waiting, and when no repository is enabled', () => {
    expect(resumeSummary([], repos)).toBe(`No task is waiting yet.${AFTER}`);
    expect(resumeSummary([{ state: 'queued', repoId: 'off' }], repos.slice(2))).toBe(`No repository is enabled, so nothing starts.${AFTER}`);
  });
});
