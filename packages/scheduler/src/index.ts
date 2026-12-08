import { ACTIVE_STATES, AI_ROLES, HELD_REASON, awaitsStart, canTransition, isActive, ownWork, taskRef } from '@craftops/contracts';
import type { AgentRole, PlanDispatch, Policy, RoleModel, SchedulerDecision, ScopeLock, Task, TaskState } from '@craftops/contracts';

/** An empty path ("./", ".") is the repository root, so it locks everything. */
const normalise = (p: string) => p.replaceAll('\\', '/').replace(/^(\.\/)+|^\.$/, '').replace(/\/+$/, '') || '*';
const pathsOverlap = (a: string, b: string) => a === '*' || b === '*' || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

export function scopesOverlap(a: string[], b: string[]): boolean {
  const other = b.map(normalise);
  return a.map(normalise).some((x) => other.some((y) => pathsOverlap(x, y)));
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

const NO_MODEL: { provider: 'none'; model: null; reasoningEffort?: undefined } = { provider: 'none', model: null };

const isAi = (role: AgentRole) => (AI_ROLES as readonly AgentRole[]).includes(role);
const usd = (n: number) => `$${n.toFixed(2)}`;
const label = (t: Task) => `${taskRef(t)} "${t.title}"`;
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function modelFor(role: Exclude<AgentRole, 'validate'>, task: Task, { models, review }: Policy): RoleModel {
  const large = task.complexity === 'large';
  if (role === 'triage') return models.triage;
  // reading the documents against the code and cutting the work up is the implementer's kind of thinking
  if (role === 'plan') return models.implement;
  if (role === 'implement') return models.allowComplexEscalation && large ? models.implementComplex : models.implement;
  return review.escalateComplexReview && large ? models.reviewComplex : models.review;
}

export const planDispatch: PlanDispatch = (input) => {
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
  const slotKeys = (role: AgentRole, repoId: string, provider: string) => (isAi(role) ? ['ai', `repo:${repoId}`, `provider:${provider}`] : ['validation']);
  const take = (keys: string[]) => keys.forEach((key) => used.set(key, count(key) + 1));
  for (const run of input.activeRuns) take(slotKeys(run.role, run.repoId, run.provider));
  const full = (what: string, key: string, limit: number) => (count(key) >= limit ? `Waiting for a free ${what} (${count(key)} of ${limit} in use)` : null);

  // Held locks plus the scope granted earlier in this pass.
  const locks: ScopeLock[] = [...input.locks];
  const scopeBlockers = (t: Task) => {
    const mine = heldAlone(t.scope, policyOf(t));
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
  /** The secondary, while the provider of a role's own model is out (quota used up, rate limited) and the secondary's is not. */
  const standIn = (own: RoleModel, { models: { secondary } }: Policy): RoleModel | null =>
    out(own.provider) && secondary.provider !== 'none' && secondary.provider !== own.provider && !out(secondary.provider) ? { provider: secondary.provider, model: secondary.model } : null;

  const start = (t: Task, stage: TaskState, role: AgentRole, lockPaths: string[]): SchedulerDecision | null => {
    const policy = policyOf(t);
    const own = role === 'validate' ? NO_MODEL : modelFor(role, t, policy);
    const model = own.provider === 'none' ? own : (standIn(own, policy) ?? own);
    const { provider, reasoningEffort } = model;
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
        (backoff > 0 ? `${provider} is rate limited for another ${Math.ceil(backoff / 60_000)} min` : null) ??
        // a task someone asked to run now takes a slot beyond the limits
        (input.runNow?.includes(t.id)
          ? null
          : (full('agent slot', 'ai', concurrency.global) ??
            full(`agent slot in ${repo?.owner}/${repo?.name}`, `repo:${t.repoId}`, policy.concurrency.perRepo) ??
            (providerLimit === undefined ? null : full(`${provider} slot`, `provider:${provider}`, providerLimit))));
    }
    if (blocked) return explain(t, blocked);
    take(slotKeys(role, t.repoId, provider));
    if (lockPaths.length) locks.push({ taskId: t.id, repoId: t.repoId, paths: lockPaths });
    return { type: 'start', taskId: t.id, stage, role, provider, model: model.model, ...(reasoningEffort && { reasoningEffort }), lockPaths };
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
        const blockers = scopeBlockers(t);
        if (!blockers.length) return move(t, 'queued', 'Scope is free again');
        // two tasks that each hold files the other waits for would wait forever: one gives way, and says so
        const rival = blockers.flatMap((id) => byId.get(id) ?? []).find((b) => b.state === 'waiting_scope_lock' && scopeBlockers(b).includes(t.id) && yieldsTo(t, b));
        return rival ? move(t, 'blocked', `${label(t)} and ${label(rival)} each wait for files the other holds. This one was set aside so the other can finish: retry it afterwards`, [rival.id]) : null;
      }
      case 'rate_limited': {
        const own = ownWork(t) || t.kind === 'roadmap' ? modelFor('implement', t, policy) : null;
        const other = own && standIn(own, policy);
        return ready && (!own || other || !out(own.provider)) ? move(t, 'queued', other ? `Continuing on ${other.provider}` : 'Rate limit window has passed') : null;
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
        const blockers = scopeBlockers(t);
        if (blockers.length) return move(t, 'waiting_scope_lock', `Waiting for ${names(blockers)} to release overlapping files`, blockers);
        return start(t, 'planning', 'implement', heldAlone(t.scope, policy));
      }
      default: {
        // active stage without a run (finished stage or crash): it already holds its locks
        const role = STAGE_ROLE[t.state];
        return role && ready ? start(t, t.state, role, []) : null;
      }
    }
  };

  const prFirst = globalPolicy.eligibility.prioritizeCommunityPrs;
  const repoPriority = (t: Task) => repos.get(t.repoId)?.priority ?? 3;
  return tasks
    .filter((t) => MANAGED.has(t.state) && !inFlight.has(t.id))
    .sort(
      (a, b) =>
        // finish what is started before taking new work
        Number(!isActive(a.state)) - Number(!isActive(b.state)) ||
        a.priority - b.priority ||
        (prFirst ? Number(ownWork(a)) - Number(ownWork(b)) : 0) ||
        repoPriority(a) - repoPriority(b) ||
        compare(a.createdAt, b.createdAt) ||
        compare(a.id, b.id),
    )
    .flatMap((t) => decide(t) ?? []);
};
