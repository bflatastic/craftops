import { randomUUID } from 'node:crypto';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { backup as sqliteBackup } from 'node:sqlite';
import { FIXES_SENT, KIND_LABELS, PARKED_STATES, RuleFile, awaitsApproval, awaitsStart, canFollowUp, canRetry, canRunNow, canTransition, chatFilesProblem, fixTargets, isTerminal, mergedEarly, ownWork, repoSlug, resumeTarget, ruleFilesProblem, taskRef } from '@craftops/contracts';
import type { ActionResult, Actor, Change, Finding, NewTaskBody, Policy, PolicyDocument, PolicyIssue, PolicyUpdate, Repo, SendFixes, SendMessageBody, ServerStatus, SetupItem, Task, TaskAction, TaskState } from '@craftops/contracts';
import { DEFAULT_POLICY_YAML, DEFAULT_RULE_FILES, DEFAULT_WORKFLOW_MD, RULE_FILES_VERSION, resolvePolicy, upgradeRuleFiles, upgradeWorkflowMd } from '@craftops/policy';
import { heldAlone, scopesOverlap } from '@craftops/scheduler';
import { DEMO_POLICY_YAML, buildDemoSeed } from '@craftops/test-fixtures';
import type { DemoSeed } from '@craftops/test-fixtures';
import { migrate, openDb } from '../db';
import { attachmentDir, attachmentPath } from './chat';
import { createEngine, errorText } from './engine';
import { TRIAGE_DECLINED } from './pipeline';
import { followUpBrief } from './prompts';
import type { Ctx } from './engine';
import { MIGRATIONS } from './migrations';
import { INELIGIBLE, createReconciler } from './reconcile';
import { createReferences } from './references';
import { createRoadmaps } from './roadmap';
import { FRESH_TASK, SYSTEM, createStore } from './store';
import type { Core, CoreOptions } from './types';
import { usageReport, usageSummary } from './usage';

export type { Core, CoreOptions, ChangeBatch, Ports } from './types';

const DIRECTIVES_ADDED = 'directives_added';
const OWN_PRS_RELEASED = 'own_prs_released';
/** Why a task gave up when Claude Code's exit on a used-up plan was still read as an error (see the Claude adapter). */
const PLAN_USED_UP = /^Gave up after \d+ attempts: Claude Code returned an error result: You've hit your [\w -]*limit/;

export class PolicyError extends Error {
  constructor(readonly issues: PolicyIssue[]) {
    super(`Invalid policy: ${issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join('; ')}`);
    this.name = 'PolicyError';
  }
}

const DEFAULT_TICK_MS = 2_000;
/** How often every account's limits are read again. */
const ACCOUNTS_EVERY_MS = 5 * 60_000;
const SNAPSHOT_FINISHED_TASKS = 200;
const SNAPSHOT_FINISHED_RUNS = 50;
const SNAPSHOT_EVENTS = 100;
const TIMELINE_EVENTS = 500;
const words = (state: string) => state.replaceAll('_', ' ');
/** States in which a task rests, or works without its implementer: a new operator message sends it back to the implementer. */
const CHAT_RESTARTS: readonly TaskState[] = ['validating', 'reviewing', 'waiting_ci', 'ready_for_merge', ...PARKED_STATES];

