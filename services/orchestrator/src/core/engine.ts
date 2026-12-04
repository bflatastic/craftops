import { randomUUID } from 'node:crypto';
import { AI_ROLES, ROLE_OUTPUT, ZERO_USAGE, addUsage, canTransition } from '@craftops/contracts';
import type { AgentRole, AgentRunRequest, AgentRunResult, FailureClass, Policy, Run, SchedulerDecision, SchedulerInput, Task, Usage } from '@craftops/contracts';
import { backoffMs, planDispatch, scopesOverlap } from '@craftops/scheduler';
import { redactSecrets } from '@craftops/worker';
import { createPipeline } from './pipeline';
import { outputSchema } from './prompts';
import type { RoleOutput } from './pipeline';
import type { Store, TransitionInput } from './store';
import type { CoreOptions, Ports } from './types';

/** What every internal module works with. */
export interface Ctx {
  opts: CoreOptions;
  store: Store;
  ports: Ports;
  now: () => number;
  /** effective policy of a repository; null = the global policy */
  policy: (repoId: string | null) => Policy;
  policyVersion: () => number;
  workflowMd: () => string;
  paused: () => boolean;
  spend: () => { todayUsd: number; monthUsd: number };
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
  controller: AbortController;
  /** true when the control plane ended the run itself (pause, cancel, new commits) */
  cancelled: boolean;
  reasoningEffort: StartDecision['reasoningEffort'];
  lastTouch: number;
}

/** A stage failure with its class; anything else thrown by a stage counts as `provider_error`. */
export class RunFailure extends Error {
  constructor(readonly failureClass: FailureClass, detail: string, readonly result: AgentRunResult | null = null) {
    super(detail);
  }
}
/** Thrown when a run finds out mid-stage that it no longer holds its lease. */
class Superseded extends Error {}

const HEARTBEAT_MS = 5_000;
/** An aborted agent process can outlive its abort by a few seconds; nothing else may use its worktree until then. */
const WORKER_EXIT_GRACE_MS = 8_000;
const LOG_TAIL_LINES = 500;
const isAi = (role: AgentRole) => (AI_ROLES as readonly AgentRole[]).includes(role);
const hasUsage = (u: Usage) => u.costUsd > 0 || u.inputTokens > 0 || u.outputTokens > 0;
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
export const errorText = (error: unknown) => redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 500);
export const outcome = (result: AgentRunResult | null): Partial<Run> => (result ? { usage: result.usage, sessionRef: result.sessionRef } : {});

export type Engine = ReturnType<typeof createEngine>;

