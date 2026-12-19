import { randomUUID } from 'node:crypto';
import { AI_ROLES, ATTENTION_STATES, BUILD_WAIT, HARD_RULES, MAX_RETRY_AFTER_MS, PARKED_STATES, ROLE_OUTPUT, RunClock, ZERO_USAGE, addUsage, awaitsStart, canTransition, mergedEarly, ownWork, taskRef, toolLogLine, waitsForAgent } from '@craftops/contracts';
import type { AgentRole, AgentRunRequest, AgentRunResult, FailureClass, Policy, RuleFile, Run, SchedulerDecision, SchedulerInput, Task, TaskKind, TaskState, Usage } from '@craftops/contracts';
import { backoffMs, diskIsLow, planDispatch, routeModel, scopesOverlap } from '@craftops/scheduler';
import { modelPerformance } from './usage';
import { redactSecrets } from '@craftops/worker';
import { createPipeline } from './pipeline';
import { createRepairQueue } from './overlap';
import { breakdownResult, outputSchema } from './prompts';
import type { AgentInput, RoleOutput } from './pipeline';
import type { createReferences } from './references';
import type { Store, TransitionInput } from './store';
import type { CoreOptions, Ports } from './types';

/** What every internal module works with. */
export interface Ctx {
  opts: CoreOptions;
  store: Store;
  ports: Ports;
  references: ReturnType<typeof createReferences>;
  now: () => number;
  /** effective policy of a repository; null = the global policy */
  policy: (repoId: string | null) => Policy;
  policyVersion: () => number;
  workflowMd: () => string;
  /** what an admin wrote in their own words for this kind of task: the global rule files, then this repository's */
  ruleFiles: (repoId: string, kind: TaskKind) => RuleFile[];
  paused: () => boolean;
  spend: () => { todayUsd: number; monthUsd: number };
  /** where files attached to chat messages are kept */
  attachmentsDir: string;
}

type AiRole = AgentRunRequest['role'];
type StartDecision = Extract<SchedulerDecision, { type: 'start' }>;
export interface StageContext {
  run: Run;
  signal: AbortSignal;
  log: (line: string) => void;
}
interface LiveRun {
  run: Run;
  clock?: RunClock;
  controller: AbortController;
  /** true when the control plane ended the run itself (pause, cancel, new commits) */
  cancelled: boolean;
  /** when its worker was told to stop; until the worker is gone it still occupies its slot */
  stoppedAt: number | null;
  /** latest cumulative usage the provider streamed */
  usage: Usage | null;
  reasoningEffort: StartDecision['reasoningEffort'];
  lastTouch: number;
}

/** A stage failure with its class; anything else thrown by a stage counts as `provider_error`. */
export class RunFailure extends Error {
  constructor(
    readonly failureClass: FailureClass,
    detail: string,
    readonly result: AgentRunResult | null = null,
    /** who asked us to slow down, when it was not the run's own provider */
    readonly limiter: { who: string; retryAfterMs: number } | null = null,
  ) {
    super(detail);
  }
}
/** Thrown when a run finds out mid-stage that it no longer holds its lease. */
class Superseded extends Error {}

const HEARTBEAT_MS = 5_000;
/** An aborted agent process can outlive its abort by a few seconds: until then it keeps its slot and nothing else may use its worktree. */
const WORKER_EXIT_GRACE_MS = 8_000;
const LOG_TAIL_LINES = 500;
/** how often the tail of a streaming run is written to disk, so a crash keeps recent diagnostics */
const LOG_SAVE_MS = 3_000;
/** longest single string of model output that is stored or published */
const MAX_FIELD = 8_000;
const COUNTERS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'costUsd'] as const;
const isAi = (role: AgentRole) => (AI_ROLES as readonly AgentRole[]).includes(role);
const hasUsage = (u: Usage) => u.costUsd > 0 || u.inputTokens > 0 || u.outputTokens > 0;
const combine = (a: Usage, b: Usage, fn: (x: number, y: number) => number): Usage => ({ ...a, ...Object.fromEntries(COUNTERS.map((key) => [key, fn(a[key], b[key])])), estimated: a.estimated || b.estimated });
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const clock = (ms: number) => `${new Date(ms).toISOString().slice(11, 16)} UTC`;
export const errorText = (error: unknown) => redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 500);
/** set by `services/worker` when something that ran in a worktree changed its `.git` entry */
const isTampered = (error: unknown) => error instanceof Error && error.name === 'WorktreeTamperedError';
/** GitHub's "slow down": the wait it asks for travels on the error */
export const retryHint = (error: unknown): number | null => {
  const hint = (error as { retryAfterMs?: unknown } | null)?.retryAfterMs;
  return typeof hint === 'number' && hint >= 0 ? hint : null;
};

export type Engine = ReturnType<typeof createEngine>;

