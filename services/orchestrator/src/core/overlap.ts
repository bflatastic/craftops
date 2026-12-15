import { ownWork } from '@craftops/contracts';
import type { SchedulerInput, Task } from '@craftops/contracts';
import type { Store } from './store';

/** Give the next CI poll a chance to land an overlapping PR before repairing an already
 * conflicted branch. This is a scheduling preference, never a lock on development. */
const MERGE_WINDOW_MS = 60_000;

export function pendingMerges(store: Store, input: SchedulerInput): Map<string, string> {
  const waits = new Map<string, string>();
  if (input.paused) return waits;
  const finishing = input.tasks.filter((t) => {
    if (t.state !== 'waiting_ci' && t.state !== 'ready_for_merge') return false;
    if (!t.headSha || t.reviewVerdict !== 'approve' || t.reviewedSha !== t.headSha || t.validatedSha !== t.headSha) return false;
    const { publishing } = input.policies[t.repoId] ?? input.globalPolicy;
    const automatic = ownWork(t) ? publishing.autoMerge : publishing.autoMergeReviewedPrs;
    return automatic && store.note.get('merge_refused', t.id) !== t.headSha && store.note.get('conflict', t.id) !== t.headSha;
  });
  if (!finishing.length) return waits;
  const paths = new Map<string, string[]>();
  const files = (task: Task) => {
    if (!paths.has(task.id)) paths.set(task.id, store.changedPaths(task));
    return paths.get(task.id)!;
  };
  for (const task of input.tasks) {
    if ((task.state !== 'revising' && task.state !== 'queued') || !task.headSha || input.runNow?.includes(task.id)) continue;
    if (input.activeRuns.some((r) => r.taskId === task.id) || (input.taskNotBefore[task.id] ?? 0) > input.now) continue;
    if (store.note.get('conflict', task.id) !== task.headSha) continue;
    // Use the immutable transition, never updatedAt. New candidates or messages cannot extend the wait.
    const transition = store.events({ taskId: task.id, type: 'task.transition', limit: 1 })[0];
    if (!transition?.data.conflictsWith || transition.data.sha !== task.headSha || (task.kind === 'pr_review' && task.state !== 'revising')) continue;
    const until = Date.parse(transition.ts) + MERGE_WINDOW_MS;
    if (input.now >= until) continue;
    const mine = new Set(files(task));
    if (!mine.size) continue;
    for (const other of finishing) {
      if (other.repoId !== task.repoId || other.baseRef !== task.baseRef) continue;
      const pr = ownWork(other) ? other.prNumber : other.number;
      if (pr === null || pr === (ownWork(task) ? task.prNumber : task.number)) continue;
      const path = files(other).find((p) => mine.has(p));
      if (!path) continue;
      waits.set(task.id, `PR #${pr} may merge first on ${path.slice(0, 160)}. Starting conflict repair by ${new Date(until).toISOString().slice(11, 19)} UTC if a slot is available.`);
      break;
    }
  }
  return waits;
}
