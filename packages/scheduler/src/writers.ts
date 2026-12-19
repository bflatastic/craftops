import { isActive, ownWork, type SchedulerInput, type Task } from '@craftops/contracts';

// Include returning scope waiters so they keep their place for exclusive files.
// Leave triage, roadmap research, validation and review in the regular order.
const writer = (t: Task) => t.state === 'revising' || t.state === 'implementing' || t.state === 'planning' ||
  ((t.state === 'queued' || t.state === 'waiting_scope_lock') && ownWork(t) && t.scope.length > 0);

interface Pool {
  weight: number;
  lastStart: number;
  streak: number;
  revisions: number;
  running: number;
  changes: Task[];
  fixes: Task[];
  nextChange?: Generator<Task>;
  changesLeft: number;
}

/** Test each file overlap once as earlier turns are granted. Only defer within
 * the same rank, and always let the oldest change in a group go first. */
function* spread(changes: Task[], rank: Map<Task, number>, overlaps: (t: Task) => boolean) {
  const deferred: Task[] = [];
  let previous: number | undefined;
  for (const t of changes) {
    const current = rank.get(t)!;
    if (current !== previous) {
      yield* deferred;
      deferred.length = 0;
      previous = current;
    } else if (overlaps(t)) {
      deferred.push(t);
      continue;
    }
    yield t;
  }
  yield* deferred;
}

/** Replace only writer turns in the normal dispatch order. Charge a turn only
 * after a real start, so a lock, cooldown or empty queue never wastes a slot. */
export function dispatchFairly(
  input: SchedulerInput,
  ordered: Task[],
  dispatch: (task: Task) => boolean,
  overlaps: (task: Task) => boolean,
) {
  const pools = new Map<string, Pool>();
  const priorities = new Map(input.repos.map(r => [r.id, r.priority]));
  const rank = new Map<Task, number>();
  for (const t of ordered) {
    if (!writer(t)) continue;
    let pool = pools.get(t.repoId);
    if (!pool) {
      const recent = input.writerHistory?.get(t.repoId);
      pool = {
        weight: 2 ** (3 - (priorities.get(t.repoId) ?? 3)),
        lastStart: recent?.lastStart ?? 0, streak: recent?.streak ?? 0,
        revisions: 0, running: 0, changes: [], fixes: [], changesLeft: 0,
      };
      pools.set(t.repoId, pool);
    }
    // One priority step each quarter hour. Started changes normally go first,
    // but an old ready task can eventually overtake even an urgent resumption.
    const since = input.waitingSince?.get(t.id) ?? input.now;
    const age = Math.floor(Math.max(0, input.now - since) / 900_000);
    // A published change gets one aging interval, an approved repair two.
    const published = t.headSha && (t.prNumber !== null || t.kind === 'pr_review');
    const finish = published ? (t.reviewVerdict === 'approve' && t.reviewedSha === t.headSha ? 2 : 1) : 0;
    rank.set(t, t.priority - age - (isActive(t.state) ? 4 : 0) - finish);
    (t.state === 'revising' ? pool.fixes : pool.changes).push(t);
  }
  for (const r of input.activeRuns) {
    const pool = pools.get(r.repoId);
    if (!pool || r.role !== 'implement') continue;
    pool.running++;
    if (r.stage === 'revising') pool.revisions++;
    pool.lastStart = Math.max(pool.lastStart, Date.parse(r.startedAt) || 0);
  }
  for (const pool of pools.values()) {
    // Stable sort preserves the original tie breaks, including lock waiters.
    const byRank = (a: Task, b: Task) => rank.get(a)! - rank.get(b)!;
    pool.changes.sort(byRank);
    pool.fixes.sort(byRank).reverse();
    pool.changesLeft = pool.changes.length;
    pool.nextChange = spread(pool.changes, rank, overlaps);
  }

  function prefer(a: Pool, b: Pool) {
    // Rotate idle repos when there are more queues than slots. Otherwise
    // compare occupied writers per unit of priority (High:Medium = 2:1).
    if (!a.running && !b.running && a.lastStart !== b.lastStart) return a.lastStart < b.lastStart;
    const delta = a.running * b.weight - b.running * a.weight;
    return delta ? delta < 0 : a.weight > b.weight;
  }

  for (const original of ordered) {
    if (!rank.has(original)) {
      dispatch(original);
      continue;
    }
    let chosen: Pool | undefined;
    for (const pool of pools.values()) if (!chosen || prefer(pool, chosen)) chosen = pool;
    const pool = chosen!;
    // Aim for at least one change in three when both queues have work. The
    // streak covers a single free slot turning over across scheduler passes.
    const changeDue = pool.streak >= 2 || pool.revisions >= 2 * (pool.running - pool.revisions + 1);
    const fix = pool.fixes.length > 0 && (!pool.changesLeft || !changeDue);
    const t: Task = fix ? pool.fixes.pop()! : pool.nextChange!.next().value;
    if (!fix) pool.changesLeft--;
    if (dispatch(t)) {
      pool.running++;
      if (fix) pool.revisions++;
      pool.streak = fix ? pool.streak + 1 : 0;
    }
    if (!pool.changesLeft && !pool.fixes.length) pools.delete(t.repoId);
  }
}
