import type { Repo, Task } from '@craftops/contracts';
import { needsYou } from './tasks';

export const hasHealthIssue = (repo: Repo) => repo.health === 'degraded' || repo.health === 'unreachable';

/** One pass over the snapshot. A ready PR has its own column and never counts twice. */
export function repoActivity(repos: readonly Repo[], tasks: readonly Task[], active: ReadonlySet<string>) {
  const rows = repos.filter((r) => r.enabled).map((repo) => ({ repo, running: 0, decisions: 0, ready: 0 }));
  const lookup = new Map(rows.map((row) => [row.repo.id, row]));
  for (const task of tasks) {
    const row = lookup.get(task.repoId);
    if (!row) continue;
    if (active.has(task.id)) row.running++;
    if (task.state === 'ready_for_merge') row.ready++;
    else if (needsYou(task)) row.decisions++;
  }
  return rows.sort((a, b) => Number(hasHealthIssue(b.repo)) - Number(hasHealthIssue(a.repo)) || b.decisions - a.decisions || b.ready - a.ready || b.running - a.running || a.repo.name.localeCompare(b.repo.name));
}