export function createCore(opts: CoreOptions): Core {
  const now = opts.now ?? Date.now;
  const startedAt = new Date(now()).toISOString();
  const db = openDb(opts.dbPath);
  migrate(db, 'core', MIGRATIONS);
  const store = createStore(db, now);
  const { github, workspace, adapters } = opts.ports;
  const accounts = opts.ports.accounts ?? null;
  let stopped = false;

  /* ───── policy ───── */
  const effective = new Map<string | null, Policy>();
  const resolved = (overrideYaml: string | null) => resolvePolicy(store.policies.latest(null)?.yaml ?? DEFAULT_POLICY_YAML, overrideYaml);
  function policy(repoId: string | null): Policy {
    let found = effective.get(repoId);
    if (!found) {
      const result = resolved(repoId === null ? null : (store.repo(repoId)?.policyOverride ?? null));
      // every stored version was validated when it was written; an override that no longer merges falls back to the global policy
      if (!result.ok && repoId === null) throw new PolicyError(result.issues);
      effective.set(repoId, (found = result.ok ? result.policy : policy(null)));
    }
    return found;
  }
  const policyVersion = () => store.policies.latest(null)?.version ?? 0;
  const paused = () => store.meta.get('paused') === '1';

  const attachmentsDir = opts.attachmentsDir ?? (opts.dbPath === ':memory:' ? join(tmpdir(), `craftops-attachments-${randomUUID()}`) : join(dirname(opts.dbPath), 'attachments'));

  const ownRuleFiles = (repoId: string | null) => store.policies.latest(repoId)?.ruleFiles ?? [];

  const ctx: Ctx = {
    opts, store, now, policy, policyVersion, paused, attachmentsDir, ports: opts.ports,
    references: createReferences(github, now),
    workflowMd: () => store.policies.latest(null)?.workflowMd ?? DEFAULT_WORKFLOW_MD,
    // a fix a person wrote out is a defect to find and repair: the rules for issues, of which the ones for bug fixes are part
    ruleFiles: (repoId, kind) => [...ownRuleFiles(null), ...ownRuleFiles(repoId)].filter((file) => file.appliesTo === 'all' || file.appliesTo === (kind === 'fix' ? 'issue' : kind)),
    spend: () => usageSummary(store, policy(null), now()),
  };
  const engine = createEngine(ctx);
  // a finished task's worktree is no longer needed; the branch on GitHub, if any, is left alone
  store.feed.subscribe(({ changes }) => {
    for (const change of changes) if (change.entity === 'task' && isTerminal(change.data.state)) engine.removeWorkspace(change.data.id);
  });
  const reconciler = createReconciler(ctx, engine);
  const roadmaps = createRoadmaps(ctx, engine);

  /** Stops the task's run and parks the task until someone resumes it. */
  const pauseTask = (task: Task, detail: string, input: { actor?: Actor; reason: string }) => {
    engine.cancelRuns(detail, (run) => run.taskId === task.id);
    store.transition(task.id, 'paused', input);
  };
  // Esc, or the mouse in the corner: the person at the computer wants the screen, so the task that had it waits for them
  const stopListening = opts.ports.screen?.onTakenBack((runId) =>
    store.write(() => {
      const run = store.runningRuns().find((r) => r.id === runId);
      const task = run && store.task(run.taskId);
      if (task && canTransition(task.state, 'paused')) pauseTask(task, 'The screen was taken back', { reason: 'You took the screen back. Resume the task when it may use the screen again.' });
    }),
  );

  const serverStatus = (): ServerStatus => {
    const { concurrency } = policy(null);
    // a cancelled run whose worker is still exiting keeps its slot
    const holding = engine.occupied();
    const validationActive = holding.filter((r) => r.role === 'validate').length;
    return {
      version: opts.version, mode: opts.mode, paused: paused(), pausedReason: paused() ? store.meta.get('paused_reason') || null : null, startedAt, policyVersion: policyVersion(),
      slots: { aiLimit: concurrency.global, aiActive: holding.length - validationActive, validationLimit: concurrency.validation, validationActive },
    };
  };
  const serverChanged = () => store.changed({ entity: 'server', data: serverStatus() });
  const usageChange = (): Change => ({ entity: 'usage', data: usageSummary(store, policy(null), now()) });
  // slot counts and spend move whenever a run starts or ends
  store.feed.derived = (changes): Change[] =>
    changes.some((c) => c.entity === 'run' || c.entity === 'task_deleted') ? [{ entity: 'server', data: serverStatus() }, usageChange()] : [];

  /* ───── first start ───── */
  function loadDemoSeed(seed: DemoSeed): void {
    store.write(() => {
      seed.repos.forEach(store.seed.repo);
      seed.tasks.forEach(store.seed.task);
      // a seeded "running" run has no process behind it: leave it out and the scheduler dispatches that stage for real
      seed.runs.filter((run) => run.status !== 'running').forEach(store.seed.run);
      seed.checks.forEach(store.seed.check);
      seed.findings.forEach(store.seed.finding);
      // seq is handed out in insert order: oldest first, whatever order the seed lists them in
      [...seed.events].sort((a, b) => a.ts.localeCompare(b.ts)).forEach(store.seed.event);
      for (const [taskId, artifact] of Object.entries(seed.artifacts)) store.setArtifact(taskId, artifact);
      for (const lock of seed.locks) store.lock({ id: lock.taskId, repoId: lock.repoId }, lock.paths);
    });
  }
  store.write(() => {
    if (!store.policies.latest(null)) {
      const demo = opts.mode === 'demo' && resolvePolicy(DEMO_POLICY_YAML, null).ok;
      store.policies.add({ repoId: null, yaml: demo ? DEMO_POLICY_YAML : DEFAULT_POLICY_YAML, workflowMd: DEFAULT_WORKFLOW_MD, ruleFiles: DEFAULT_RULE_FILES, author: 'system', note: demo ? 'Demo preset' : 'Shipped defaults' });
    } else if (store.meta.get(DIRECTIVES_ADDED) !== String(RULE_FILES_VERSION)) {
      // a server from before the shipped directives existed gets them once, unless it already has rule files of its own;
      // one from an earlier version of them gets what changed, in the files nobody edited
      const global = store.policies.latest(null)!;
      const from = store.meta.get(DIRECTIVES_ADDED);
      const earlier = from !== null;
      const ruleFiles = earlier ? upgradeRuleFiles(global.ruleFiles, Number(from)) : global.ruleFiles.length ? global.ruleFiles : DEFAULT_RULE_FILES;
      const workflowMd = earlier && global.workflowMd !== null ? upgradeWorkflowMd(global.workflowMd) : global.workflowMd;
      if (ruleFiles !== global.ruleFiles || workflowMd !== global.workflowMd) store.policies.add({ ...global, ruleFiles, workflowMd, author: 'system', note: 'Updated the shipped directives' });
    }
    // once per version: editing or deleting them afterwards is the admin's choice
    store.meta.set(DIRECTIVES_ADDED, String(RULE_FILES_VERSION));
    // Once, for a server from before a person's own pull requests were fixed here: the ones that wait for their author,
    // who is that person, are reviewed again, and that review hands them to the fixer.
    if (store.meta.get(OWN_PRS_RELEASED) === null) {
      for (const task of store.tasks()) {
        if (task.kind !== 'pr_review' || task.contributorOwned || task.state !== 'changes_requested') continue;
        if (task.headSha !== null) store.publications.drop(task.id, 'comment', task.headSha);
        store.transition(task.id, 'queued', { reason: 'Your own pull request is fixed by CraftOps now — reviewing it again', patch: { reviewedSha: null, reviewVerdict: null } });
      }
      store.meta.set(OWN_PRS_RELEASED, '1');
    }
    // From before issues that are no work for an agent had a state of their own: what triage turned down leaves Blocked.
    // From before a used-up plan was told apart from an error: what gave up on one goes back to work, as after a retry.
    for (const task of store.tasks()) {
      if (task.state === 'blocked' && task.stateReason?.startsWith(TRIAGE_DECLINED)) store.transition(task.id, 'set_aside', { reason: task.stateReason });
      else if (task.state === 'failed' && PLAN_USED_UP.test(task.stateReason ?? '')) {
        store.backoffs.clear('task', task.id);
        store.transition(task.id, 'queued', { reason: 'Back in the queue by itself: it had stopped on a used-up plan, not on an error', patch: { attempts: 0 } });
      }
    }
    if (store.meta.get('paused') === null) store.meta.set('paused', opts.startPaused ? '1' : '0');
  });
  if (opts.mode === 'demo' && !store.repos().length && !store.taskCount()) loadDemoSeed(opts.ports.demoSeed ?? buildDemoSeed(now()));
  // whatever was running when the previous process ended has no worker any more
  engine.recover(true);
  engine.replay();

  /* ───── policy API ───── */
  function policyDocument(repoId: string | null): PolicyDocument {
    const row = store.policies.latest(repoId);
    return { repoId, version: row?.version ?? 0, yaml: row?.yaml ?? '', effective: policy(repoId), workflowMd: ctx.workflowMd(), ruleFiles: row?.ruleFiles ?? [] };
  }
  function updatePolicy(input: PolicyUpdate & { repoId: string | null }, actor: Actor): PolicyDocument {
    const { repoId, yaml } = input;
    const repo = repoId === null ? null : store.repo(repoId);
    if (repoId !== null && !repo) throw new PolicyError([{ path: 'repoId', message: 'This repository is not known to CraftOps.' }]);
    const result = repoId === null ? resolvePolicy(yaml, null) : resolved(yaml);
    if (!result.ok) throw new PolicyError(result.issues);
    // left out of the request: the rule files stay as they are
    const ruleFiles = input.ruleFiles?.map((file) => RuleFile.parse({ ...file, name: file.name.trim() })) ?? ownRuleFiles(repoId);
    const problem = ruleFilesProblem(ruleFiles);
    if (problem) throw new PolicyError([{ path: '', message: problem }]);
    store.write(() => {
      const row = store.policies.add({ repoId, yaml, workflowMd: repoId === null ? (input.workflowMd ?? ctx.workflowMd()) : null, ruleFiles, author: actor.id, note: input.note ?? null });
      if (repo) store.saveRepo({ ...repo, policyOverride: yaml.trim() ? yaml : null });
      effective.clear();
      roadmaps.policyChanged();
      store.event({ type: 'policy.updated', repoId, actor, message: `${repo ? `Policy override for ${repoSlug(repo)}` : 'Global policy'} updated to version ${row.version}`, data: { version: row.version, note: row.note } });
      serverChanged();
      // the budget shown next to the spend is one of the rules
      store.changed(usageChange());
    });
    return policyDocument(repoId);
  }

  /** A feature or a fix that a person asked for: numbered within its repository, and not waiting to be started. */
  function insertMadeHere(repo: Repo, kind: 'feature' | 'fix', fields: Pick<Task, 'title' | 'brief' | 'author' | 'priority'>): Task {
    const seq = `${kind}_seq:${repo.id}`;
    const number = Number(store.meta.get(seq) ?? 0) + 1;
    store.meta.set(seq, String(number));
    const at = store.iso();
    return store.insertTask({ ...FRESH_TASK, id: randomUUID(), repoId: repo.id, kind, number, url: `https://github.com/${repo.owner}/${repo.name}`, startedAt: at, policyVersion: policyVersion(), createdAt: at, ...fields });
  }

  /** What the review left open on a merged pull request becomes a fix of its own, and the findings go with it. */
  function followUp(task: Task, repo: Repo, open: Finding[], actor: Actor): void {
    const next = insertMadeHere(repo, 'fix', { title: `Follow-up to #${task.prNumber ?? task.number}: ${task.title}`, brief: followUpBrief(task, open), author: actor.id, priority: task.priority });
    store.note.set('followed_from', next.id, task.id);
    store.closeFindings(task.id);
    // the merged task says where its open points went, which is also the change both apps wait for
    store.updateTask(task.id, { stateReason: `${task.stateReason ? `${task.stateReason.replace(/\.$/, '')}. ` : ''}Followed up in ${taskRef(next)}` });
    store.event({ type: 'task.created', repoId: repo.id, taskId: next.id, actor, message: `${actor.kind === 'system' ? 'Started' : `${actor.id} asked for`} ${taskRef(next)} to follow up on ${taskRef(task)}: ${open.length === 1 ? 'the finding' : `the ${open.length} findings`} its review left open` });
  }

  /** Work that merged with findings its last review let through (`review.strictRounds`) is followed up without being asked. */
  function followUpMerged(): void {
    for (const id of store.note.tasks('follow_up')) {
      const task = store.task(id);
      if (task && !isTerminal(task.state)) continue;
      store.write(() => {
        store.note.set('follow_up', id, null);
        const repo = task && store.repo(task.repoId);
        const open = task ? store.findingsOf(id).filter((finding) => finding.status === 'open') : [];
        if (task && repo?.enabled && canFollowUp(task, open)) followUp(task, repo, open, SYSTEM);
      });
    }
  }

  /* ───── task actions ───── */
  function act(task: Task, action: TaskAction, actor: Actor): string | null {
    const already = `Task is already ${words(task.state)}`;
    const cancelRun = (detail: string) => engine.cancelRuns(detail, (run) => run.taskId === task.id);
    // an explicit go-ahead for this task: it no longer waits to be picked
    const started = { startedAt: task.startedAt ?? store.iso() };
    switch (action.action) {
      case 'start':
        if (!awaitsStart(task, store.repo(task.repoId))) return 'This task does not wait to be started';
        store.updateTask(task.id, { ...started, stateReason: null });
        store.event({ type: 'task.started', repoId: task.repoId, taskId: task.id, actor, message: `${taskRef(task)} was started by ${actor.id}` });
        return null;
      case 'run_now':
        if (!canRunNow(task, store.repo(task.repoId))) return 'This task does not wait to be started, or for a free agent';
        if (paused()) return 'Automation is paused. Resume it first.';
        store.note.set('run_now', task.id, store.iso());
        store.updateTask(task.id, { ...started, stateReason: null });
        store.event({ type: 'task.started', repoId: task.repoId, taskId: task.id, actor, message: `${taskRef(task)} was started by ${actor.id}, ahead of the agent limit` });
        return null;
      case 'approve':
        if (!awaitsApproval(task)) return 'This task does not wait for an approval';
        store.transition(task.id, 'queued', { actor, reason: `Approved by ${actor.id}`, patch: { attempts: 0, ...started } });
        return null;
      case 'pause':
        if (!canTransition(task.state, 'paused')) return already;
        pauseTask(task, 'Paused by an operator', { actor, reason: `Paused by ${actor.id}` });
        return null;
      case 'resume':
        if (task.state !== 'paused') return 'Task is not paused';
        store.transition(task.id, resumeTarget(task.pausedFrom), { actor, reason: `Resumed by ${actor.id}`, patch: started });
        return null;
      case 'cancel':
        if (!canTransition(task.state, 'cancelled')) return already;
        cancelRun('Cancelled by an operator');
        store.transition(task.id, 'cancelled', { actor, reason: `Cancelled by ${actor.id}` });
        return null;
      case 'retry':
      case 'take_over': {
        // someone else's pull request that waits for its author is fixed here instead: the same way back to work, under its own name
        const takeOver = action.action === 'take_over';
        const refusal = takeOver ? engine.takeOverRefusal(task) : canRetry(task) ? null : `Only a task that stopped can be retried; this task is ${words(task.state)}`;
        if (refusal) return refusal;
        // parked by reconciliation, which also releases it: a retry must not put ineligible work back in the queue
        if (task.stateReason?.startsWith(INELIGIBLE)) return `${task.stateReason}. It continues by itself once that changes.`;
        // a fresh attempt budget and no leftover backoff, or the scheduler would park it again at once.
        // An issue that never got a scope is triaged first: the scheduler sends it there from the queue.
        store.backoffs.clear('task', task.id);
        // A person asked, so the fix rounds start over too: without that a task parked at their limit is parked again by the next review.
        store.note.set('fix_gave_up', task.id, null);
        if (takeOver) store.note.set('taken_over', task.id, store.iso());
        // a pull request that was given back to its author is reviewed again, and that review hands it to the fixer
        if (task.state === 'changes_requested' && task.headSha !== null) store.publications.drop(task.id, 'comment', task.headSha);
        store.transition(task.id, 'queued', { actor, reason: takeOver ? `Taken over by ${actor.id}: fixed here instead of waiting for its author` : `Retry requested by ${actor.id}`, patch: { attempts: 0, revision: 0, ...started, ...(task.state === 'changes_requested' && { reviewedSha: null, reviewVerdict: null }) } });
        return null;
      }
      case 'follow_up': {
        // what the review left open on a merged pull request becomes a fix of its own, and the findings go with it
        const open = store.findingsOf(task.id).filter((finding) => finding.status === 'open');
        if (!canFollowUp(task, open)) return task.state === 'completed' ? 'The review left nothing open on this task to follow up on' : 'Only a task whose pull request is merged can be followed up';
        const repo = store.repo(task.repoId);
        if (!repo?.enabled) return 'Enable this repository first.';
        followUp(task, repo, open, actor);
        return null;
      }
      case 'skip_ci':
        return engine.skipCi(task, actor);
      case 'delete':
        // a worker that was stopped still reports back until it exits, and must find its task
        if (engine.isBusy(task.id) || engine.hasWorker(task.id)) return 'An agent is working on this task or was just stopped. Cancel it, wait a moment, then delete it.';
        store.deleteTask(task.id);
        engine.removeWorkspace(task.id);
        void rm(attachmentDir(attachmentsDir, task.id), { recursive: true, force: true }).catch(() => {});
        store.event({ type: 'task.deleted', level: 'warn', repoId: task.repoId, actor, message: `${taskRef(task)} was deleted by ${actor.id}, with its history` });
        return null;
      case 'reprioritize':
        if (isTerminal(task.state)) return already;
        store.updateTask(task.id, { priority: action.priority });
        store.event({ type: 'task.reprioritized', repoId: task.repoId, taskId: task.id, actor, message: `${taskRef(task)} priority changed from ${task.priority} to ${action.priority}`, data: { from: task.priority, to: action.priority } });
        return null;
    }
  }
  function taskAction(id: string, action: TaskAction, actor: Actor): ActionResult {
    try {
      const error = store.write(() => {
        const task = store.task(id);
        return task ? act(task, action, actor) : 'Task not found';
      });
      return { taskId: id, ok: error === null, error };
    } catch (error) {
      return { taskId: id, ok: false, error: errorText(error) };
    }
  }

  /** Snapshot the stopped workspace, then change both tasks atomically. No git or network calls inside the write. */
  async function sendFixes(id: string, input: SendFixes, actor: Actor): Promise<ActionResult> {
    const fail = (error: string): ActionResult => ({ taskId: id, ok: false, error });
    const source = store.task(id);
    const target = store.task(input.targetTaskId);
    if (!source || !target || !fixTargets(source, [target]).length) return fail('Choose unpublished, stopped work and a reviewed PR awaiting changes in the same repository.');
    if (source.headSha !== input.sourceHeadSha || target.headSha !== input.targetHeadSha) return fail('A commit changed. Refresh and select the PR again.');
    if (engine.foreignHead(source)) return fail('Someone else pushed to the source branch.');
    const busy = () => [id, target.id].some((key) => engine.isBusy(key) || engine.hasWorker(key));
    if (busy()) return fail('An agent is still working on one of these tasks. Wait for it to finish.');
    try {
      const repoPolicy = policy(source.repoId);
      const reference = await engine.prepareTransfer(source, target);
      return store.write(() => {
        if (source.version !== store.task(id)?.version || target.version !== store.task(target.id)?.version || busy() ||
          policy(source.repoId) !== repoPolicy || !store.repo(source.repoId)?.enabled || store.repo(source.repoId)?.mode !== 'draft_pr') {
          return fail('The tasks or repository changed. Refresh and select the PR again.');
        }
        const reason = `${FIXES_SENT}${target.number}. Original work kept here.`;
        const data = { sourceId: id, targetId: target.id, sourceSha: source.headSha, targetSha: target.headSha };
        if (source.state === 'paused') {
          store.updateTask(id, { stateReason: reason });
          store.event({ type: 'task.fixes_sent', repoId: source.repoId, taskId: id, actor, message: reason, data });
        } else store.transition(id, 'paused', { actor, reason, data });
        store.backoffs.clear('task', target.id);
        store.note.set('fix_gave_up', target.id, null);
        store.note.set('fix_up_to_date', target.id, null);
        store.note.set('fix_transfer', target.id, JSON.stringify(reference));
        store.transition(target.id, 'revising', {
          actor, reason: `Adapting fixes and tests from ${taskRef(source)} for PR #${target.number}`, data,
          patch: { attempts: 0, revision: 1, startedAt: target.startedAt ?? store.iso() },
        });
        return { taskId: target.id, ok: true, error: null };
      });
    } catch (error) {
      return fail(errorText(error));
    }
  }

  /* ───── chat ───── */

  /** Why a task takes no messages, in plain words; null when it does. */
  function chatClosed(task: Task): string | null {
    if (task.planRequest) return 'This plan is read-only. Start a proposed task to work with its agent.';
    if (!ownWork(task)) return task.kind === 'roadmap' ? 'Chat is for work CraftOps does itself. This task only reads the roadmap documents.' : 'Chat is for work CraftOps does itself. This task only reviews someone else’s pull request.';
    if (isTerminal(task.state)) return `This task is ${words(task.state)} and takes no more messages.`;
    if (engine.foreignHead(task)) return 'Someone else pushed to this branch, so CraftOps no longer changes it.';
    return null;
  }
  const chatResult = (taskId: string, error: string | null = null): ActionResult => ({ taskId, ok: error === null, error });
  const stopRunsOf = (taskId: string, detail: string) => engine.cancelRuns(detail, (run) => run.taskId === taskId);

  type Said = Pick<SendMessageBody, 'text' | 'attachments'>;
  /** The files a message arrives with, and what is wrong with them, if anything. */
  function filesOf(input: Said) {
    const files = input.attachments.map(({ name, mime, data }) => ({ name, mime: mime || 'application/octet-stream', bytes: Buffer.from(data, 'base64') }));
    return { files, problem: chatFilesProblem(files.map(({ name, mime, bytes }) => ({ name, mime, size: bytes.length }))) };
  }
  /** Puts an operator's message into a task's chat, for the next run of its implementer to read. `now`: the run in progress is stopped for it. */
  async function post(task: Task, input: Said & { now?: boolean }, files: ReturnType<typeof filesOf>['files'], actor: Actor, author: string): Promise<void> {
    const message = { id: randomUUID(), taskId: task.id, attachments: files.map(({ name, mime, bytes }) => ({ name, mime, size: bytes.length })) };
    // the files first: a message never names a file that is not there
    for (const [index, file] of files.entries()) {
      const path = attachmentPath(attachmentsDir, message, index);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, file.bytes);
    }
    store.write(() => {
      store.chat.add({ ...message, role: 'user', agent: null, author, text: input.text.trim(), status: 'queued', runId: null });
      store.event({ type: 'task.message', repoId: task.repoId, taskId: task.id, actor, message: `Message for ${taskRef(task)} from ${author}${input.now ? ', to be read at once' : ''}`, data: { messageId: message.id, attachments: files.length } });
      if (input.now) stopRunsOf(task.id, `Stopped to read a new message from ${author}`);
    });
    void tick().catch(report);
  }

  async function sendMessage(id: string, input: SendMessageBody, actor: Actor, author: string): Promise<ActionResult> {
    const task = store.task(id);
    const closed = task ? chatClosed(task) : 'Task not found';
    if (!task || closed) return chatResult(id, closed);
    const { files, problem } = filesOf(input);
    if (problem) return chatResult(id, problem);
    await post(task, input, files, actor, author);
    return chatResult(id);
  }

  /**
   * The task of an issue or pull request a person names by its number, sent to work the way its state allows. One with
   * no open task, cancelled or never picked up, is taken in from GitHub again: as started by them, so triage does not wait for their approval again.
   */
  async function itemTask(repo: Repo, number: number, said: boolean, actor: Actor): Promise<{ task: Task } | { error: string }> {
    const open = store.tasksIn(repo.id).find((t) => (t.kind === 'issue' || t.kind === 'pr_review') && t.number === number && !isTerminal(t.state));
    const taken = open ? { task: open, admitted: false } : await reconciler.takeIn(repo, number, actor);
    if ('error' in taken) return taken;
    return store.write(() => {
      const task = store.mustTask(taken.task.id);
      if (taken.admitted) {
        store.updateTask(task.id, { startedAt: store.iso() });
        store.event({ type: 'task.started', repoId: task.repoId, taskId: task.id, actor, message: `${taskRef(task)} was started by ${actor.id}` });
        return { task };
      }
      const closed = chatClosed(task);
      if (closed && said) return { error: closed };
      // sent to work the way its state allows. One that rests is woken by the message; with nothing said it is retried, or approved where it waits for that
      const error = awaitsStart(task, repo) ? act(task, { action: 'start' }, actor)
        : task.state === 'paused' ? act(task, { action: 'resume' }, actor)
        : said ? null
        : canRetry(task) ? act(task, { action: awaitsApproval(task) ? 'approve' : 'retry' }, actor)
        : `${task.kind === 'pr_review' ? 'Pull request' : 'Issue'} #${task.number} is already ${words(task.state)}. Write what you want changed, and it goes to the agent working on it.`;
      return error ? { error } : { task };
    });
  }

  /**
   * Work a person asks for themselves. A feature or a fix becomes a task of that kind, made from their words. An issue is
   * the open task of that issue, sent to work. What they wrote is the first message in the task's chat, except for a plan, which produces tasks awaiting manual start.
   */
  async function createTask(input: NewTaskBody, actor: Actor, author: string): Promise<ActionResult> {
    const repo = store.repo(input.repoId);
    if (!repo) return chatResult('', 'Repository not found');
    if (!repo.enabled) return chatResult('', 'Enable this repository first.');
    const { type } = input;
    if (type === 'plan') {
      const result = roadmaps.planTasks(repo, actor, input.text.trim());
      if (result.ok) void tick().catch(report);
      return result;
    }
    const { files, problem } = filesOf(input);
    if (problem) return chatResult('', problem);
    const text = input.text.trim();
    const said = text !== '' || files.length > 0;
    const outcome = type === 'issue' ? await itemTask(repo, input.issue!, said, actor) : store.write(() => {
      const task = insertMadeHere(repo, type, { title: input.title.replace(/\s+/g, ' '), brief: text || null, author, priority: 1 });
      store.event({ type: 'task.created', repoId: repo.id, taskId: task.id, actor, message: `${author} asked for ${KIND_LABELS[task.kind].toLowerCase()} ${task.number} in ${repoSlug(repo)}: ${task.title}` });
      return { task };
    });
    if ('error' in outcome) return chatResult('', outcome.error);
    if (said) await post(outcome.task, input, files, actor, author);
    else void tick().catch(report);
    return chatResult(outcome.task.id);
  }

  function sendQueuedNow(id: string, actor: Actor): ActionResult {
    const task = store.task(id);
    if (!task) return chatResult(id, 'Task not found');
    if (!store.chat.queued(id).length) return chatResult(id, 'No message is waiting.');
    store.write(() => {
      store.event({ type: 'task.message', repoId: task.repoId, taskId: id, actor, message: `Waiting messages for ${taskRef(task)} are read at once`, data: {} });
      stopRunsOf(id, 'Stopped to read the waiting messages');
    });
    void tick().catch(report);
    return chatResult(id);
  }

  function removeMessage(id: string, messageId: string): ActionResult {
    const message = store.chat.queued(id).find((m) => m.id === messageId);
    if (!message) return chatResult(id, 'That message was already read.');
    if (message.runId !== null && store.runningRuns().some((run) => run.id === message.runId)) return chatResult(id, 'The agent is already reading that message.');
    store.chat.remove(id, messageId);
    if (message.attachments.length) void rm(dirname(attachmentPath(attachmentsDir, message, 0)), { recursive: true, force: true }).catch(() => {});
    return chatResult(id);
  }

  /**
   * A task with an unanswered operator message goes back to the implementer as soon as nothing runs for it: that is the
   * end of the turn the message waited for. Once per newest message, so a turn that fails does not start over by itself.
   */
  function takeUpMessages(): void {
    if (paused()) return;
    const held = new Set(engine.occupied().map((run) => run.taskId));
    for (const id of store.chat.waiting()) {
      const task = store.task(id);
      const newest = store.chat.queued(id).at(-1);
      if (!task || !newest || held.has(id) || engine.isBusy(id) || !CHAT_RESTARTS.includes(task.state) || chatClosed(task) !== null) continue;
      // parked by reconciliation (a label, a disabled workflow), which also releases it: a message does not override that
      if (task.stateReason?.startsWith(INELIGIBLE) || !store.repo(task.repoId)?.enabled || store.note.get('chat_taken', id) === newest.id) continue;
      store.write(() => {
        store.note.set('chat_taken', id, newest.id);
        store.backoffs.clear('task', id);
        store.transition(id, 'queued', { reason: 'A new message from the operator', patch: { attempts: 0, revision: 0, startedAt: task.startedAt ?? store.iso() } });
      });
    }
  }

  /* ───── setup checklist ───── */
  async function setupHealth() {
    const repos = store.repos();
    const enabled = repos.filter((r) => r.enabled);
    const models = policy(null).models;
    const needed = new Set<string>([models.triage, models.plan, models.implement, models.revise, models.review, models.secondary].map(m => m.provider));
    if (models.allowComplexEscalation) needed.add(models.implementComplex.provider);
    if (policy(null).review.escalateComplexReview) needed.add(models.reviewComplex.provider);
    const item = (id: SetupItem['id'], label: string, status: SetupItem['status'], detail: string, action: string | null = null): SetupItem => ({ id, label, status, detail, action: status === 'ok' ? null : action });

    const githubItem = await github.botLogin().then(
      (login) => item('github', 'GitHub connection', 'ok', opts.mode === 'demo' ? `Simulated GitHub as ${login}` : `Connected as ${login}`),
      (error) => item('github', 'GitHub connection', 'error', `GitHub cannot be reached: ${errorText(error)}`, github.personal ? 'Run "gh auth status" on the server; if the sign-in changed, restart CraftOps.' : 'Check the GitHub App id, private key and installation in the server settings.'),
    );
    const provider = async (id: 'claude' | 'codex', label: string): Promise<SetupItem> => {
      const adapter = adapters[id];
      const required = needed.has(id);
      if (!adapter) return item(id, label, required ? 'error' : 'not_configured', `${label} is not configured.`, required ? `The rules assign work to ${label}: configure it, or change the models in the rules.` : `Optional: configure ${label} if you want to use it.`);
      const probe = await adapter.available().catch((error) => ({ ok: false, detail: errorText(error) }));
      return item(id, label, probe.ok ? 'ok' : required ? 'error' : 'warn', probe.detail, `Sign in to ${label} on the server, then check again.`);
    };
    const isolation = await workspace.capabilities().catch((error) => ({ container: false, detail: errorText(error) }));
    const commands = policy(null).validation.commands.length;
    const publishing = enabled.filter((r) => r.mode === 'draft_pr');

    const items: SetupItem[] = [
      item('server', 'Server', 'ok', `Running in ${opts.mode} mode${paused() ? ', automation paused' : ''}.`),
      githubItem,
      !repos.length
        ? item('repositories', 'Repositories', 'not_configured', 'No repositories are known yet.', 'Sync repositories from GitHub, then enable the ones CraftOps should work on.')
        : item('repositories', 'Repositories', enabled.length ? 'ok' : 'warn', `${enabled.length} of ${repos.length} repositories enabled.`, 'Enable at least one repository. Nothing is discovered or run until you do.'),
      await provider('claude', 'Claude'),
      await provider('codex', 'Codex'),
      item('isolation', 'Isolated validation', isolation.container ? 'ok' : 'warn', isolation.detail, 'Install Docker or Podman to validate contributor code in a container. Without it, community pull requests are inspected read-only.'),
      item('policy', 'Rules', commands ? 'ok' : 'warn', commands ? `Policy version ${policyVersion()} with ${commands} validation command${commands === 1 ? '' : 's'}.` : `Policy version ${policyVersion()} has no validation commands.`, 'Add your build and test commands under validation.commands in the rules, so changes are checked before review.'),
      item('push', 'Draft PR publishing', publishing.length ? 'ok' : 'warn', publishing.length ? `${publishing.length} enabled ${publishing.length === 1 ? 'repository allows' : 'repositories allow'} draft pull requests.` : 'Every enabled repository is read-only.', 'Switch a repository to "draft PR" mode to let CraftOps push its own branches and open draft pull requests.'),
    ];
    const ok = (id: SetupItem['id']) => items.find((i) => i.id === id)?.status === 'ok';
    const providersReady = items.every((i) => (i.id !== 'claude' && i.id !== 'codex') || !needed.has(i.id) || i.status === 'ok');
    return { items, liveReady: opts.mode === 'live' && ok('github') && ok('repositories') && providersReady };
  }

  /* ───── loop ───── */
  let accountsRead = -Infinity;
  let previousAccounts = accounts?.list() ?? [];
  accounts?.onChange(() => {
    if (stopped) return;
    const current = accounts.list();
    for (const account of current) {
      if (account.state !== 'ready' || account.outUntil !== null) continue;
      const old = previousAccounts.find((a) => a.id === account.id && a.email === account.email);
      if (old?.outUntil && old.limits.some((l) => l.percent >= 100 && account.limits.some((n) => n.label === l.label && n.percent < 100))) {
        engine.quotaRestored(account.provider);
      }
    }
    previousAccounts = current;
    store.batch(() => store.changed({ entity: 'accounts', data: current }));
  });
  let ticking: Promise<void> | null = null;
  let timer: NodeJS.Timeout | null = null;
  const tick = (): Promise<void> =>
    stopped
      ? Promise.resolve()
      : (ticking ??= (async () => {
          if (accounts && now() - accountsRead >= (engine.waitingForQuota() ? 60_000 : ACCOUNTS_EVERY_MS)) {
            const first = accountsRead === -Infinity;
            accountsRead = now();
            const refresh = accounts.refresh().catch(() => {});
            // Give the first quota snapshot a bounded head start. Later polls run in the background.
            if (first && policy(null).models.adaptive) {
              let timer: ReturnType<typeof setTimeout> | undefined;
              try {
                await Promise.race([refresh, new Promise<void>(resolve => { timer = setTimeout(resolve, 4_000); })]);
              } finally {
                clearTimeout(timer);
              }
            }
          }
          await reconciler.ifDue();
          takeUpMessages();
          followUpMerged();
          roadmaps.replenish();
          await engine.watchDisk();
          engine.schedule();
        })().finally(() => {
          ticking = null;
        }));
  const report = (error: unknown) => {
    if (!stopped) store.event({ type: 'core.error', level: 'error', message: `Scheduler pass failed: ${errorText(error)}` });
  };

  function setPaused(next: boolean, reason: string | null, actor: Actor): ServerStatus {
    store.write(() => {
      store.meta.set('paused', next ? '1' : '0');
      store.meta.set('paused_reason', reason ?? '');
      // the kill switch: runs end now, their tasks stay where they are and are dispatched again on resume
      if (next) engine.cancelRuns('Automation was paused');
      else engine.replay();
      store.event({ type: next ? 'server.paused' : 'server.resumed', level: next ? 'warn' : 'info', actor, message: next ? `Automation paused by ${actor.id}${reason ? `: ${reason}` : ''}` : `Automation resumed by ${actor.id}`, data: { reason } });
      serverChanged();
    });
    return serverStatus();
  }

  return {
    db,

    snapshot: () => {
      // read seq first: anything committed while reading is at worst replayed, never lost
      const seq = store.feed.seq();
      return {
        seq, server: serverStatus(), repos: store.repos(), tasks: [...store.openTasks(), ...store.recentlyFinishedTasks(SNAPSHOT_FINISHED_TASKS)],
        runs: [...store.runningRuns(), ...store.recentRuns(SNAPSHOT_FINISHED_RUNS)], usage: usageSummary(store, policy(null), now()), recentEvents: store.events({ limit: SNAPSHOT_EVENTS }),
        accounts: accounts?.list() ?? [],
      };
    },
    mergedPullRequests: store.mergedPullRequests,
    taskDetail(id) {
      const task = store.task(id);
      if (!task) return null;
      const artifact = store.artifact(id);
      const stale = (sha: string | null) => sha !== null && sha !== task.headSha;
      const blockedBy =
        task.state === 'waiting_scope_lock' ? store.locks().filter((l) => l.taskId !== id && l.repoId === task.repoId && scopesOverlap(heldAlone(task.scope, policy(task.repoId)), l.paths)).map((l) => l.taskId)
        : task.state === 'waiting_dependency' ? task.dependsOn.filter((dep) => {
            const on = store.task(dep);
            return on !== null && on.state !== 'completed' && !mergedEarly(on);
          })
        : [];
      return {
        task, timeline: store.events({ taskId: id, limit: TIMELINE_EVENTS }).reverse(), runs: store.runsOf(id), checks: store.checksOf(id), findings: store.findingsOf(id),
        changedFiles: artifact.changedFiles, diff: artifact.diff, logTail: engine.liveTail(id) ?? artifact.logTail, blockedByTaskIds: blockedBy,
        reviewStale: task.headSha !== null && (stale(task.reviewedSha) || stale(task.validatedSha)),
        messages: store.chat.of(id), chatClosed: chatClosed(task), runLogs: store.runLog.kept(id),
      };
    },
    runLog: (id, runId) => store.runLog.of(id, runId),
    createTask,
    taskAction, sendFixes,
    sendMessage, sendQueuedNow, removeMessage,
    attachment(id, messageId, index) {
      const message = store.chat.of(id).find((m) => m.id === messageId);
      const file = message?.attachments[index];
      return message && file ? { ...file, path: attachmentPath(attachmentsDir, message, index) } : null;
    },
    setPaused,

    events: (query) => store.events(query),
    usage: (days) => usageReport(store, policy(null), now(), days),

    policy: policyDocument,
    validatePolicy(repoId, yaml) {
      const result = repoId === null ? resolvePolicy(yaml, null) : resolved(yaml);
      return result.ok ? { ok: true, issues: [], effective: result.policy } : { ok: false, issues: result.issues, effective: null };
    },
    updatePolicy,
    policyHistory: (repoId) => store.policies.history(repoId).map(({ workflowMd: _workflowMd, ruleFiles: _ruleFiles, ...version }) => version),

    repos: () => store.repos(),
    patchRepo(id, patch, actor) {
      const repo = store.repo(id);
      if (!repo) return null;
      return store.write(() => {
        const { policyOverride, ...rest } = patch;
        // an override is policy: validated and versioned like any other policy change
        if (policyOverride !== undefined && (policyOverride ?? '') !== (repo.policyOverride ?? '')) updatePolicy({ repoId: id, yaml: policyOverride ?? '' }, actor);
        const enabling = !repo.enabled && patch.enabled === true;
        // a newly enabled repository is listed in full: the marker of an earlier time would hide what was deleted or missed since
        const settings = { ...store.repo(id)!, ...Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined)), ...(enabling && { lastSyncedAt: null }) };
        const next = store.saveRepo(roadmaps.update(repo, settings));
        if (repo.enabled && !next.enabled) engine.cancelRuns('Repository was disabled', (run) => run.repoId === id);
        // enabling is not starting: what is found is listed, and a task begins when a person starts it, unless the repository is set to start work by itself
        if (next.enabled) reconciler.markDirty(id);
        store.event({ type: 'repo.updated', repoId: id, actor, message: `${repoSlug(next)} settings changed`, data: { enabled: next.enabled, mode: next.mode, autoStart: next.autoStart, priority: next.priority, ...(patch.parity !== undefined && { parity: next.parity }) } });
        return next;
      });
    },
    readRoadmap: roadmaps.readRoadmap,
    async syncRepos(actor) {
      const listed = await github.listRepos();
      store.write(() => {
        const known = store.repos();
        for (const { owner, name, defaultBranch } of listed) {
          const existing = known.find((r) => r.owner === owner && r.name === name);
          if (existing?.defaultBranch === defaultBranch) continue;
          // new repositories start disabled and read-only: activation is always an explicit human step
          const added: Repo = { id: `${owner}--${name}`.toLowerCase(), owner, name, defaultBranch, enabled: false, mode: 'read_only', autoStart: false, parity: null, parityStatus: null, priority: 2, policyOverride: null, health: 'unknown', healthDetail: null, lastSyncedAt: null };
          store.saveRepo(existing ? { ...existing, defaultBranch } : added);
        }
        store.event({ type: 'repos.synced', actor, message: `Repository list synced from GitHub (${listed.length} visible)`, data: { count: listed.length } });
      });
      return store.repos();
    },

    setupHealth,
    accounts,
    ingestWebhook(event) {
      return store.write(() => {
        if (!store.recordDelivery(event.deliveryId)) return false;
        const repo = store.repos().find((r) => r.owner === event.repo.owner && r.name === event.repo.name);
        store.event({ type: 'github.webhook', repoId: repo?.id ?? null, actor: { kind: 'github', id: repoSlug(event.repo) }, message: `GitHub: ${event.kind} ${event.action}${event.number === null ? '' : ` #${event.number}`}`, data: { ...event }, correlationId: event.deliveryId });
        if (repo) reconciler.markDirty(repo.id);
        return true;
      });
    },
    audit: (event) => void store.event({ ...event, data: event.data ?? {} }),
    async backup(destDir) {
      await mkdir(destDir, { recursive: true });
      const path = join(destDir, `craftops-${new Date(now()).toISOString().replace(/[-:]|\.\d+/g, '')}.db`);
      await sqliteBackup(db, path);
      return { path, bytes: (await stat(path)).size };
    },

    onChange: store.feed.subscribe,
    changesSince: store.feed.since,
    onLog: engine.onLog,
    liveLog: engine.liveLog,

    tick,
    idle: engine.idle,
    start() {
      const every = opts.tickMs ?? DEFAULT_TICK_MS;
      if (stopped || timer || every <= 0) return;
      timer = setInterval(() => void tick().catch(report), every);
      timer.unref();
      void tick().catch(report);
    },
    async stop() {
      if (stopped) return;
      if (timer) clearInterval(timer);
      stopListening?.();
      await ticking?.catch(() => {});
      await engine.stop();
      stopped = true;
      accounts?.close();
      db.close();
    },
  };
}
