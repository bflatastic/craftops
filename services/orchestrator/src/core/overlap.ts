import { awaitsStart, ownWork, taskRef } from '@craftops/contracts';
import type { Repo, SchedulerInput, Task, WorkspacePort } from '@craftops/contracts';
import type { Store } from './store';

const MERGE_WINDOW_MS = 60_000;
const PROBE_WINDOW_MS = 6_000;
const prOf = (t: Task) => ownWork(t) ? t.prNumber : t.number;

/** No Git I/O inside the scheduler transaction. Results are consumed on a later tick and
 * only by the exact heads that were compared. Null = unavailable, undefined = still checking. */
function previews(workspace: WorkspacePort) {
  const cache = new Map<string, { paths: string[] | null; expires: number }>();
  const running = new Set<string>();
  return (repo: Repo, left: string, right: string, now: number) => {
    if (!workspace.predictConflicts) return null;
    const key = JSON.stringify([repo.id, ...[left, right].sort()]);
    const hit = cache.get(key);
    if (hit && hit.expires > now) return hit.paths;
    if (running.has(key) || running.size >= 2) return undefined;
    running.add(key);
    void workspace.predictConflicts(repo, left, right).catch(() => null).then((paths) => {
      running.delete(key);
      cache.delete(key);
      if (cache.size >= 512) cache.delete(cache.keys().next().value!);
      cache.set(key, { paths, expires: now + (paths === null ? 30_000 : 30 * 60_000) });
    });
    return undefined;
  };
}

/** Only a lower-ranked repair yields. A waiting task never holds up another one.
 * Persist the first wait per head so restarts and changes of peer cannot renew it. */
export function createRepairQueue(store: Store, workspace: WorkspacePort) {
  const preview = previews(workspace);
  return (input: SchedulerInput): Map<string, string> => {
    const waits = new Map<string, string>();
    if (input.paused) return waits;
    const repos = new Map(input.repos.filter((r) => r.enabled).map((r) => [r.id, r]));
    const busy = new Set(input.activeRuns.map((r) => r.taskId));
    const rank = (t: Task) => {
      const repo = repos.get(t.repoId);
      if (!repo || !t.headSha || !t.baseRef || awaitsStart(t, repo) || (input.taskNotBefore[t.id] ?? 0) > input.now) return -1;
      const { publishing } = input.policies[t.repoId] ?? input.globalPolicy;
      const automatic = ownWork(t) ? publishing.autoMerge : publishing.autoMergeReviewedPrs;
      if (t.state === 'waiting_ci' || t.state === 'ready_for_merge') {
        return automatic && prOf(t) !== null && t.reviewVerdict === 'approve' && t.reviewedSha === t.headSha && t.validatedSha === t.headSha
          && store.note.get('merge_refused', t.id) !== t.headSha && store.note.get('conflict', t.id) !== t.headSha ? 0 : -1;
      }
      if (t.state === 'validating' || t.state === 'reviewing') return automatic && repo.mode === 'draft_pr' ? 1 : -1;
      const repair = (t.state === 'queued' || t.state === 'implementing') && ownWork(t) && store.note.get('conflict', t.id) === t.headSha;
      if (t.state !== 'revising' && !repair) return -1;
      if (busy.has(t.id) || input.runNow?.includes(t.id)) return 2;
      return prOf(t) !== null ? 3 : 4;
    };
    const ordered = input.tasks.map((task) => ({ task, order: rank(task) })).filter((p) => p.order >= 0)
      .sort((a, b) => a.order - b.order || a.task.createdAt.localeCompare(b.task.createdAt) || a.task.id.localeCompare(b.task.id));
    const paths = new Map<string, string[]>();
    const files = (task: Task) => {
      if (!paths.has(task.id)) paths.set(task.id, store.changedPaths(task));
      return paths.get(task.id)!;
    };
    for (const entry of ordered) {
      if (entry.order < 3) continue;
      const { task } = entry;
      const [head, since] = (store.note.get('repair_window', task.id) ?? '').split(':');
      const start = head === task.headSha ? Number(since) : input.now;
      const until = start + MERGE_WINDOW_MS;
      if (input.now >= until) continue;
      const mine = new Set(files(task));
      if (!mine.size) continue;
      let sampled = 0;
      for (const peer of ordered) {
        if (peer === entry || sampled >= 4) break;
        const other = peer.task;
        if (waits.has(other.id) || other.repoId !== task.repoId || other.baseRef !== task.baseRef || other.headSha === task.headSha) continue;
        const pr = prOf(other);
        if (pr !== null && pr === prOf(task)) continue;
        const path = files(other).find((p) => mine.has(p));
        if (!path) continue;
        sampled++;
        const conflicts = preview(repos.get(task.repoId)!, task.headSha!, other.headSha!, input.now);
        if (conflicts?.length === 0) continue;
        const fallback = peer.order === 0 && store.note.get('conflict', task.id) === task.headSha;
        const checking = conflicts === undefined && input.now < start + PROBE_WINDOW_MS;
        if (!conflicts && !checking && !fallback) continue;
        if (head !== task.headSha) store.note.set('repair_window', task.id, `${task.headSha}:${start}`);
        const label = pr === null ? taskRef(other) : `PR #${pr}`;
        const reason = checking ? `Checking overlap with ${label}` : conflicts ? `Waiting for ${label} to go first` : `${label} may merge first`;
        const by = new Date(checking ? start + PROBE_WINDOW_MS : until).toISOString().slice(11, 19);
        const status = checking ? 'Check ends' : 'Repair eligible';
        waits.set(task.id, `${reason} on ${(conflicts?.[0] ?? path).slice(0, 160)}. ${status} by ${by} UTC.`);
        break;
      }
    }
    return waits;
  };
}