export function createEngine(ctx: Ctx) {
  const { store, ports } = ctx;
  const live = new Map<string, LiveRun>();
  /** tasks inside a control-plane step that has no run row (publishing) */
  const busy = new Set<string>();
  /** tasks whose stateReason is a scheduler explanation, cleared when they start */
  const explained = new Set<string>();
  const inflight = new Set<Promise<unknown>>();
  const tails = new Map<string, string[]>();
  const logListeners = new Set<(taskId: string, runId: string, lines: string[]) => void>();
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

  function log(run: Run, line: string): void {
    const clean = redactSecrets(line);
    const tail = tails.get(run.taskId) ?? [];
    tail.push(clean);
    if (tail.length > LOG_TAIL_LINES) tail.splice(0, tail.length - LOG_TAIL_LINES);
    tails.set(run.taskId, tail);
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

  /** Sends work back to the implementer while the revision budget lasts, otherwise parks it for a human. */
  function revise(task: Task, reason: string, exhausted: string, input: TransitionInput = {}): void {
    if (task.revision < ctx.policy(task.repoId).review.maxRevisions) store.transition(task.id, 'revising', { ...input, reason, patch: { ...input.patch, revision: task.revision + 1 } });
    else store.transition(task.id, 'blocked', { ...input, reason: exhausted });
  }

  const holdsLease = (run: Run) => {
    const current = store.run(run.id);
    return current?.status === 'running' && current.fencingToken === run.fencingToken;
  };

  /** A result arrived for a run that no longer holds its lease: nothing is applied, but spend is still accounted. */
  function discard(run: Run, result: AgentRunResult | null): void {
    store.write(() => {
      const current = store.run(run.id);
      if (current && result && hasUsage(result.usage) && !hasUsage(current.usage)) {
        store.saveRun({ ...current, usage: result.usage });
        const task = store.task(run.taskId);
        if (task) store.updateTask(task.id, { usage: addUsage(task.usage, result.usage) });
      }
      if (!live.get(run.id)?.cancelled) {
        store.event({ type: 'run.discarded', level: 'warn', repoId: run.repoId, taskId: run.taskId, runId: run.id, message: `Late result from a superseded ${run.role} run was discarded`, data: { fencingToken: run.fencingToken } });
      }
    });
  }

  /** Ends a run as succeeded and applies its results in one transaction, only while the run still holds its lease. */
  function complete(run: Run, patch: Partial<Run>, apply: (task: Task) => void, result: AgentRunResult | null = null): boolean {
    return store.write(() => {
      const done = store.casRun(run, { status: 'succeeded', endedAt: store.iso(), ...outcome(result), ...patch });
      if (!done) {
        discard(run, result);
        return false;
      }
      if (done.provider !== 'none' && store.meta.get(`strikes:${done.provider}`) !== null) store.meta.set(`strikes:${done.provider}`, '0');
      const task = store.updateTask(run.taskId, { usage: addUsage(store.mustTask(run.taskId).usage, done.usage) });
      store.event({ type: 'run.finished', repoId: run.repoId, taskId: run.taskId, runId: run.id, actor: { kind: 'agent', id: run.provider }, message: `${capital(run.role)} run finished`, data: { sha: done.sha, costUsd: done.usage.costUsd } });
      apply(task);
      return true;
    });
  }

  /** A mid-run write (not the final one): refused once the lease is gone. */
  function step<R>(run: Run, fn: () => R): R {
    return store.write(() => {
      if (!holdsLease(run)) throw new Superseded();
      return fn();
    });
  }

  function failRun(run: Run, failureClass: FailureClass, detail: string, result: AgentRunResult | null): void {
    store.write(() => {
      const status = failureClass === 'timeout' ? 'timeout' : failureClass === 'cancelled' ? 'cancelled' : 'failed';
      const done = store.casRun(run, { status, failureClass, failureDetail: detail, endedAt: store.iso(), ...outcome(result) });
      if (!done) return discard(run, result);
      const task = store.updateTask(run.taskId, { usage: addUsage(store.mustTask(run.taskId).usage, done.usage) });
      store.event({ type: 'run.failed', level: 'warn', repoId: run.repoId, taskId: run.taskId, runId: run.id, message: `${capital(run.role)} run failed (${failureClass}): ${detail}`, data: { failureClass } });

      if (failureClass === 'rate_limit' || failureClass === 'quota') {
        const { backoffBaseSeconds, backoffMaxSeconds } = ctx.policy(task.repoId).retries;
        // consecutive limits on a provider back off further each time; a success resets the count
        const strikes = Number(store.meta.get(`strikes:${run.provider}`) ?? 0) + 1;
        store.meta.set(`strikes:${run.provider}`, String(strikes));
        const until = ctx.now() + Math.max(result?.retryAfterMs ?? 0, backoffMs(strikes, backoffBaseSeconds, backoffMaxSeconds));
        store.backoffs.set('provider', run.provider, until);
        store.backoffs.set('task', task.id, until);
        const reason = `${capital(run.provider)} ${failureClass === 'quota' ? 'quota is used up' : 'is rate limited'}; retrying after ${new Date(until).toISOString().slice(11, 16)} UTC`;
        // only work with nothing to lose goes back through the queue; a later stage waits in place
        if (run.stage === 'planning' && canTransition(task.state, 'rate_limited')) store.transition(task.id, 'rate_limited', { reason, runId: run.id });
        else store.updateTask(task.id, { stateReason: reason });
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
    running.controller.abort();
    const until = ctx.now() + WORKER_EXIT_GRACE_MS;
    if ((store.backoffs.all('task')[run.taskId] ?? 0) < until) store.backoffs.set('task', run.taskId, until);
  }

  function cancelRun(run: Run, detail: string): void {
    store.casRun(run, { status: 'cancelled', failureClass: 'cancelled', failureDetail: detail, endedAt: store.iso() });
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
        if (!store.casRun(run, { status: 'failed', failureClass: 'lease_lost', failureDetail: detail, endedAt: store.iso() })) return;
        store.event({ type: 'run.lease_lost', level: 'warn', repoId: run.repoId, taskId: run.taskId, runId: run.id, message: `${capital(run.role)} run lost its lease: ${detail}`, data: { fencingToken: run.fencingToken } });
        const task = store.task(run.taskId);
        if (task) consumeAttempt(task, detail, false, run.id);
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
      if (!task || busy.has(task.id) || ctx.paused()) return null;
      if (task.state !== d.stage && !(task.state === 'queued' && canTransition('queued', d.stage))) return null;
      const running = store.runningRuns();
      if (running.some((r) => r.taskId === task.id)) return null;
      const { concurrency } = ctx.policy(null);
      const used = running.filter((r) => isAi(r.role) === isAi(d.role)).length;
      if (used >= (isAi(d.role) ? concurrency.global : concurrency.validation)) return null;
      if (d.lockPaths.length && store.locks().some((l) => l.taskId !== task.id && l.repoId === task.repoId && scopesOverlap(d.lockPaths, l.paths))) return null;

      const at = store.iso();
      const run = store.insertRun({
        id: randomUUID(), taskId: task.id, repoId: task.repoId, role: d.role, stage: d.stage, provider: d.provider, model: d.model, status: 'running', failureClass: null, failureDetail: null,
        sha: task.headSha, fencingToken: store.nextFencingToken(), sessionRef: null, lastActivity: null, usage: ZERO_USAGE, startedAt: at, heartbeatAt: at, endedAt: null,
      });
      store.lock(task, d.lockPaths);
      if (task.state !== d.stage) store.transition(task.id, d.stage, { runId: run.id, patch: { policyVersion: ctx.policyVersion() } });
      else if (explained.has(task.id)) store.updateTask(task.id, { stateReason: null });
      explained.delete(task.id);
      store.event({ type: 'run.started', repoId: run.repoId, taskId: run.taskId, runId: run.id, message: `${capital(run.role)} run started${run.model ? ` on ${run.provider} (${run.model})` : ''}`, data: { stage: run.stage, fencingToken: run.fencingToken } });
      return run;
    });
  }

  function launch(run: Run, reasoningEffort: StartDecision['reasoningEffort']): void {
    const entry: LiveRun = { run, controller: new AbortController(), cancelled: false, reasoningEffort, lastTouch: -Infinity };
    live.set(run.id, entry);
    tails.set(run.taskId, []);
    heartbeat ??= setInterval(beat, HEARTBEAT_MS);
    heartbeat.unref();
    const stage: StageContext = { run, signal: entry.controller.signal, log: (line) => log(run, line) };
    track(
      pipeline.stages[run.role](stage)
        .catch((error) => {
          if (stopped) return;
          if (error instanceof Superseded) discard(run, null);
          else if (error instanceof RunFailure) failRun(run, error.failureClass, errorText(error), error.result);
          else failRun(run, 'provider_error', errorText(error), null);
        })
        .finally(() => {
          live.delete(run.id);
          if (!live.size && heartbeat) {
            clearInterval(heartbeat);
            heartbeat = null;
          }
          const tail = tails.get(run.taskId);
          tails.delete(run.taskId);
          if (tail?.length && !stopped) store.setArtifact(run.taskId, { logTail: tail });
        }),
    );
  }

  /** Calls the provider adapter for a run and returns its schema-checked answer. */
  async function agent<R extends AiRole>(
    { run, signal, log: emit }: StageContext,
    role: R,
    input: Pick<AgentRunRequest, 'cwd' | 'readOnly' | 'system' | 'prompt' | 'resumeSession'>,
  ): Promise<{ output: RoleOutput[R]; result: AgentRunResult }> {
    const adapter = ports.adapters[run.provider];
    if (!adapter) throw new RunFailure('auth', `No ${run.provider} adapter is configured`);
    const entry = live.get(run.id);
    const task = store.mustTask(run.taskId);
    const { budgets } = ctx.policy(task.repoId);
    const timeoutMs = budgets.perRunMinutes * 60_000;

    const touch = (patch: Partial<Run>) => {
      if (!entry || ctx.now() - entry.lastTouch < 1000) return;
      entry.lastTouch = ctx.now();
      store.casRun(run, { ...patch, heartbeatAt: store.iso() });
    };
    // the adapter enforces the limit itself; this catches one that does not come back
    let timedOut = false;
    const watchdog = setTimeout(() => {
      timedOut = true;
      entry?.controller.abort();
    }, timeoutMs + 15_000);
    watchdog.unref();

    let result: AgentRunResult;
    try {
      result = await adapter.run(
        {
          runId: run.id, role, model: run.model ?? '', ...(entry?.reasoningEffort && { reasoningEffort: entry.reasoningEffort }), ...input,
          outputSchema: outputSchema(role),
          limits: { maxTurns: budgets.perRunTurns, timeoutMs, maxCostUsd: Math.max(0, budgets.perTaskUsd - task.usage.costUsd) },
        },
        {
          signal,
          onEvent(event) {
            if (stopped) return;
            if (event.type === 'log') emit(event.line);
            else if (event.type === 'usage') touch({ usage: event.usage });
            else {
              emit(`[${event.name}] ${event.summary}`);
              touch({ lastActivity: redactSecrets(`${event.name}: ${event.summary}`).slice(0, 200) });
            }
          },
        },
      );
    } finally {
      clearTimeout(watchdog);
    }
    if (timedOut) throw new RunFailure('timeout', `No answer within ${budgets.perRunMinutes} minutes`, result);
    if (result.status !== 'succeeded') {
      const fallback: FailureClass = result.status === 'timeout' ? 'timeout' : result.status === 'cancelled' ? 'cancelled' : 'provider_error';
      throw new RunFailure(result.failureClass ?? fallback, result.failureDetail ?? `The ${run.provider} run ended as ${result.status}`, result);
    }
    const parsed = ROLE_OUTPUT[role].safeParse(result.output);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new RunFailure('invalid_output', `The agent's answer did not match the expected format${issue ? ` (${issue.path.join('.') || 'answer'}: ${issue.message})` : ''}`, result);
    }
    return { output: parsed.data as RoleOutput[R], result };
  }

  const pipeline = createPipeline(ctx, { agent, complete, step, revise, consumeAttempt, busy });

  /* ───── scheduler pass ───── */

  function schedulerInput(): SchedulerInput {
    const tasks = store.openTasks();
    const known = new Set(tasks.map((t) => t.id));
    // finished tasks matter only as dependencies: a cancelled one must block, not vanish
    const dependencies = [...new Set(tasks.flatMap((t) => t.dependsOn))].filter((id) => !known.has(id)).flatMap((id) => store.task(id) ?? []);
    const repos = store.repos();
    return {
      now: ctx.now(), paused: ctx.paused(), tasks: [...tasks, ...dependencies], repos, activeRuns: store.runningRuns(), locks: store.locks(),
      policies: Object.fromEntries(repos.map((r) => [r.id, ctx.policy(r.id)])), globalPolicy: ctx.policy(null), spend: ctx.spend(),
      providerBackoffUntil: store.backoffs.all('provider'), taskNotBefore: store.backoffs.all('task'),
    };
  }

  function schedule(): void {
    if (stopped) return;
    const started: Array<[Run, StartDecision]> = [];
    store.batch(() => {
      recover(false);
      store.backoffs.prune();
      for (const d of planDispatch(schedulerInput())) {
        const task = store.task(d.taskId);
        if (!task) continue;
        if (d.type === 'move') {
          if (canTransition(task.state, d.to)) store.transition(task.id, d.to, { reason: d.reason, data: d.blockedByTaskIds ? { blockedByTaskIds: d.blockedByTaskIds } : {} });
        } else if (d.type === 'explain') {
          store.updateTask(task.id, { stateReason: d.reason });
          explained.add(task.id);
        } else if (pipeline.readyToPublish(task)) {
          // the review already passed on this commit (crash or failed publish): go straight to the gate, spend no tokens
          track(pipeline.publish(task.id));
        } else {
          const run = claim(d);
          if (run) started.push([run, d]);
        }
      }
    });
    for (const [run, d] of started) launch(run, d.reasoningEffort);
  }

  return {
    schedule, idle, recover, cancelRuns, revise, track,
    publish: pipeline.publish,
    /** Deletes a task's worktree, after the grace period when one of its workers was just stopped. */
    removeWorkspace(taskId: string): void {
      const remove = () =>
        ports.workspace.remove(taskId).catch((error) => {
          if (!stopped) store.event({ type: 'workspace.cleanup_failed', level: 'warn', taskId, message: `Could not remove the workspace: ${errorText(error)}` });
        });
      if (![...live.values()].some((l) => l.run.taskId === taskId)) return track(remove());
      setTimeout(() => void remove(), WORKER_EXIT_GRACE_MS).unref();
    },
    liveTail: (taskId: string) => tails.get(taskId),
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
