import { ACTIVE_STATES, AI_ROLES, BUILD_WAIT, HARD_RULES, HELD_REASON, awaitsStart, canTransition, isActive, ownWork, taskRef } from '@craftops/contracts';
import type { AgentRole, Policy, SchedulerDecision, SchedulerInput, ScopeLock, Task, TaskState } from '@craftops/contracts';
import { dispatchFairly } from './writers';
import { routeModel } from './routing';
export { routeModel } from './routing';

/** An empty path ("./", ".") is the repository root, so it locks everything. */
const normalise = (p: string) => p.replaceAll('\\', '/').replace(/^(\.\/)+|^\.$/, '').replace(/\/+$/, '') || '*';
const covers = (prefix: string, path: string) => prefix === '*' || prefix === path || path.startsWith(`${prefix}/`);

export function scopesOverlap(a: string[], b: string[]): boolean {
  const other = b.map(normalise);
  return a.map(normalise).some((x) => other.some((y) => covers(x, y) || covers(y, x)));
}

/**
 * The part of a scope a task holds alone, so that others wait for it: all of it where tasks wait for each other's files,
 * and only the shared files of `paths.coarseLock` where they work side by side (`concurrency.shareFiles`).
 */
export const heldAlone = (scope: string[], { concurrency, paths }: Pick<Policy, 'concurrency' | 'paths'>): string[] =>
  concurrency.shareFiles ? scope.filter((p) => paths.coarseLock.includes(p)) : scope;

/**
 * Disk space a run may need for its checkout and build output. Another run starts only while this much is free for
 * each one that is running, and for itself: side by side, builds fill a drive quickly.
 */
export const DISK_PER_RUN_BYTES = 5 * 1024 ** 3;
/** true when the drive has no room for one more run next to `running` others; unknown free space holds nothing back */
export const diskIsLow = (freeBytes: number | null | undefined, running: number): freeBytes is number => freeBytes != null && freeBytes < DISK_PER_RUN_BYTES * (running + 1);
const wholeGb = (bytes: number) => `${Math.floor(bytes / 1024 ** 3)} GB`;

export const backoffMs = (attempt: number, baseSeconds: number, maxSeconds: number): number =>
  Math.min(baseSeconds * 2 ** (Math.max(1, attempt) - 1), maxSeconds) * 1000;

/** States the scheduler acts on. Everything else waits for GitHub, a human or a running worker. */
const MANAGED: ReadonlySet<TaskState> = new Set(['discovered', 'triaged', 'queued', 'waiting_dependency', 'waiting_scope_lock', 'rate_limited', ...ACTIVE_STATES]);
const DEAD_DEPENDENCY: readonly TaskState[] = ['cancelled', 'closed', 'superseded', 'failed'];
const STAGE_ROLE: Partial<Record<TaskState, AgentRole>> = { planning: 'implement', implementing: 'implement', revising: 'implement', validating: 'validate', reviewing: 'review' };

const NO_MODEL = { provider: 'none', model: null, reasoningEffort: undefined, routingReason: undefined, wait: undefined } as const;