export function createEngine(ctx: Ctx) {
  const { store, ports } = ctx;
  const live = new Map<string, LiveRun>();
  /** tasks inside a control-plane step that has no run row (publishing) */
  const busy = new Set<string>();
  /** tasks whose stateReason is a scheduler explanation, cleared when they start */
  const explained = new Set<string>();
  const waitingSince = new Map<string, number>();
  const writerHistory = new Map<string, { lastStart: number; streak: number }>();
  const inflight = new Set<Promise<unknown>>();
  const tails = new Map<string, { runId: string; lines: string[]; savedAt: number }>();
  const logListeners = new Set<(taskId: string, runId: string, lines: string[]) => void>();
  const secrets = (ctx.opts.secrets ?? []).filter((secret) => secret.length >= 8);
  let heartbeat: NodeJS.Timeout | null = null;
  let stopped = false;

  function track(work: Promise<unknown>): void {
    const tracked = work
      .catch((error) => {
        if (!stopped) store.event({ type: 'core.error', level: 'error', message: `Unexpected error: ${errorText(error)}` });
      })
      .finally(() => inflight.delete(tracked));
    inflight.add(tracked);
  }
  async function idle(): Promise<void> {
    while (inflight.size) await Promise.all(inflight);
  }

  /** Every string a model wrote passes through here before anything is stored or published: no secrets, bounded size. */
  const scrub = <V>(value: V): V =>
    (typeof value === 'string' ? redactSecrets(value, secrets).slice(0, MAX_FIELD)
      : Array.isArray(value) ? value.slice(0, 100).map(scrub)
      : value !== null && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, scrub(inner)]))
      : value) as V;

  function log(run: Run, line: string): void {
    if (stopped) return;
    const clean = redactSecrets(line, secrets);
    const kept = tails.get(run.taskId);
    const tail = kept?.runId === run.id ? kept : { runId: run.id, lines: [], savedAt: ctx.now() };
    tail.lines.push(clean);
    if (tail.lines.length > LOG_TAIL_LINES) tail.lines.splice(0, tail.lines.length - LOG_TAIL_LINES);
    tails.set(run.taskId, tail);
    if (ctx.now() - tail.savedAt >= LOG_SAVE_MS) {
      tail.savedAt = ctx.now();
      store.runLog.keep(run.taskId, run.id, tail.lines);
    }
    for (const listener of logListeners) {
      try {
        listener(run.taskId, run.id, [clean]);
      } catch {
        // a broken subscriber must not break a run
      }
    }
  }

  /* ───── attempts, revisions, failures ───── */

  /** Spends one dispatch attempt. The task stays in its stage for re-dispatch, or fails when the budget is gone. */
  function consumeAttempt(task: Task, detail: string, withBackoff: boolean, runId: string | null = null): void {
    const { maxAttempts, backoffBaseSeconds, backoffMaxSeconds } = ctx.policy(task.repoId).retries;
    const attempts = task.attempts + 1;
    if (attempts >= maxAttempts && canTransition(task.state, 'failed')) {
      store.transition(task.id, 'failed', { reason: `Gave up after ${attempts} attempts: ${detail}`, patch: { attempts }, runId });
      return;
    }
    store.updateTask(task.id, { attempts, stateReason: `Attempt ${attempts} of ${maxAttempts} failed: ${detail}. It will be retried.` });
    if (withBackoff) store.backoffs.set('task', task.id, ctx.now() + backoffMs(attempts, backoffBaseSeconds, backoffMaxSeconds));
  }

  /** The head is a commit someone else pushed to the bot's branch: it is inspected, never built on. */
  const foreignHead = (task: Task) => task.headSha !== null && store.note.get('foreign_head', task.id) === task.headSha;

  /**
   * Sends work back to the implementer while the revision budget lasts, otherwise parks it for a human. `exhausted: null`
   * is a revision the work did not cause (its base branch moved on): it is not counted and has no limit.
   */
  function revise(task: Task, reason: string, exhausted: string | null, input: TransitionInput = {}): void {
    if (foreignHead(task)) return void store.transition(task.id, 'blocked', { ...input, reason: `${reason}. CraftOps did not make this commit, so it will not change it — needs a human` });
    if (exhausted !== null && task.revision >= ctx.policy(task.repoId).review.maxRevisions) return void store.transition(task.id, 'blocked', { ...input, reason: exhausted });
    // from a state with no edge to `revising` the task re-enters through the queue and the implementer finds the open problems there
    store.transition(task.id, canTransition(task.state, 'revising') ? 'revising' : 'queued', { ...input, reason, patch: { ...input.patch, revision: task.revision + (exhausted === null ? 0 : 1) } });
  }

  // Persist subscription refusals separately. A confirmed reset must not lift a concurrent rate limit.
  const QUOTA = 'quota:';
  let quotaUntil = 0;

  /** A provider can use its first available account. list() reads the adapter's in-memory snapshot. */
  function providerBackoffs(waits = store.backoffs.all('provider')) {
    const now = ctx.now();
    const earliest = new Map<string, number>();
    for (const { provider, state, outUntil } of ports.accounts?.list() ?? []) {
      if (state !== 'ready') continue;
      const reset = outUntil ? Date.parse(outUntil) : 0;
      earliest.set(provider, Math.min(earliest.get(provider) ?? Infinity, reset > now ? reset : 0));
    }
    // An observed provider refusal has its own deadline, even if the cached account data is optimistic.
    for (const [key, until] of Object.entries(waits)) {
      if (!key.startsWith(QUOTA)) continue;
      const provider = key.slice(QUOTA.length);
      earliest.set(provider, Math.max(earliest.get(provider) ?? 0, until));
      delete waits[key];
    }
    quotaUntil = 0;
    for (const [provider, until] of earliest) {
      quotaUntil = Math.max(quotaUntil, until);
      waits[provider] = Math.max(waits[provider] ?? 0, until);
    }
    return waits;
  }

  function quotaRestored(provider: string): void {
    const waits = store.backoffs.all('provider');
    if (!waits[QUOTA + provider]) return;
    store.write(() => {
      store.backoffs.clear('provider', QUOTA + provider);
      if (!waits[provider]) store.meta.delete(`strikes:${capital(provider)}`);
      for (const id of Object.keys(store.backoffs.all('task'))) {
        const last = store.runsOf(id)[0];
        if (last?.provider === provider && last.failureClass === 'quota') store.backoffs.clear('task', id);
      }
      store.event({ type: 'provider.quota_restored', message: `${capital(provider)} reported available quota. Subscription waits were cleared.` });
    });
  }

  /** Task retries obey policy. Only an agent's own refusal can also hold its provider. */
  function slowDown(task: Task, who: string, hintMs: number, run: Run | null, refusal?: 'quota' | 'rate_limit'): void {
    const { backoffBaseSeconds, backoffMaxSeconds } = ctx.policy(task.repoId).retries;
    // consecutive limits back off further each time; a success resets the count
    const strikes = Number(store.meta.get(`strikes:${who}`) ?? 0) + 1;
    store.meta.set(`strikes:${who}`, String(strikes));
    const now = ctx.now();
    const hint = refusal ? Math.min(hintMs, MAX_RETRY_AFTER_MS) : hintMs;
    const until = now + Math.min(Math.max(hint, backoffMs(strikes, backoffBaseSeconds, backoffMaxSeconds)), backoffMaxSeconds * 1000);
    let resumeAt = until;
    let fallback: string | null = null;
    if (run && refusal) {
      const waits = store.backoffs.all('provider');
      const key = refusal === 'quota' ? QUOTA + run.provider : run.provider;
      // Parallel refusals cannot shorten an existing wait. Keep long hints past the task retry cap.
      waits[key] = Math.max(waits[key] ?? 0, until, now + hint);
      store.backoffs.set('provider', key, waits[key]);
      const deadlines = providerBackoffs(waits);
      resumeAt = deadlines[run.provider]!;
      if (run.role !== 'validate') {
        const next = routeModel({ now, accounts: ports.accounts?.list(), providerBackoffUntil: deadlines }, ctx.policy(task.repoId), task, run.role);
        if (next.provider !== run.provider && !next.wait && (deadlines[next.provider] ?? 0) <= now) fallback = next.provider;
      }
    }
    if (fallback) store.backoffs.clear('task', task.id);
    else store.backoffs.set('task', task.id, until);
    const action = fallback ? `continuing on ${capital(fallback)}` : `retrying after ${clock(resumeAt)}`;
    const reason = `${who} ${refusal === 'quota' ? 'quota is used up' : 'is rate limited'}; ${action}`;
    store.event({ type: 'rate_limit.backoff', level: 'warn', repoId: task.repoId, taskId: task.id, runId: run?.id ?? null, message: `${taskRef(task)}: ${reason}`, data: { who, retryAfterMs: hintMs, until } });
    // only work with nothing to lose goes back through the queue; a later stage waits in place
    if (run?.stage === 'planning' && canTransition(task.state, 'rate_limited')) store.transition(task.id, 'rate_limited', { reason, runId: run.id });
    else store.updateTask(task.id, { stateReason: reason });
  }

  /** Nothing from a worktree whose `.git` entry was changed by the code that ran in it is trusted. */
  function quarantine(task: Task, runId: string | null): void {
    store.event({ type: 'security.worktree_tampered', level: 'error', repoId: task.repoId, taskId: task.id, runId, message: `${taskRef(task)}: something that ran in the checkout changed its git metadata. The change was discarded, the task is parked and nothing from that run is published.` });
    if (canTransition(task.state, 'blocked')) store.transition(task.id, 'blocked', { runId, reason: 'The agent changed git metadata in its checkout; the change was discarded — needs human review' });
  }

  /** A control-plane step (publishing, reading CI) failed outside a run. */
  function stepFailed(taskId: string, what: string, error: unknown): void {
    store.write(() => {
      const task = store.task(taskId);
      if (!task) return;
      if (isTampered(error)) return quarantine(task, null);
      const hint = retryHint(error);
      if (hint !== null) return void slowDown(task, 'GitHub', hint, null);
      store.event({ type: 'publication.failed', level: 'error', repoId: task.repoId, taskId, message: `${what} failed for ${taskRef(task)}: ${errorText(error)}` });
      consumeAttempt(task, `${what} failed: ${errorText(error)}`, true);
    });
  }

  /* ───── run endings and usage ───── */

  const charge = (taskId: string, usage: Usage) => {
    const task = store.task(taskId);
    if (task && hasUsage(usage)) store.updateTask(taskId, { usage: addUsage(task.usage, usage) });
  };

  /**
   * The only way a run row leaves `running`: under its lease, and with its usage booked to the task in the same step,
   * however it ended. The figure is the provider's final one or the last snapshot it streamed, whichever is larger.
   */
  function endRun(run: Run, patch: Partial<Run>, result: AgentRunResult | null = null): Run | null {
    const seen = live.get(run.id)?.usage ?? store.run(run.id)?.usage ?? ZERO_USAGE;
    const done = store.casRun(run, { endedAt: store.iso(), ...(result && { sessionRef: result.sessionRef }), ...patch, usage: combine(result?.usage ?? ZERO_USAGE, seen, Math.max) });
    if (done) charge(done.taskId, done.usage);
    return done;
  }

  /** A result arrived for a run that no longer holds its lease: nothing is applied, but what it spent beyond the booked figure is still accounted. */
  function discard(run: Run, result: AgentRunResult | null): void {
    store.write(() => {
      const current = store.run(run.id);
      if (current && result) {
        const extra = combine(result.usage, current.usage, (now, booked) => Math.max(0, now - booked));
        // the session of a stopped run is kept: the next run of the task resumes it (an operator's "send now" stops a run on purpose)
        const sessionRef = current.sessionRef ?? result.sessionRef;
        if (hasUsage(extra) || sessionRef !== current.sessionRef) store.saveRun({ ...current, sessionRef, usage: combine(result.usage, current.usage, Math.max) });
        if (hasUsage(extra)) charge(run.taskId, extra);
      }
      if (!live.get(run.id)?.cancelled) {
        store.event({ type: 'run.discarded', level: 'warn', repoId: run.repoId, taskId: run.taskId, runId: run.id, message: `Late result from a superseded ${run.role} run was discarded`, data: { fencingToken: run.fencingToken } });
      }
    });
  }

  /** Ends a run as succeeded and applies its results in one transaction, only while the run still holds its lease. */
  function complete(run: Run, patch: Partial<Run>, apply: (task: Task) => void, result: AgentRunResult | null = null): boolean {
    return store.write(() => {
      const done = endRun(run, { status: 'succeeded', ...patch }, result);
      if (!done) {
        discard(run, result);
        return false;
      }
      if (done.provider !== 'none' && store.meta.get(`strikes:${capital(done.provider)}`) !== null) store.meta.set(`strikes:${capital(done.provider)}`, '0');
      store.event({ type: 'run.finished', repoId: run.repoId, taskId: run.taskId, runId: run.id, actor: { kind: 'agent', id: run.provider }, message: `${capital(run.role)} run finished`, data: { sha: done.sha, costUsd: done.usage.costUsd, buildWaitMs: live.get(run.id)?.clock?.queueMs ?? 0 } });
      apply(store.mustTask(run.taskId));
      return true;
    });
  }

  /** A mid-run write (not the final one): refused once the lease is gone. */
  function step<R>(run: Run, fn: () => R): R {
    return store.write(() => {
      const current = store.run(run.id);
      if (current?.status !== 'running' || current.fencingToken !== run.fencingToken) throw new Superseded();
      return fn();
    });
  }

  function failRun(run: Run, failure: RunFailure): void {
    const { failureClass, result, limiter } = failure;
    const detail = errorText(failure);
    store.write(() => {
      const status = failureClass === 'timeout' ? 'timeout' : failureClass === 'cancelled' ? 'cancelled' : 'failed';
      if (!endRun(run, { status, failureClass, failureDetail: detail }, result)) return discard(run, result);
      const task = store.mustTask(run.taskId);
      store.event({ type: 'run.failed', level: 'warn', repoId: run.repoId, taskId: run.taskId, runId: run.id, message: `${capital(run.role)} run failed (${failureClass}): ${detail}`, data: { failureClass, buildWaitMs: live.get(run.id)?.clock?.queueMs ?? 0 } });

      if (failureClass === 'policy') quarantine(task, run.id);
      else if (failureClass === 'rate_limit' || failureClass === 'quota') {
        const hint = limiter?.retryAfterMs ?? result?.retryAfterMs ?? 0;
        slowDown(task, limiter?.who ?? capital(run.provider), hint, run, limiter ? undefined : failureClass);
      } else if (failureClass === 'auth' || failureClass === 'budget') {
        // retrying cannot help: a human has to fix the credentials or look at a run that hit its turn or cost limit
        const reason = failureClass === 'auth' ? `${capital(run.provider)} credentials rejected — check provider settings` : `The ${run.role} run stopped at its limit (${detail}) — needs human review`;
        if (canTransition(task.state, 'blocked')) store.transition(task.id, 'blocked', { reason, runId: run.id });
      } else {
        consumeAttempt(task, detail, true, run.id);
      }
    });
  }

  /* ───── leases ───── */

  /** Aborts the in-process worker of a run and keeps the task from being dispatched again until that worker is surely gone. */
  function stopWorker(run: Run, cancelled: boolean): void {
    const running = live.get(run.id);
    if (!running) return;
    running.cancelled ||= cancelled;
    running.stoppedAt ??= ctx.now();
    running.controller.abort();
    const until = ctx.now() + WORKER_EXIT_GRACE_MS;
    if ((store.backoffs.all('task')[run.taskId] ?? 0) < until) store.backoffs.set('task', run.taskId, until);
  }

  /**
   * Runs that hold a slot: every `running` row, plus runs the control plane already ended whose worker has not exited yet.
   * The row says "cancelled" at once; the slot is only free when the process is gone, or the grace period is over.
   */
  function occupied(): Run[] {
    const running = store.runningRuns();
    const ids = new Set(running.map((r) => r.id));
    const stopping = [...live.values()].filter((l) => l.stoppedAt !== null && !ids.has(l.run.id) && ctx.now() - l.stoppedAt < WORKER_EXIT_GRACE_MS);
    return [...running, ...stopping.map((l) => l.run)];
  }

  const hasWorker = (taskId: string) => [...live.values()].some((l) => l.run.taskId === taskId);

  function cancelRun(run: Run, detail: string): void {
    endRun(run, { status: 'cancelled', failureClass: 'cancelled', failureDetail: detail });
    stopWorker(run, true);
  }
  /** Ends matching running runs as cancelled. No attempt is consumed and the task stays where it is. */
  const cancelRuns = (detail: string, match: (run: Run) => boolean = () => true) => store.write(() => store.runningRuns().filter(match).forEach((run) => cancelRun(run, detail)));

  /** Runs whose worker stopped heartbeating (at startup: all of them) lose their lease; the scheduler re-dispatches the stage. */
  function recover(all: boolean): void {
    for (const run of store.runningRuns()) {
      const staleMs = ctx.policy(run.repoId).retries.staleLeaseSeconds * 1000;
      if (!all && ctx.now() - Date.parse(run.heartbeatAt) <= staleMs) continue;
      store.write(() => {
        const detail = all ? 'The service restarted while this run was in progress' : 'The worker stopped responding';
        if (!endRun(run, { status: 'failed', failureClass: 'lease_lost', failureDetail: detail })) return;
        store.event({ type: 'run.lease_lost', level: 'warn', repoId: run.repoId, taskId: run.taskId, runId: run.id, message: `${capital(run.role)} run lost its lease: ${detail}`, data: { fencingToken: run.fencingToken } });
        const task = store.task(run.taskId);
        if (!task) return;
        // a restart is nobody's failure: the task goes on where it was, with every attempt it had
        if (all) store.updateTask(task.id, { stateReason: `${detail}. It is picked up again.` });
        else consumeAttempt(task, detail, false, run.id);
      });
      // not flagged as cancelled: if the worker answers after all, the discarded result is on record
      stopWorker(run, false);
    }
  }

  function beat(): void {
    if (stopped) return;
    try {
      for (const { run } of live.values()) store.heartbeat(run);
    } catch {
      // the database is gone (shutdown race): nothing to keep alive
    }
  }

  /**
   * The transactional claim. Everything the scheduler assumed is verified again under the write lock; if any of it
   * no longer holds the decision is dropped. This is what makes the concurrency limits and scope locks real.
   */
  function claim(d: StartDecision): Run | null {
    return store.write(() => {
      const task = store.task(d.taskId);
      if (!task || busy.has(task.id) || ctx.paused() || awaitsStart(task, store.repo(task.repoId))) return null;
      if (task.state !== d.stage && !(task.state === 'queued' && canTransition('queued', d.stage))) return null;
      const holding = occupied();
      if (holding.some((r) => r.taskId === task.id)) return null;
      const { concurrency } = ctx.policy(null);
      const used = holding.filter((r) => isAi(r.role) === isAi(d.role)).length;
      // Recheck the hard ceiling inside the claim even for Run now.
      const ahead = isAi(d.role) && store.note.get('run_now', task.id) !== null;
      const limit = ahead ? HARD_RULES.maxConcurrentAgents : isAi(d.role) ? concurrency.global : concurrency.validation;
      if (used >= limit) return null;
      if (d.lockPaths.length && store.locks().some((l) => l.taskId !== task.id && l.repoId === task.repoId && scopesOverlap(d.lockPaths, l.paths))) return null;

      const at = store.iso();
      const run = store.insertRun({
        id: randomUUID(), taskId: task.id, repoId: task.repoId, role: d.role, stage: d.stage, provider: d.provider, model: d.model, status: 'running', failureClass: null, failureDetail: null,
        sha: task.headSha, fencingToken: store.nextFencingToken(), sessionRef: null, lastActivity: null, usage: ZERO_USAGE, startedAt: at, heartbeatAt: at, endedAt: null,
      });
      store.lock(task, d.lockPaths);
      // work has begun: it goes on to its end, also when the repository is switched to "you pick" meanwhile
      const began = task.startedAt === null && d.role !== 'triage' ? { startedAt: at } : {};
      const clearReason = explained.has(task.id) || waitsForAgent(task.stateReason);
      if (task.state !== d.stage) store.transition(task.id, d.stage, { runId: run.id, patch: { policyVersion: ctx.policyVersion(), ...began } });
      else if (clearReason || began.startedAt) store.updateTask(task.id, { ...(clearReason && { stateReason: null }), ...began });
      waitingSince.delete(task.id);
      if (run.role === 'implement') {
        const streak = run.stage === 'revising' ? (writerHistory.get(run.repoId)?.streak ?? 0) + 1 : 0;
        writerHistory.set(run.repoId, { lastStart: ctx.now(), streak });
      }
      explained.delete(task.id);
      const route = d.routingReason ? `. ${d.routingReason}` : '';
      store.event({ type: 'run.started', repoId: run.repoId, taskId: run.taskId, runId: run.id, message: `${capital(run.role)} run started${run.model ? ` on ${run.provider} (${run.model})` : ''}${route}`,
        data: { stage: run.stage, fencingToken: run.fencingToken, model: d.model, effort: d.reasoningEffort, routingReason: d.routingReason } });
      return run;
    });
  }

  function launch(run: Run, reasoningEffort: StartDecision['reasoningEffort']): void {
    const entry: LiveRun = { run, controller: new AbortController(), cancelled: false, stoppedAt: null, usage: null, reasoningEffort, lastTouch: -Infinity };
    live.set(run.id, entry);
    tails.set(run.taskId, { runId: run.id, lines: [], savedAt: ctx.now() });
    heartbeat ??= setInterval(beat, HEARTBEAT_MS);
    heartbeat.unref();
    const stage: StageContext = { run, signal: entry.controller.signal, log: (line) => log(run, line) };
    track(
      pipeline.stages[run.role](stage)
        .catch((error) => {
          if (stopped) return;
          if (error instanceof Superseded) return discard(run, null);
          if (error instanceof RunFailure) return failRun(run, error);
          const hint = retryHint(error);
          // a port (GitHub, the workspace) failed, not the agent
          failRun(run, new RunFailure(isTampered(error) ? 'policy' : hint === null ? 'provider_error' : 'rate_limit', errorText(error), null, hint === null ? null : { who: 'GitHub', retryAfterMs: hint }));
        })
        .finally(() => {
          live.delete(run.id);
          if (!live.size && heartbeat) {
            clearInterval(heartbeat);
            heartbeat = null;
          }
          const tail = tails.get(run.taskId);
          tails.delete(run.taskId);
          if (tail?.lines.length && !stopped) store.runLog.keep(run.taskId, tail.runId, tail.lines);
        }),
    );
  }

  /** Only Claude exposes a blocking pre-command hook. Other writers can all
   * compile at once. Size each compiler for the batch without changing the queue. */
  function buildLimits(): NonNullable<AgentRunRequest['builds']> {
    const { builds: slots, buildCommands: commands } = ctx.policy(null).concurrency;
    let gated = 0;
    let ungated = 0;
    for (const { run } of live.values()) {
      if (run.role !== 'implement') continue;
      if (run.provider === 'claude') gated++;
      else ungated++;
    }
    const concurrentBuilds = Math.min(slots, gated) + ungated;
    return { slots, commands, ...(concurrentBuilds > slots && { concurrentBuilds }) };
  }

  /** Calls the provider adapter for a run and returns its schema-checked, scrubbed answer. */
  async function agent<R extends AiRole>(
    { run, signal, log: emit }: StageContext,
    role: R,
    { baseSha, ...input }: AgentInput,
  ): Promise<{ output: RoleOutput[R]; result: AgentRunResult; searches: number }> {
    const adapter = ports.adapters[run.provider];
    if (!adapter) throw new RunFailure('auth', `No ${run.provider} adapter is configured`);
    const entry = live.get(run.id);
    const task = store.mustTask(run.taskId);
    const { budgets, screen, web } = ctx.policy(task.repoId);
    const breakdown = role === 'plan' && !!task.planRequest;
    const research = role === 'plan' && (!!task.brief || breakdown);
    const searches = new Set<string>();
    const timeoutMs = budgets.perRunMinutes * 60_000;
    // The checkout's own agent setup is loaded only while it is exactly the base branch's: a pull request, or what an earlier
    // run was talked into writing, cannot hand this run instructions, hooks or servers. Not known = not loaded.
    const changed = !research && input.cwd !== null && baseSha && run.provider === 'claude' ? await ports.workspace.setupChanges(input.cwd, baseSha).catch(() => null) : undefined;
    if (changed === null) emit('The repository’s own Claude Code setup is not loaded for this run: it could not be compared with the base branch.');
    else if (changed?.length) emit(`The repository’s own Claude Code setup is not loaded for this run, because the work changes it: ${changed.slice(0, 5).join(', ')}${changed.length > 5 ? ` and ${changed.length - 5} more` : ''}.`);

    const touch = (patch: Partial<Run>) => {
      if (!entry || ctx.now() - entry.lastTouch < 1000) return;
      entry.lastTouch = ctx.now();
      store.casRun(run, { ...patch, heartbeatAt: store.iso() });
    };
    // the adapter enforces the limit itself; this catches one that does not come back
    let timedOut = false;
    // Queue changes must survive the activity throttle and concurrent tool events.
    let waiting = false;
    let activity = run.lastActivity;
    const clock = new RunClock(timeoutMs, (queued) => {
      waiting = queued;
      if (!stopped) store.casRun(run, { lastActivity: queued ? BUILD_WAIT : activity, heartbeatAt: store.iso() });
    });
    if (entry) entry.clock = clock;
    const clearWatchdog = clock.after(timeoutMs + 15_000, () => {
      timedOut = true;
      entry?.controller.abort();
    });

    let result: AgentRunResult;
    try {
      result = await adapter.run(
        {
          runId: run.id, role, model: run.model ?? '', ...(entry?.reasoningEffort && { reasoningEffort: entry.reasoningEffort }), ...input,
          ...(research && { research: true }),
          ...(!research && input.cwd !== null && screen.control && { screen: true }),
          ...(!breakdown && input.cwd !== null && web.access && { web: true }),
          ...(changed?.length === 0 && { projectSetup: true }),
          ...(input.cwd !== null && !input.readOnly && { builds: buildLimits() }),
          outputSchema: outputSchema(role, breakdown),
          limits: { maxTurns: budgets.perRunTurns, timeoutMs, maxCostUsd: Math.max(0, budgets.perTaskUsd - task.usage.costUsd) },
        },
        {
          signal, clock,
          onEvent(event) {
            if (stopped) return;
            if (event.type === 'log') emit(event.line);
            else if (event.type === 'usage') {
              // kept in memory on every event: the row is only written once a second
              if (entry) entry.usage = event.usage;
              touch({ usage: event.usage });
            } else {
              if (research && (event.name === 'WebSearch' || event.name === 'web_search') && event.summary.trim()) searches.add(event.summary.trim().toLowerCase());
              emit(toolLogLine(event.name, event.summary));
              activity = redactSecrets(`${event.name}: ${event.summary}`, secrets).slice(0, 200);
              if (!waiting) touch({ lastActivity: activity });
            }
          },
        },
      );
    } finally {
      clearWatchdog();
    }
    if (timedOut) throw new RunFailure('timeout', `No answer within ${budgets.perRunMinutes} minutes`, result);
    if (result.status !== 'succeeded') {
      const fallback: FailureClass = result.status === 'timeout' ? 'timeout' : result.status === 'cancelled' ? 'cancelled' : 'provider_error';
      throw new RunFailure(result.failureClass ?? fallback, result.failureDetail ?? `The ${run.provider} run ended as ${result.status}`, result);
    }
    const parsed = (breakdown ? breakdownResult : ROLE_OUTPUT[role]).safeParse(result.output);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new RunFailure('invalid_output', `The agent's answer did not match the expected format${issue ? ` (${issue.path.join('.') || 'answer'}: ${issue.message})` : ''}`, result);
    }
    return { output: scrub(parsed.data as RoleOutput[R]), result, searches: searches.size };
  }

  const pipeline = createPipeline(ctx, { agent, complete, step, revise, stepFailed, foreignHead, busy, redact: (text) => redactSecrets(text, secrets) });

  /* ───── scheduler pass ───── */

  let history: { until: number; rows: ReturnType<typeof modelPerformance> } | undefined;
  function recentPerformance(now: number) {
    if (!history || history.until <= now) {
      const since = new Date(now - 14 * 86_400_000).toISOString();
      history = { until: now + 300_000, rows: modelPerformance(store, since) };
    }
    return history.rows;
  }

  let collisions: { until: number; paths: Map<string, Set<string>> } | undefined;
  function frequentConflicts(now: number) {
    if (collisions && collisions.until > now) return collisions.paths;
    const paths = new Map<string, Set<string>>();
    const rows = store.sql(`
      SELECT e.repo_id AS repo, j.value AS path
      FROM events e, json_each(e.data, '$.paths') j
      WHERE e.type = 'git.conflict' AND e.ts >= ? AND j.type = 'text'
      GROUP BY e.repo_id, j.value HAVING COUNT(DISTINCT e.id) >= 2
    `).all(new Date(now - 86_400_000).toISOString());
    for (const row of rows) {
      const repo = String(row.repo);
      if (!paths.has(repo)) paths.set(repo, new Set());
      paths.get(repo)!.add(String(row.path));
    }
    collisions = { until: now + 300_000, paths };
    return paths;
  }

  function schedulerInput(): SchedulerInput {
    const tasks = store.openTasks();
    const known = new Set(tasks.map((t) => t.id));
    for (const id of waitingSince.keys()) if (!known.has(id)) waitingSince.delete(id);
    for (const task of tasks) {
      if (!waitsForAgent(task.stateReason)) waitingSince.delete(task.id);
      else if (!waitingSince.has(task.id)) waitingSince.set(task.id, Date.parse(task.updatedAt));
    }
    // finished tasks matter only as dependencies: a cancelled one must block, not vanish. One whose pull request was merged is done.
    const dependencies = [...new Set(tasks.flatMap((t) => t.dependsOn))].filter((id) => !known.has(id)).flatMap((id) => store.task(id) ?? []).filter((t) => !mergedEarly(t));
    const repos = store.repos();
    // Shared-file reservations cover writes, including workers still exiting. A restart,
    // validation, slow CI or a provider cooldown must not pin a lock until merge.
    const activeRuns = occupied();
    const writers = new Set(activeRuns.filter((run) => run.role === 'implement').map((run) => run.taskId));
    const locks = store.locks().filter((lock) => {
      if (writers.has(lock.taskId) || !ctx.policy(lock.repoId).concurrency.shareFiles) return true;
      store.unlock(lock.taskId);
      return false;
    });
    const now = ctx.now();
    const accounts = ports.accounts?.list();
    const compare = accounts?.length && tasks.some(t => ['queued', 'planning', 'implementing', 'revising'].includes(t.state) && ctx.policy(t.repoId).models.adaptive);
    return {
      now, paused: ctx.paused(), tasks: [...tasks, ...dependencies], repos, activeRuns, locks,
      waitingSince, writerHistory,
      ...ports.writerCapacity?.(ctx.policy(null).concurrency.builds),
      accounts, performance: compare ? recentPerformance(now) : undefined,
      policies: Object.fromEntries(repos.map((r) => [r.id, ctx.policy(r.id)])), globalPolicy: ctx.policy(null), spend: ctx.spend(),
      providerBackoffUntil: providerBackoffs(), taskNotBefore: store.backoffs.all('task'), freeDiskBytes: freeDisk, runNow: store.note.tasks('run_now'),
    };
  }

  /* ───── disk space ───── */

  const RECLAIM_EVERY_MS = 10 * 60_000;
  /** the work is done for now: the pull request is open, the review is posted, or a person has to look */
  const AT_REST = new Set<TaskState>([...ATTENTION_STATES, ...PARKED_STATES, 'waiting_ci', 'changes_requested']);
  /** the tasks at rest whose build output was deleted when they came to rest */
  const rested = new Set<string>();
  const warm = new Map<string, { until: number; check: number }>();
  const WARM_MIN_BYTES = 128 * 1024 ** 3;
  let freeDisk: number | null = null;
  let reclaimedAt = -RECLAIM_EVERY_MS;
  const freeGb = () => `${Math.floor((freeDisk ?? 0) / 1024 ** 3)} GB`;
  /** Deletes the build output from the worktrees of these tasks. They are busy meanwhile: no run may start in a worktree while files are deleted from it. */
  async function reclaim(ids: string[]): Promise<void> {
    for (const id of ids) busy.add(id);
    try {
      await Promise.all(ids.map((id) => ports.workspace.reclaim(id).catch(() => {})));
    } finally {
      for (const id of ids) busy.delete(id);
    }
  }
  // A quick CI failure or a conflict should reuse the task's own incremental build.
  // Never share target directories across branches. Recheck the actual volume every minute.
  async function keepWarm(t: Task, now: number) {
    if (!ownWork(t) || !['waiting_ci', 'ready_for_merge', 'failed'].includes(t.state)) return false;
    const cached = warm.get(t.id);
    const until = cached?.until ?? Date.parse(t.updatedAt) + 45 * 60_000;
    if (until <= now) return false;
    if (cached && cached.check > now) return true;
    const bytes = await ports.workspace.worktreeFreeBytes?.(t.id).catch(() => null);
    if ((bytes ?? 0) < WARM_MIN_BYTES) return false;
    warm.set(t.id, { until, check: now + 60_000 });
    return true;
  }

  /** Reclaim idle output once per rest, or across all idle worktrees under disk pressure. */
  async function watchDisk(): Promise<void> {
    const read = async () => void (freeDisk = await ports.workspace.freeDiskBytes(ctx.policy(null).storage.locations).catch(() => null));
    await read();
    if (stopped) return;
    const open = store.openTasks();
    const runs = occupied();
    const unused = ({ id }: Task) => !busy.has(id) && !hasWorker(id) && !runs.some((r) => r.taskId === id);
    const resting = open.filter((t) => AT_REST.has(t.state));
    for (const id of rested) if (!resting.some((t) => t.id === id)) rested.delete(id);
    for (const id of warm.keys()) if (!resting.some((t) => t.id === id)) warm.delete(id);
    const candidates = resting.filter((t) => !rested.has(t.id) && unused(t));
    const low = diskIsLow(freeDisk, runs.length);
    const keep = !low && (freeDisk ?? 0) >= WARM_MIN_BYTES ? await Promise.all(candidates.map((t) => keepWarm(t, ctx.now()))) : [];
    if (stopped) return;
    const cameToRest = candidates.filter((t, i) => !keep[i] && unused(t) && store.task(t.id)?.state === t.state).map((t) => t.id);
    for (const id of cameToRest) {
      rested.add(id);
      warm.delete(id);
    }
    if (cameToRest.length) track(reclaim(cameToRest));
    if (!low || ctx.now() - reclaimedAt < RECLAIM_EVERY_MS) return;
    reclaimedAt = ctx.now();
    const before = freeGb();
    const idle = open.filter(unused).map((t) => t.id);
    await reclaim(idle);
    await read();
    if (!stopped) store.event({ type: 'workspace.reclaimed', level: 'warn', message: `Disk space ran low (${before} free): deleted the build output of ${idle.length} idle worktrees, ${freeGb()} are free now` });
  }

  const pendingMerges = createRepairQueue(store, ports.workspace);
  function schedule(): void {
    if (stopped) return;
    const started: Array<[Run, StartDecision]> = [];
    store.batch(() => {
      recover(false);
      store.backoffs.prune();
      const input = schedulerInput();
      for (const [id, reason] of pendingMerges(input)) {
        input.taskNotBefore[id] = Infinity;
        if (store.mustTask(id).stateReason !== reason) store.updateTask(id, { stateReason: reason });
        explained.add(id);
      }
      const inRun = new Set(input.activeRuns.map((r) => r.taskId));
      // a commit that already has its review needs no agent, so neither a free slot nor budget: publish it (or read its CI) right away
      const concluding = input.paused
        ? []
        : store.tasksInState('reviewing').filter(
            (t) => pipeline.reviewDone(t) && !busy.has(t.id) && !inRun.has(t.id) && input.now >= (input.taskNotBefore[t.id] ?? 0) && t.attempts < ctx.policy(t.repoId).retries.maxAttempts && store.repo(t.repoId)?.enabled,
          );
      for (const task of concluding) {
        input.taskNotBefore[task.id] = Infinity;
        track(pipeline.conclude(task.id));
      }
      const concluded = new Set(concluding.map((t) => t.id));

      for (const d of planDispatch(input, input.paused ? undefined : frequentConflicts(input.now))) {
        const task = store.task(d.taskId);
        if (!task || concluded.has(task.id)) continue;
        if (d.type === 'move') {
          if (canTransition(task.state, d.to)) store.transition(task.id, d.to, { reason: d.reason, data: d.blockedByTaskIds ? { blockedByTaskIds: d.blockedByTaskIds } : {} });
        } else if (d.type === 'explain') {
          store.updateTask(task.id, { stateReason: d.reason });
          explained.add(task.id);
        } else {
          const run = claim(d);
          if (run) started.push([run, d]);
        }
      }
    });
    for (const [run, d] of started) launch(run, d.reasoningEffort);
  }

  return {
    schedule, watchDisk, idle, recover, cancelRuns, occupied, quotaRestored,
    waitingForQuota: () => quotaUntil > ctx.now(),
    foreignHead,
    /** inside a control-plane step that has no run row (publishing, merging) */
    isBusy: (taskId: string) => busy.has(taskId),
    /** a worker of this task has not exited yet: whatever it still reports must find its task */
    hasWorker,
    settleCi: pipeline.settleCi,
    skipCi: pipeline.skipCi,
    takeOverRefusal: pipeline.takeOverRefusal,
    prepareTransfer: pipeline.prepareTransfer,
    markReady: pipeline.markReady,
    autoMerge: pipeline.autoMerge,
    checkConflict: pipeline.checkConflict,
    mayFix: pipeline.mayFix,
    resolveFailedCi: pipeline.resolveFailedCi,
    deleteMergedBranch: pipeline.deleteMergedBranch,
    askReporter: pipeline.askReporter,
    /** Posts review comments whose intent was recorded before the process ended. */
    replay(): void {
      for (const pending of store.publications.pending('comment')) track(pipeline.postReviewComment(pending.taskId));
    },
    /** Deletes a task's worktree, after the grace period when one of its workers was just stopped. */
    removeWorkspace(taskId: string): void {
      const remove = () =>
        ports.workspace.remove(taskId).catch((error) => {
          if (!stopped) store.event({ type: 'workspace.cleanup_failed', level: 'warn', taskId, message: `Could not remove the workspace: ${errorText(error)}` });
        });
      if (!hasWorker(taskId)) return track(remove());
      setTimeout(() => void remove(), WORKER_EXIT_GRACE_MS).unref();
    },
    liveTail: (taskId: string) => tails.get(taskId)?.lines,
    /** What the run working on a task has logged so far (its tail); null when none is working. */
    liveLog(taskId: string): { runId: string; lines: string[] } | null {
      const tail = tails.get(taskId);
      return tail ? { runId: tail.runId, lines: [...tail.lines] } : null;
    },
    onLog(listener: (taskId: string, runId: string, lines: string[]) => void): () => void {
      logListeners.add(listener);
      return () => void logListeners.delete(listener);
    },
    /** Cancels every run and stops applying results; in-flight adapter calls are aborted. */
    async stop(): Promise<void> {
      cancelRuns('The service is shutting down');
      stopped = true;
      // also runs whose lease was already taken away: their workers are still ours to stop
      for (const running of live.values()) running.controller.abort();
      if (heartbeat) clearInterval(heartbeat);
      // an adapter that ignores the abort must not block shutdown
      await Promise.race([idle(), new Promise((resolve) => setTimeout(resolve, 5_000).unref())]);
    },
  };
}