const isAi = (role: AgentRole) => (AI_ROLES as readonly AgentRole[]).includes(role);
const usd = (n: number) => `$${n.toFixed(2)}`;
const label = (t: Task) => `${taskRef(t)} "${t.title}"`;
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Live conflict history is optional so offline scheduling stays deterministic. */
export const planDispatch = (input: SchedulerInput, conflictPaths?: ReadonlyMap<string, ReadonlySet<string>>): SchedulerDecision[] => {
  if (input.paused) return [];
  const { now, tasks, globalPolicy, spend } = input;
  const { budgets, concurrency } = globalPolicy;
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const repos = new Map(input.repos.map((r) => [r.id, r]));
  const inFlight = new Set(input.activeRuns.map((r) => r.taskId));
  const policyOf = (t: Task) => input.policies[t.repoId] ?? globalPolicy;

  // Slots in use, including the ones handed out earlier in this pass.
  const used = new Map<string, number>();
  const count = (key: string) => used.get(key) ?? 0;
  const slotKeys = (role: AgentRole, repoId: string, provider: string) => {
    if (!isAi(role)) return ['validation'];
    const keys = ['ai', `repo:${repoId}`, `provider:${provider}`];
    if (role !== 'review') keys.push('background', `background:${repoId}`);
    if (role === 'implement') keys.push('writers', `writers:${repoId}`, `writersByProvider:${provider}`);
    return keys;
  };
  const take = (keys: string[]) => keys.forEach((key) => used.set(key, count(key) + 1));
  for (const run of input.activeRuns) take(slotKeys(run.role, run.repoId, run.provider));
  const full = (what: string, key: string, limit: number) => (count(key) >= limit ? `Waiting for a free ${what} (${count(key)} of ${limit} in use)` : null);
  // Large live pools need room to finish work even when every writer wants a build.
  // Allow one extra writer per two builds for reading, editing and preparing tests.
  const capacity = input.buildCapacity;
  const queuedBuilds = new Map<string, number>();
  for (const run of input.activeRuns) {
    if (run.role === 'implement' && run.lastActivity === BUILD_WAIT)
      queuedBuilds.set(run.repoId, (queuedBuilds.get(run.repoId) ?? 0) + 1);
  }
  function pressure(t: Task, role: AgentRole, provider: string) {
    if (role === 'review' || capacity === undefined) return null;
    // Codex has no pre-command build queue. Reserve a build slot at dispatch.
    if (role === 'implement' && provider === 'codex') {
      const wait = full('Codex writer within build capacity', 'writersByProvider:codex', capacity);
      if (wait) return wait;
    }
    if (concurrency.global < 8) return null;
    const perRepo = policyOf(t).concurrency.perRepo;
    // Drain a congested build queue before admitting more fresh changes.
    if (role === 'implement' && t.state === 'queued' && !t.headSha && (queuedBuilds.get(t.repoId) ?? 0) >= 2) {
      const wait = full('writer while builds drain', `writers:${t.repoId}`, Math.max(1, capacity));
      if (wait) return wait;
    }
    return full('agent slot outside the two review slots', 'background', concurrency.global - 2)
      ?? (perRepo >= 4 ? full('agent slot outside the repository review slot', `background:${t.repoId}`, perRepo - 1) : null)
      ?? (role === 'implement' ? full('writing agent within build capacity', 'writers', Math.ceil(capacity * 1.5) + (provider === 'claude' ? input.extraWriters ?? 0 : 0)) : null);
  }

  // Held locks plus the scope granted earlier in this pass.
  const locks: ScopeLock[] = [...input.locks];
  const reserve = (t: Task, paths: string[]) => {
    if (paths.length) locks.push({ taskId: t.id, repoId: t.repoId, paths });
  };
  const missingLocks = (t: Task) => {
    const mine = heldAlone(t.scope, policyOf(t));
    if (!mine.length) return mine;
    const held = locks.filter((l) => l.taskId === t.id && l.repoId === t.repoId).flatMap((l) => l.paths.map(normalise));
    if (!held.length) return mine;
    return mine.filter((path) => {
      const target = normalise(path);
      return !held.some((prefix) => covers(prefix, target));
    });
  };
  const scopeBlockers = (t: Task, mine = missingLocks(t)) => {
    if (!mine.length) return [];
    return [...new Set(locks.filter((l) => l.taskId !== t.id && l.repoId === t.repoId && scopesOverlap(mine, l.paths)).map((l) => l.taskId))];
  };
  const names = (ids: string[]) => ids.map((id) => { const t = byId.get(id); return t ? label(t) : id; }).join(', ');
  // lower priority first, then the newer task: the one that gives way when two tasks wait on each other
  const yieldsTo = (a: Task, b: Task) => (b.priority - a.priority || compare(b.createdAt, a.createdAt) || compare(b.id, a.id)) < 0;

  const budgetReason =
    spend.todayUsd >= budgets.dailyUsd ? `Daily budget reached (${usd(spend.todayUsd)} of ${usd(budgets.dailyUsd)})`
    : spend.monthUsd >= budgets.monthlyUsd ? `Monthly budget reached (${usd(spend.monthUsd)} of ${usd(budgets.monthlyUsd)})`
    : null;

  const move = (t: Task, to: TaskState, reason: string, blockedByTaskIds?: string[]): SchedulerDecision | null =>
    canTransition(t.state, to) ? { type: 'move', taskId: t.id, to, reason, ...(blockedByTaskIds && { blockedByTaskIds }) } : null;
  const explain = (t: Task, reason: string): SchedulerDecision | null => (reason === t.stateReason ? null : { type: 'explain', taskId: t.id, reason });

  const out = (provider: string) => (input.providerBackoffUntil[provider] ?? 0) > now;
  let codexBackground = input.activeRuns.filter(r => r.provider === 'codex' && r.role !== 'review').length;

  const start = (t: Task, stage: TaskState, role: AgentRole, lockPaths: string[]): SchedulerDecision | null => {
    const policy = policyOf(t);
    const model = role === 'validate' ? NO_MODEL : routeModel(input, policy, t, role, codexBackground);
    const { provider, reasoningEffort, routingReason } = model;
    const running = count('ai') + count('validation');
    if (diskIsLow(input.freeDiskBytes, running)) return explain(t, `Waiting for disk space (${wholeGb(input.freeDiskBytes)} free, ${wholeGb(DISK_PER_RUN_BYTES * (running + 1))} needed to start another run)`);
    let blocked: string | null;
    if (role === 'validate') blocked = full('validation slot', 'validation', concurrency.validation);
    else {
      const repo = repos.get(t.repoId);
      const backoff = (input.providerBackoffUntil[provider] ?? 0) - now;
      const providerLimit = policy.concurrency.perProvider[provider];
      blocked =
        budgetReason ??
        model.wait ??
        (backoff > 0 ? `${provider} is rate limited for another ${Math.ceil(backoff / 60_000)} min` : null) ??
        (count('ai') >= HARD_RULES.maxConcurrentAgents ? `All ${HARD_RULES.maxConcurrentAgents} agent slots are in use` : null) ??
        // Run now may skip configured limits below the hard ceiling.
        (input.runNow?.includes(t.id)
          ? null
          : (full('agent slot', 'ai', concurrency.global) ??
            full(`agent slot in ${repo?.owner}/${repo?.name}`, `repo:${t.repoId}`, policy.concurrency.perRepo) ??
            (providerLimit === undefined ? null : full(`${provider} slot`, `provider:${provider}`, providerLimit)) ??
            pressure(t, role, provider)));
    }
    if (blocked) return explain(t, blocked);
    if (role === 'implement' && policy.concurrency.shareFiles && !input.runNow?.includes(t.id)) {
      const hot = conflictPaths?.get(t.repoId);
      const overlap = hot && t.scope.map(normalise).find(p => hot.has(p) && assigned.has(`${t.repoId}:${p}`));
      if (overlap) return explain(t, `Waiting for a free writer on a frequently conflicting file: ${overlap}`);
    }
    if (provider === 'codex' && role !== 'review') codexBackground++;
    take(slotKeys(role, t.repoId, provider));
    reserve(t, lockPaths);
    return { type: 'start', taskId: t.id, stage, role, provider, model: model.model, ...(reasoningEffort && { reasoningEffort }), ...(routingReason && { routingReason }), lockPaths };
  };

  // a dependency that no longer exists counts as satisfied
  const unmet = (t: Task) => t.dependsOn.flatMap((id) => byId.get(id) ?? []).filter((d) => d.state !== 'completed');
  /** Where a task with unfinished dependencies goes: parked when one of them can no longer finish, waiting otherwise. */
  const holdForDependencies = (t: Task): SchedulerDecision | null => {
    const open = unmet(t);
    const dead = open.filter((d) => DEAD_DEPENDENCY.includes(d.state));
    const ids = (list: Task[]) => list.map((d) => d.id);
    if (dead.length) return move(t, 'blocked', `Dependency did not complete: ${dead.map((d) => `${label(d)} (${d.state})`).join(', ')}`, ids(dead));
    // a blocked dependency does not finish by itself: the wait says whose move it is
    const stuck = open.filter((d) => d.state === 'blocked').map(taskRef);
    // one that waits for its reporter or was set aside does not either, and asks for nobody's attention
    const shelved = open.filter((d) => d.state === 'waiting_reporter' || d.state === 'set_aside').map(taskRef);
    const reason = `Waiting for ${names(ids(open))} to complete${stuck.length ? ` — ${stuck.join(', ')} ${stuck.length > 1 ? 'are' : 'is'} blocked and ${stuck.length > 1 ? 'need' : 'needs'} you first` : ''}${
      shelved.length ? ` — ${shelved.join(', ')} ${shelved.length > 1 ? 'wait' : 'waits'} for an answer on the issue or a retry` : ''
    }`;
    // the reason follows what the dependencies do while the task waits
    return t.state === 'waiting_dependency' ? explain(t, reason) : move(t, 'waiting_dependency', reason, ids(open));
  };

  const decide = (t: Task): SchedulerDecision | null => {
    const policy = policyOf(t);
    if (t.usage.costUsd >= policy.budgets.perTaskUsd) return move(t, 'blocked', `Task budget reached (${usd(t.usage.costUsd)} of ${usd(policy.budgets.perTaskUsd)})`);
    if (t.attempts >= policy.retries.maxAttempts) return move(t, 'failed', `Gave up after ${t.attempts} of ${policy.retries.maxAttempts} dispatch attempts`);
    if (!repos.get(t.repoId)?.enabled) return explain(t, 'Repository is disabled');
    // where the user picks the work, nothing runs for a task until someone starts it: no triage, no queue, no lock
    if (awaitsStart(t, repos.get(t.repoId))) return explain(t, HELD_REASON);
    const ready = now >= (input.taskNotBefore[t.id] ?? 0);

    switch (t.state) {
      case 'discovered':
        if (t.kind === 'pr_review') return move(t, 'triaged', "Scope taken from the pull request's changed files");
        if (t.kind === 'roadmap') return ready ? start(t, 'discovered', 'plan', []) : null;
        return ready ? start(t, 'discovered', 'triage', []) : null;
      case 'triaged':
      case 'waiting_dependency':
        return unmet(t).length ? holdForDependencies(t) : move(t, 'queued', t.dependsOn.length ? 'Dependencies completed' : 'Ready to start');
      case 'waiting_scope_lock': {
        const mine = missingLocks(t);
        const blockers = scopeBlockers(t, mine);
        if (!blockers.length) {
          // Requeueing takes a pass. Keep the waiter's turn against later arrivals
          // in this pass only. The next pass rechecks before taking a real lock.
          if (ready && ownWork(t) && !unmet(t).length) reserve(t, mine);
          return move(t, 'queued', 'Scope is free again');
        }
        // two tasks that each hold files the other waits for would wait forever: one gives way, and says so
        const rival = blockers.flatMap((id) => byId.get(id) ?? []).find((b) => b.state === 'waiting_scope_lock' && scopeBlockers(b).includes(t.id) && yieldsTo(t, b));
        return rival ? move(t, 'blocked', `${label(t)} and ${label(rival)} each wait for files the other holds. This one was set aside so the other can finish: retry it afterwards`, [rival.id]) : null;
      }
      case 'rate_limited': {
        const next = routeModel(input, policy, t, t.kind === 'roadmap' ? 'plan' : 'implement', codexBackground);
        return ready && !next.wait && !out(next.provider) ? move(t, 'queued', next.routingReason ? `Continuing on ${next.provider}` : 'Rate limit window has passed') : null;
      }
      case 'queued': {
        if (!ready) return null;
        // pr_review is read-only: it never locks and starts with deterministic inspection
        if (t.kind === 'pr_review') return start(t, 'validating', 'validate', []);
        // read again after a failed reading; it changes nothing, so it takes no lock
        if (t.kind === 'roadmap') return start(t, 'queued', 'plan', []);
        // never triaged (retried after triage failed or refused it): without a scope it would run unlocked, so triage comes first
        if (!t.scope.length) return start(t, 'queued', 'triage', []);
        if (unmet(t).length) return holdForDependencies(t);
        const mine = missingLocks(t);
        const blockers = scopeBlockers(t, mine);
        if (blockers.length) return move(t, 'waiting_scope_lock', `Waiting for ${names(blockers)} to release overlapping files`, blockers);
        return start(t, 'planning', 'implement', mine);
      }
      default: {
        // A correction or resumed writer can need locks released between runs,
        // including when sharing was switched off during validation.
        const role = STAGE_ROLE[t.state];
        if (!role || !ready) return null;
        if (role === 'implement' && ownWork(t)) {
          const mine = missingLocks(t);
          const blockers = scopeBlockers(t, mine);
          return blockers.length ? explain(t, `Waiting for ${names(blockers)} to finish editing shared files`) : start(t, t.state, role, mine);
        }
        return start(t, t.state, role, []);
      }
    }
  };

  const prFirst = globalPolicy.eligibility.prioritizeCommunityPrs;
  const repoPriority = (t: Task) => repos.get(t.repoId)?.priority ?? 3;
  const ordered = tasks
    .filter((t) => MANAGED.has(t.state) && !inFlight.has(t.id))
    .sort(
      (a, b) =>
        // Ready reviews clear existing work before another long writer takes the last slot.
        Number(b.state === 'reviewing') - Number(a.state === 'reviewing') ||
        Number(b.state === 'revising') - Number(a.state === 'revising') ||
        Number(!isActive(a.state)) - Number(!isActive(b.state)) ||
        a.priority - b.priority ||
        (prFirst ? Number(ownWork(a)) - Number(ownWork(b)) : 0) ||
        repoPriority(a) - repoPriority(b) ||
        compare(a.createdAt, b.createdAt) ||
        compare(a.id, b.id),
    );

  // When slots are scarce, spread equally ranked new changes across different files.
  // A tie-break only: keep the oldest task first, finish existing work and fill every
  // remaining slot in this same pass. Guessed directory scopes are too broad to use.
  const assigned = new Set<string>();
  const files = (t: Task) => t.scope.map(normalise).filter(p => /\.[\w-]+$/.test(p) || conflictPaths?.get(t.repoId)?.has(p)).map(p => `${t.repoId}:${p}`);
  for (const run of input.activeRuns) {
    const task = byId.get(run.taskId);
    if (!task || run.role !== 'implement') continue;
    // A policy change can make more of an in-flight writer's scope exclusive.
    if (ownWork(task)) reserve(task, missingLocks(task));
    for (const file of files(task)) assigned.add(file);
  }
  const decisions: SchedulerDecision[] = [];
  const dispatch = (task: Task) => {
    const decision = decide(task);
    if (!decision) return false;
    decisions.push(decision);
    if (decision.type !== 'start' || decision.role !== 'implement') return false;
    for (const file of files(task)) assigned.add(file);
    return true;
  };
  // Never let file spreading reorder tasks with exclusive locks.
  dispatchFairly(input, ordered, dispatch, (t) =>
    t.state === 'queued' && !t.headSha && policyOf(t).concurrency.shareFiles &&
    !input.runNow?.includes(t.id) && !heldAlone(t.scope, policyOf(t)).length &&
    files(t).some((p) => assigned.has(p)));
  return decisions;
};
