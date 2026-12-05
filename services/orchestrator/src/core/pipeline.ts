import { canTransition, isTerminal } from '@craftops/contracts';
import type { AgentRole, AgentRunRequest, AgentRunResult, Check, CiCheck, ImplementOutput, Policy, PublicationRequest, Repo, ReviewOutput, Run, Task, TriageOutput, ValidationResult, WorkItem } from '@craftops/contracts';
import { branchNameFor, checkPublication, matchesAny, renderTemplate } from '@craftops/policy';
import { scopesOverlap } from '@craftops/scheduler';
import { RunFailure, errorText } from './engine';
import type { Ctx, StageContext } from './engine';
import { attachmentDir, attachmentPath } from './chat';
import { SYSTEM_PROMPT, commitSubject, implementPrompt, publishable, reviewComment, reviewPrompt, thankable, triagePrompt, validationSummary } from './prompts';
import type { OperatorMessage, PullRequestContext } from './prompts';
import type { EventInput, TaskPatch, TransitionInput } from './store';

type AiRole = AgentRunRequest['role'];
export type RoleOutput = { triage: TriageOutput; implement: ImplementOutput; review: ReviewOutput };

/** Run-lifecycle helpers owned by the engine. */
export interface Runtime {
  agent<R extends AiRole>(stage: StageContext, role: R, input: Pick<AgentRunRequest, 'cwd' | 'readOnly' | 'system' | 'prompt' | 'resumeSession' | 'readDirs'>): Promise<{ output: RoleOutput[R]; result: AgentRunResult }>;
  complete(run: Run, patch: Partial<Run>, apply: (task: Task) => void, result?: AgentRunResult | null): boolean;
  step<R>(run: Run, fn: () => R): R;
  revise(task: Task, reason: string, exhausted: string, input?: TransitionInput): void;
  stepFailed(taskId: string, what: string, error: unknown): void;
  foreignHead(task: Task): boolean;
  /** masks credentials in text that is stored whole, such as the diff shown to clients */
  redact(text: string): string;
  busy: Set<string>;
}

type CheckInput = Omit<Check, 'id' | 'taskId' | 'sha' | 'source'>;
type CiStatus = Pick<CiCheck, 'name' | 'status' | 'required'>;
const GITHUB = { kind: 'github', id: 'github' } as const;
const REVIEW_MARKER = 'review-summary';
/** what the marker was before the service stopped naming itself on GitHub: such a comment is still updated in place */
const OLD_REVIEW_MARKERS = ['craftops-review'];
const short = (sha: string) => sha.slice(0, 7);
const VERDICT_WORDS = { approve: 'Approved.', request_changes: 'Changes requested.', needs_human: 'This needs a person.' } as const;
const firstLine = (text: string) => (text.split(/\r?\n/, 1)[0] ?? '').trim().slice(0, 72);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
/** shortcut: only "#12" in the same repository is followed, read "owner/name#12" too once work spans repositories */
const NUMBER_REFERENCE = /(?<![\w/])#(\d{1,7})\b/g;
const MAX_REFERENCED = 6;

const MERGED_EARLY = 'was merged before CraftOps had marked it ready';
export const mergedEarlyReason = (prNumber: number) => `Pull request #${prNumber} ${MERGED_EARLY}`;
/** `completed` is only reachable from `ready_for_merge`, so a task merged earlier ends as `closed`; for its dependents the work is done all the same. */
export const mergedEarly = (task: Task) => task.state === 'closed' && (task.stateReason?.endsWith(MERGED_EARLY) ?? false);

/** Check names come from workflow files a contributor controls: one bounded line each. */
export const cleanCi = (checks: CiCheck[]): CiCheck[] => checks.map((c) => ({ ...c, name: c.name.replace(/\s+/g, ' ').trim().slice(0, 100) || '(unnamed check)' }));
const ciToCheck = (check: CiCheck, finishedAt: string): CheckInput => ({
  name: check.name, required: check.required, status: check.status, command: null, durationMs: null, outputTail: null, url: check.url, finishedAt: check.status === 'pending' ? null : finishedAt,
});
const localToCheck = (result: ValidationResult, finishedAt: string): CheckInput => ({
  name: result.name, required: result.required, status: result.status, command: result.command, durationMs: result.durationMs, outputTail: result.outputTail, url: null, finishedAt,
});

/** The checks that decide: the required ones, or every reported check when the repository marks none as required. */
const deciding = <C extends CiStatus>(ci: C[]): C[] => (ci.some((c) => c.required) ? ci.filter((c) => c.required) : ci);
/**
 * What CI says about a commit. Green needs positive evidence: at least one deciding check passed, none failed, none pending.
 * A required check that has not reported arrives here as `pending` (the GitHub port adds it), so it can never be overlooked.
 */
export function ciVerdict(ci: CiStatus[], at: string): { status: 'passed' | 'failed' | 'pending'; detail: string } {
  const relevant = deciding(ci);
  const names = (status: CiStatus['status']) => relevant.filter((c) => c.status === status).map((c) => c.name).join(', ');
  if (names('failed')) return { status: 'failed', detail: names('failed') };
  const waiting = !relevant.length ? `no checks reported yet for ${at}. If this repository has no CI, turn off validation.requireCi in its rules and add validation commands there` : names('pending') ? `${names('pending')} still running` : !names('passed') ? 'every check was skipped' : null;
  return waiting === null ? { status: 'passed', detail: names('passed') } : { status: 'pending', detail: waiting };
}

const SCOPE_ENTRY = /^[\w@.+-]+(?:\/[\w@.+-]+)*\/?$/;
/**
 * Triage scope comes from a model reading untrusted text, and it becomes a lock: only plain repository-relative prefixes
 * survive. A glob is cut back to the directory above it (a lock is a prefix, so "src/*.ts" would lock nothing). If any
 * entry is unusable the whole repository is reserved, which is slow but never unsafe.
 */
export const cleanScope = (scope: string[]): string[] => {
  const paths = scope.map((raw) => {
    const path = raw.trim().replaceAll('\\', '/').replace(/^(\.\/)+|^\/+/, '');
    const glob = path.search(/[*?[{]/);
    return glob < 0 ? path : path.slice(0, path.lastIndexOf('/', glob) + 1);
  });
  const usable = paths.every((p) => p.length <= 200 && SCOPE_ENTRY.test(p) && !p.split('/').includes('..'));
  return usable && paths.length > 0 && paths.length <= 30 ? [...new Set(paths)] : ['*'];
};
/** Shared files (lockfiles, migrations) are reserved by their policy pattern, so two tasks touching them never run together. */
const withCoarseLocks = (paths: string[], policy: Policy): string[] => [...new Set([...paths, ...policy.paths.coarseLock.filter((glob) => paths.some((p) => matchesAny(p, [glob])))])];

export function createPipeline(ctx: Ctx, rt: Runtime) {
  const { store } = ctx;
  const { github, workspace } = ctx.ports;

  const repoOf = (task: Task): Repo => {
    const repo = store.repo(task.repoId);
    if (!repo) throw new Error(`Task ${task.id} belongs to an unknown repository`);
    return repo;
  };
  const itemOf = async (task: Task, repo: Repo) => {
    const item = await github.getWorkItem(repo, task.number);
    if (!item) throw new RunFailure('provider_error', `#${task.number} was not found on GitHub`);
    return item;
  };
  /** What was said on a pull request, what its description refers to, and the other open work: a review judges the change against all of it. */
  async function pullRequestContext(task: Task, repo: Repo, item: WorkItem): Promise<PullRequestContext> {
    const numbers = [...new Set([...(item.pr?.linkedIssues ?? []), ...[...item.body.matchAll(NUMBER_REFERENCE)].map((match) => Number(match[1]))])].filter((n) => n !== item.number).slice(0, MAX_REFERENCED);
    const [self, discussion, referenced] = await Promise.all([github.botLogin(), github.getPullRequestDiscussion(repo, item.number), Promise.all(numbers.map((n) => github.getWorkItem(repo, n)))]);
    return { author: thankable(item.author, self), self, discussion, referenced: referenced.filter((found) => found !== null), open: store.tasksIn(repo.id).filter((t) => t.id !== task.id && !isTerminal(t.state)), conflictsWith: item.pr?.mergeable === false ? item.pr.baseRef : null };
  }
  /** The operator's line for an author they never replied to. A task whose comment carried it keeps it, whatever is answered elsewhere later. */
  async function firstContactNote(task: Task, repo: Repo, author: string | null): Promise<string> {
    const note = ctx.policy(repo.id).publishing.firstContactNote.trim();
    if (!note || author === null) return '';
    if (store.note.get('first_contact', task.id) === null) {
      // unsure means no: a repeated invitation is worse than a missing one
      if (await github.repliedBefore(repo, author, task.number).catch(() => true)) return '';
      store.note.set('first_contact', task.id, '1');
    }
    return note;
  }
  /* ───── chat ───── */

  /** The operator's messages for a prompt, with the files attached to them. `runId` is the run that has to answer the ones it took. */
  const operatorMessages = (taskId: string, runId: string | null = null): OperatorMessage[] =>
    store.chat.of(taskId).filter((m) => m.role === 'user').map((m) => ({ text: m.text, fresh: runId !== null && m.status === 'queued' && m.runId === runId, files: m.attachments.map((_, index) => attachmentPath(ctx.attachmentsDir, m, index)) }));
  /** the folder holding those files, when there are any */
  const readDirs = (taskId: string): string[] => (store.chat.of(taskId).some((m) => m.attachments.length) ? [attachmentDir(ctx.attachmentsDir, taskId)] : []);
  /** What an agent reports at the end of its run joins the task's chat. Called inside the run's final write. */
  const agentSays = (run: Run, text: string | null | undefined) => {
    if (text?.trim()) store.chat.add({ taskId: run.taskId, role: 'agent', agent: run.role, author: run.provider, text: text.trim(), attachments: [], status: 'delivered', runId: run.id });
  };

  /** A commit CraftOps did not write (a contributor's PR, or someone's push to the bot branch): looked at, never executed on the host, never changed. */
  const inspecting = (task: Task) => task.kind === 'pr_review' || rt.foreignHead(task);
  /** the pull request whose head is the task's commit, when someone else can move it */
  const watchedPr = (task: Task) => (task.kind === 'pr_review' ? task.number : rt.foreignHead(task) ? task.prNumber : null);

  /** Bot branch based on the default branch for the bot's own work; a detached checkout of the exact commit for inspection. */
  async function openWorkspace(task: Task, repo: Repo, policy: Policy) {
    const access = await github.gitAccess(repo);
    const branch = task.branch ?? branchNameFor(task, policy);
    const ws = await workspace.prepare({
      taskId: task.id, repo: { owner: repo.owner, name: repo.name }, cloneUrl: access.url, authHeader: access.authHeader,
      baseRef: (task.kind === 'pr_review' && task.baseRef) || repo.defaultBranch, branch, ...(inspecting(task) && task.headSha ? { checkoutSha: task.headSha } : {}),
    });
    return { ...ws, branch, access };
  }

  type Workspace = Awaited<ReturnType<typeof openWorkspace>>;

  /**
   * Evidence must describe the commit, not the directory. Anything lying uncommitted in the worktree (left by a stopped
   * agent, or written by the checks themselves) is committed first, the only way to see it, so HEAD no longer matches
   * the recorded commit. An inspection checkout is then put back on that commit. On the bot's own branch nothing can be
   * put back: null, and the caller parks the task. The stray commit is never published, because it was never reviewed.
   */
  async function cleanAt(task: Task, repo: Repo, policy: Policy, ws: Workspace): Promise<Workspace | null> {
    const stray = await workspace.commitAll(ws.path, 'chore: uncommitted files found in the workspace');
    if ((stray?.sha ?? ws.headSha) === task.headSha) return ws;
    const again = inspecting(task) ? await openWorkspace(task, repo, policy) : null;
    return again?.headSha === task.headSha ? again : null;
  }
  const parkDirty = (run: Run, task: Task) =>
    void rt.complete(run, {}, () => void store.transition(task.id, 'blocked', {
      runId: run.id,
      reason: `The workspace holds changes that are not part of ${task.headSha ? `commit ${short(task.headSha)}` : 'a recorded commit'}, so checks and review would not describe it — needs human review`,
    }));

  /* ───── CI ───── */

  /**
   * Records what CI says about `sha` and moves the task accordingly: after a review of a commit someone else owns, and
   * on every reconciliation for tasks that wait for CI or were already marked ready. Nothing stays "ready" on a commit
   * whose deciding checks are failed or pending.
   */
  function settleCi(taskId: string, sha: string, ci: CiCheck[], input: TransitionInput = { actor: GITHUB }): void {
    store.write(() => {
      const task = store.task(taskId);
      if (!task || task.headSha !== sha || (task.state !== 'reviewing' && task.state !== 'waiting_ci' && task.state !== 'ready_for_merge')) return;
      const { requireCi } = ctx.policy(task.repoId).validation;
      const known = store.checksOf(taskId).filter((c) => c.sha === sha && c.source === 'ci');
      const unchanged = known.length === ci.length && ci.every((c) => known.some((k) => k.name === c.name && k.status === c.status && k.required === c.required));
      const checks = unchanged ? known : store.setChecks(taskId, sha, 'ci', ci.map((c) => ciToCheck(c, store.iso())));
      const at = short(sha);
      const others = inspecting(task);
      const verdict = requireCi ? ciVerdict(ci, at) : { status: 'passed' as const, detail: '' };
      const next: TransitionInput = { ...input, data: { ...input.data, sha, checkIds: checks.map((c) => c.id) } };

      if (verdict.status === 'passed') {
        const reason = task.kind === 'pr_review' ? `Review ${requireCi ? 'and CI ' : ''}passed on ${at} — ready for a maintainer` : `CI passed on ${at} — ready for a human to review and merge`;
        if (task.state !== 'ready_for_merge') store.transition(taskId, 'ready_for_merge', { ...next, reason });
        return;
      }
      const failed = verdict.status === 'failed';
      const problem = failed ? `CI failed on ${at}: ${verdict.detail}` : `Waiting for CI: ${verdict.detail}`;
      // the bot fixes its own commit; a commit someone else owns waits for them
      if (failed && !others) return rt.revise(task, problem, `CI still failing after ${plural(task.revision, 'revision')}: ${verdict.detail}`, next);
      const reason = failed ? `${problem} — waiting for a new commit` : problem;
      // same commit, same review: only the CI evidence is gone, so nothing is re-implemented or re-reviewed
      if (task.state === 'ready_for_merge') return void store.transition(taskId, 'waiting_ci', { ...next, reason });
      if (task.state === 'reviewing') {
        // the state machine reaches `waiting_ci` only through `draft_pr`
        if (!canTransition(task.state, 'waiting_ci')) store.transition(taskId, 'draft_pr', { ...next, reason: `Reviewed at ${at}; its pull request is open` });
        store.transition(taskId, 'waiting_ci', { ...next, reason });
      } else if (task.stateReason !== reason) store.updateTask(taskId, { stateReason: reason });
    });
  }

  /* ───── triage ───── */

  async function triage(stage: StageContext): Promise<void> {
    const { run } = stage;
    const task = store.mustTask(run.taskId);
    const repo = repoOf(task);
    const policy = ctx.policy(repo.id);
    const siblings = () => store.tasksIn(repo.id).filter((t) => t.kind === 'issue' && t.number !== task.number);
    const item = await itemOf(task, repo);
    const { output, result } = await rt.agent(stage, 'triage', {
      cwd: null, readOnly: true, system: SYSTEM_PROMPT.triage(ctx.ruleFiles(repo.id, task.kind)), resumeSession: null,
      prompt: triagePrompt(item, repo, siblings().filter((t) => canTransition(t.state, 'cancelled')), operatorMessages(task.id)),
    });

    rt.complete(run, {}, (current) => {
      if (!output.eligible) {
        agentSays(run, output.ineligibleReason ?? 'This is not something I can do by myself.');
        return void store.transition(task.id, 'blocked', { runId: run.id, reason: `Triage: ${firstLine(output.ineligibleReason ?? '') || 'not suitable for automation'}` });
      }
      const others = siblings();
      // a duplicate or dependency the service does not track is a guess, not a fact
      if (output.duplicateOf !== null && others.some((t) => t.number === output.duplicateOf)) {
        return void store.transition(task.id, 'superseded', { runId: run.id, reason: `Duplicate of #${output.duplicateOf}` });
      }
      const byId = new Map(others.map((t) => [t.id, t]));
      const reaches = (from: Task, target: string, seen = new Set<string>()): boolean =>
        from.dependsOn.some((id) => id === target || (!seen.has(id) && seen.add(id) && byId.has(id) && reaches(byId.get(id)!, target, seen)));
      // never create a cycle: two tasks waiting on each other would wait forever
      const dependsOn = others.filter((t) => output.dependsOn.includes(t.number) && !reaches(t, task.id)).map((t) => t.id);
      const patch: TaskPatch = { scope: withCoarseLocks(cleanScope(output.scope), policy), complexity: output.complexity, dependsOn, plan: output.summary };
      // a retried task is triaged where it stands: the scheduler takes it from `queued` once it has a scope
      if (canTransition(current.state, 'triaged')) store.transition(task.id, 'triaged', { runId: run.id, reason: 'Triage complete', data: { classification: output.classification }, patch });
      else store.updateTask(task.id, { ...patch, stateReason: 'Triage complete' });
    }, result);
  }

  /* ───── implement / revise ───── */

  async function implement(stage: StageContext): Promise<void> {
    const { run } = stage;
    const task = store.mustTask(run.taskId);
    const repo = repoOf(task);
    const policy = ctx.policy(repo.id);
    const foreign = rt.foreignHead(task);
    const ws = await openWorkspace(task, repo, policy);
    if (foreign && ws.headSha !== task.headSha) throw new RunFailure('validation', 'The workspace is not at the commit that was pushed to the branch');

    const evidence = store.checksOf(task.id).filter((c) => c.sha === task.headSha);
    const failedChecks = [...evidence.filter((c) => c.source === 'local' && c.required), ...deciding(evidence.filter((c) => c.source === 'ci'))].filter((c) => c.status === 'failed');
    const findings = task.reviewedSha === task.headSha && task.reviewVerdict === 'request_changes' ? store.findingsOf(task.id).filter((f) => f.status === 'open') : [];
    const hasWork = task.headSha !== null && ws.headSha === task.headSha && ws.headSha !== ws.baseSha;
    // work that is already committed and has nothing to fix (parked for a scope lock, crash, re-queue) is not redone; someone else's commit is never built on
    // operator messages waiting for an answer. Someone else's commit is never built on, so there they keep waiting.
    const asked = foreign ? 0 : store.chat.queued(task.id).length;
    const needsAgent = !foreign && (run.stage === 'revising' || !hasWork || failedChecks.length > 0 || findings.length > 0 || asked > 0);

    rt.step(run, () => {
      const patch: TaskPatch = { branch: ws.branch, baseRef: repo.defaultBranch, baseSha: ws.baseSha };
      if (store.mustTask(task.id).state === 'planning') store.transition(task.id, 'implementing', { runId: run.id, patch });
      else store.updateTask(task.id, patch);
      if (asked) store.chat.take(task.id, run.id);
    });
    /** The run's messages leave the queue and its answer joins the chat, in the run's final write. */
    const say = (text: string | null | undefined) => {
      store.chat.answered(task.id, run.id);
      agentSays(run, text);
    };

    let output: ImplementOutput | null = null;
    let result: AgentRunResult | null = null;
    if (needsAgent) {
      const item = await itemOf(task, repo);
      ({ output, result } = await rt.agent(stage, 'implement', {
        cwd: ws.path, readOnly: false, system: SYSTEM_PROMPT.implement(ctx.workflowMd(), ctx.ruleFiles(repo.id, task.kind)), prompt: implementPrompt({ item, repo, task, findings, failedChecks, operator: operatorMessages(task.id, run.id) }),
        resumeSession: store.runsOf(task.id).find((r) => r.role === 'implement' && r.sessionRef)?.sessionRef ?? null, readDirs: readDirs(task.id),
      }));
      const question = output.needsHuman;
      if (question) {
        const reason = `The agent stopped and asks for a human: ${firstLine(question)}`;
        return void rt.complete(run, {}, () => {
          say(question);
          store.transition(task.id, 'blocked', { runId: run.id, reason });
        }, result);
      }
      await workspace.commitAll(ws.path, renderTemplate(policy.publishing.commitFormat, { type: output.commitType, summary: commitSubject(output.summary), issue: String(task.number) }));
    }
    const head = await workspace.headSha(ws.path);
    const diff = await workspace.diff(ws.path, ws.baseSha);
    const answer = output?.reply ?? output?.summary;
    // a question was answered and nothing was open to fix: the commit and its evidence stand, and the task goes on from them
    const onlyAnswered = asked > 0 && run.stage !== 'revising' && !failedChecks.length && !findings.length;
    if (!diff.files.length || (needsAgent && head === ws.headSha && !onlyAnswered)) {
      const reason = asked && !diff.files.length ? 'The agent answered without changing anything — write in the chat to continue' : `${run.stage === 'revising' ? 'The revision' : 'The agent'} produced no changes — needs human review`;
      return void rt.complete(run, {}, () => {
        say(answer);
        store.transition(task.id, 'blocked', { runId: run.id, reason });
      }, result);
    }

    rt.complete(run, { sha: head }, (current) => {
      say(answer);
      store.setArtifact(task.id, { diff: rt.redact(diff.patch), changedFiles: diff.files });
      const paths = diff.files.map((f) => f.path);
      // the plan describes the commit: an answer that changed nothing leaves it as it is
      const patch: TaskPatch = { headSha: head, baseSha: ws.baseSha, ...(output && head !== task.headSha && { plan: `${output.summary}\n\n${output.plan}`.trim() }) };
      const restricted = paths.filter((p) => matchesAny(p, policy.paths.restricted));
      if (restricted.length) {
        return void store.transition(task.id, 'blocked', { runId: run.id, patch, reason: `Change touches restricted path ${restricted.join(', ')} — needs human review` });
      }
      // what the change really touched, beyond what triage predicted
      const outside = withCoarseLocks(paths, policy).filter((p) => !scopesOverlap([p], current.scope));
      if (outside.length) {
        patch.scope = [...current.scope, ...outside];
        const holders = store.locks().filter((l) => l.taskId !== task.id && l.repoId === task.repoId && scopesOverlap(outside, l.paths)).map((l) => store.mustTask(l.taskId));
        if (holders.length) {
          // the commit stays in the workspace; the task continues from it once the files are free
          const reason = `Waiting for ${holders.map((t) => `#${t.number} "${t.title}"`).join(', ')} to release ${outside.slice(0, 3).join(', ')}${outside.length > 3 ? ', …' : ''}`;
          return void store.transition(task.id, 'waiting_scope_lock', { runId: run.id, patch, reason, data: { blockedByTaskIds: holders.map((t) => t.id) } });
        }
        store.lock(current, outside);
      }
      store.transition(task.id, 'validating', { runId: run.id, patch, data: { sha: head, files: paths.length } });
    }, result);
  }

  /* ───── validate (deterministic) ───── */

  async function validate(stage: StageContext): Promise<void> {
    const { run, signal, log } = stage;
    const task = store.mustTask(run.taskId);
    const repo = repoOf(task);
    const policy = ctx.policy(repo.id);
    const { commands, runContributorCode } = policy.validation;
    const ws = await cleanAt(task, repo, policy, await openWorkspace(task, repo, policy));
    const head = task.headSha;
    if (!ws || head === null) return parkDirty(run, task);
    const skipped = (outputTail: string): CheckInput => ({ name: 'validation', required: false, status: 'skipped', command: null, durationMs: null, outputTail, url: null, finishedAt: store.iso() });

    if (!inspecting(task)) {
      // the bot's own branch: trusted enough for the host runner
      const results = commands.length ? await workspace.validate(ws.path, commands, { runner: 'host', signal, onLog: log }) : null;
      rt.complete(run, { sha: head }, (current) => {
        const checks = store.setChecks(task.id, head, 'local', results ? results.map((r) => localToCheck(r, store.iso())) : [skipped('No validation commands are configured; this change relies on CI.')]);
        const input: TransitionInput = { runId: run.id, patch: { validatedSha: head }, data: { sha: head, checkIds: checks.map((c) => c.id) } };
        const failed = checks.filter((c) => c.required && c.status === 'failed').map((c) => c.name);
        if (failed.length) rt.revise(current, `Validation failed: ${failed.join(', ')}`, `Validation still failing after ${plural(current.revision, 'revision')}: ${failed.join(', ')}`, input);
        else store.transition(task.id, 'reviewing', input);
      });
      return;
    }

    // code CraftOps did not write runs only inside a container, and only when policy allows it; otherwise CI is the evidence
    const isolated = runContributorCode === 'container_only' && commands.length > 0 && (await workspace.capabilities()).container;
    const results = isolated ? await workspace.validate(ws.path, commands, { runner: 'container', signal, onLog: log }) : null;
    const ci = cleanCi(await github.getChecks(repo, head, task.baseRef ?? undefined));
    rt.complete(run, { sha: head }, () => {
      const local = results ? results.map((r) => localToCheck(r, store.iso())) : ci.length ? [] : [skipped('This code is not executed; read-only inspection only.')];
      const checks = [...store.setChecks(task.id, head, 'local', local), ...store.setChecks(task.id, head, 'ci', ci.map((c) => ciToCheck(c, store.iso())))];
      store.transition(task.id, 'reviewing', { runId: run.id, patch: { validatedSha: head }, data: { sha: head, checkIds: checks.map((c) => c.id) } });
    });
  }

  /* ───── review (independent, read-only) ───── */

  async function review(stage: StageContext): Promise<void> {
    const { run } = stage;
    const task = store.mustTask(run.taskId);
    const repo = repoOf(task);
    const policy = ctx.policy(repo.id);
    const isPr = task.kind === 'pr_review';
    const others = inspecting(task);
    const opened = await openWorkspace(task, repo, policy);
    const requeue = (reason: string, result: AgentRunResult | null = null) => void rt.complete(run, {}, () => void store.transition(task.id, 'queued', { runId: run.id, reason }), result);
    const head = task.headSha;
    if (head === null || opened.headSha !== head || task.validatedSha !== head) return requeue('Validation evidence is missing for the current commit — validating again');
    const ws = await cleanAt(task, repo, policy, opened);
    if (!ws) return parkDirty(run, task);

    // the reviewer sees the change itself and the check evidence, never the implementer's own account of it
    const diff = isPr ? await github.getPullRequestDiff(repo, task.number) : (await workspace.diff(ws.path, ws.baseSha)).patch;
    const item = await itemOf(task, repo);
    const pr = isPr ? await pullRequestContext(task, repo, item) : undefined;
    const checks = store.checksOf(task.id).filter((c) => c.sha === head);
    const { output, result } = await rt.agent(stage, 'review', { cwd: ws.path, readOnly: true, system: SYSTEM_PROMPT.review(ctx.ruleFiles(repo.id, task.kind)), prompt: reviewPrompt({ item, repo, sha: head, diff, checks, operator: operatorMessages(task.id), pr }), resumeSession: null, readDirs: readDirs(task.id) });

    const watched = watchedPr(task);
    const current = watched === null ? await workspace.headSha(ws.path) : ((await github.getWorkItem(repo, watched))?.pr?.headSha ?? null);
    if (current !== head) return requeue('The commit changed while it was being reviewed — reviewing the new one', result);
    const ci = others && policy.validation.requireCi ? cleanCi(await github.getChecks(repo, head, task.baseRef ?? undefined)) : [];

    // an approval that lists a blocking finding is not an approval
    const verdict = output.verdict === 'approve' && output.findings.some((f) => f.severity === 'blocking') ? 'request_changes' : output.verdict;
    const applied = rt.complete(run, { sha: head }, (fresh) => {
      const findings = store.setFindings(task.id, run.id, head, output.findings);
      agentSays(run, `${VERDICT_WORDS[verdict]} ${output.summary}`);
      const patch: TaskPatch = { reviewedSha: head, reviewVerdict: verdict };
      const input: TransitionInput = { runId: run.id, patch, data: { sha: head, findingIds: findings.map((f) => f.id) } };
      store.event({ type: 'review.recorded', repoId: repo.id, taskId: task.id, runId: run.id, actor: { kind: 'agent', id: run.provider }, message: `Review of ${short(head)}: ${verdict.replace('_', ' ')}`, data: { sha: head, verdict, summary: output.summary, findings: findings.length, conflictsWith: pr?.conflictsWith ?? null } });
      // the intent to comment is recorded with the review itself, so a crash before it is posted is repaired at the next start
      if (isPr && policy.publishing.postReviewComments) store.publications.begin(task.id, 'comment', head);
      if (verdict === 'needs_human') store.transition(task.id, 'blocked', { ...input, reason: `The reviewer asks for a human: ${firstLine(output.summary)}` });
      else if (verdict === 'approve') {
        // the bot's own commit is published next; for anyone else's, CI decides between ready and waiting
        store.updateTask(task.id, patch);
        if (others) settleCi(task.id, head, ci, { runId: run.id, data: input.data });
      } else if (isPr) store.transition(task.id, 'changes_requested', { ...input, reason: `Review found ${plural(findings.length, 'issue')} on ${short(head)} — waiting for the author` });
      else rt.revise(fresh, `Review requested changes (${plural(findings.length, 'finding')})`, `Revision limit reached: the review still requests changes after ${plural(fresh.revision, 'revision')}`, input);
    }, result);
    if (!applied) return;
    if (isPr) await postReviewComment(task.id);
    else if (verdict === 'approve' && !others) await publish(task.id);
  }

  /* ───── publication (control plane only, always through the gate) ───── */

  function publicationRequest(task: Task, repo: Repo, policy: Policy, operation: PublicationRequest['operation'], branchProtected: boolean): PublicationRequest {
    const required = task.headSha === null ? [] : store.checksOf(task.id).filter((c) => c.sha === task.headSha && c.required);
    return {
      repo, policy, operation, task, branchProtected, serverMode: ctx.opts.mode, branch: task.branch, base: task.kind === 'issue' ? repo.defaultBranch : task.baseRef,
      changedFiles: store.artifact(task.id).changedFiles.map((f) => f.path),
      // "no required check" is only acceptable evidence when CI must still pass before the PR counts as ready
      requiredChecksPassed: required.every((c) => c.status === 'passed') && (required.length > 0 || policy.validation.requireCi),
    };
  }
  /** What was recorded with the review of `sha`: its summary, and the base branch when the pull request conflicted with it. */
  const reviewRecord = (taskId: string, sha: string): { summary: string | null; conflictsWith: string | null } => {
    const recorded = store.events({ taskId, type: 'review.recorded', limit: 1 })[0]?.data;
    const text = (value: unknown) => (recorded?.sha === sha && typeof value === 'string' ? value : null);
    return { summary: text(recorded?.summary), conflictsWith: text(recorded?.conflictsWith) };
  };
  const reviewSummary = (taskId: string, sha: string): string | null => reviewRecord(taskId, sha).summary;

  /** Posts the review of the current commit as the one CraftOps comment on the PR. Driven by the recorded intent, so it can be repeated. */
  async function postReviewComment(taskId: string): Promise<void> {
    const task = store.task(taskId);
    const head = task?.headSha ?? null;
    // while automation is paused nothing is published: the intent stays recorded and is replayed on resume
    if (!task || head === null || ctx.paused() || task.reviewedSha !== head || store.publications.get(taskId, 'comment', head)?.status !== 'pending') return;
    const repo = repoOf(task);
    // gate on the state as it is now, immediately before the call
    const gate = checkPublication(publicationRequest(task, repo, ctx.policy(repo.id), 'comment', false));
    if (!gate.allowed) {
      return void store.write(() => {
        store.publications.drop(taskId, 'comment', head);
        store.event({ type: 'publication.denied', level: 'warn', repoId: repo.id, taskId, message: `Review comment not posted: ${gate.reasons.join(' ')}`, data: { operation: 'comment', reasons: gate.reasons } });
      });
    }
    try {
      const findings = store.findingsOf(taskId).filter((f) => f.sha === head && f.status === 'open');
      const author = thankable(task.author, await github.botLogin());
      const { summary, conflictsWith } = reviewRecord(taskId, head);
      const body = reviewComment(head, summary ?? '', findings, { author, note: await firstContactNote(task, repo, author), conflictsWith });
      const { url } = await github.upsertComment(repo, task.number, { marker: REVIEW_MARKER, oldMarkers: OLD_REVIEW_MARKERS, body });
      store.write(() => {
        store.publications.done(taskId, 'comment', head, null);
        store.event({ type: 'publication.comment', repoId: repo.id, taskId, message: `Review feedback posted on #${task.number}`, data: { sha: head, url } });
      });
    } catch (error) {
      store.event({ type: 'publication.failed', level: 'warn', repoId: repo.id, taskId, message: `Could not post review feedback: ${errorText(error)}`, data: { operation: 'comment' } });
    }
  }

  /** A task in `reviewing` whose commit already has everything a review run would add. */
  function reviewDone(task: Task): boolean {
    if (task.state !== 'reviewing' || task.headSha === null || task.validatedSha !== task.headSha) return false;
    if (task.reviewedSha === task.headSha) return task.reviewVerdict === 'approve';
    return !inspecting(task) && !ctx.policy(task.repoId).review.required;
  }

  /** Finishes a reviewed commit without another review run: publish the bot's own work, or let CI decide for a commit someone else owns. */
  async function conclude(taskId: string): Promise<void> {
    const task = store.task(taskId);
    if (!task || !reviewDone(task) || rt.busy.has(taskId)) return;
    if (!inspecting(task)) return publish(taskId);
    const sha = task.headSha!;
    rt.busy.add(taskId);
    try {
      settleCi(taskId, sha, ctx.policy(task.repoId).validation.requireCi ? cleanCi(await github.getChecks(repoOf(task), sha, task.baseRef ?? undefined)) : []);
    } catch (error) {
      rt.stepFailed(taskId, 'Reading CI', error);
    } finally {
      rt.busy.delete(taskId);
    }
  }

  /**
   * Pushes the bot branch and opens the draft PR. Safe to repeat: the intent is recorded first, GitHub is asked for
   * an existing PR before anything is created, and a push of the same commit is a no-op. The gate is asked again, on
   * the state as it is at that moment, immediately before each call that changes something outside the service.
   */
  async function publish(taskId: string): Promise<void> {
    if (rt.busy.has(taskId)) return;
    rt.busy.add(taskId);
    try {
      const task = store.mustTask(taskId);
      const head = task.headSha;
      const branch = task.branch;
      if (!reviewDone(task) || head === null || inspecting(task)) return;
      const repo = repoOf(task);
      const stillValid = () => {
        const now = store.task(taskId);
        return now?.state === 'reviewing' && now.headSha === head && !ctx.paused();
      };
      const branchProtected = branch === null ? false : await github.isBranchProtected(repo, branch);
      /** true when the gate allows both operations right now; otherwise the task is parked with every reason */
      const allowed = (): boolean => {
        if (!stillValid()) return false;
        const now = store.mustTask(taskId);
        const current = repoOf(now);
        const policy = ctx.policy(current.id);
        const reasons = [...new Set((['push_branch', 'create_draft_pr'] as const).flatMap((operation) => checkPublication(publicationRequest(now, current, policy, operation, branchProtected)).reasons))];
        if (!reasons.length) return true;
        store.write(() => {
          store.event({ type: 'publication.denied', level: 'warn', repoId: repo.id, taskId, message: `Publishing #${task.number} was denied by the gate`, data: { reasons, sha: head } });
          store.transition(taskId, 'blocked', { reason: reasons.join(' '), data: { gate: 'denied', sha: head } });
        });
        return false;
      };
      if (!allowed() || branch === null) return;

      store.publications.begin(taskId, 'create_draft_pr', head);
      let pr = await github.findOpenPrByHead(repo, branch);
      if (pr?.headSha !== head) {
        const ws = await openWorkspace(task, repo, ctx.policy(repo.id));
        if (ws.headSha !== head) throw new Error('The workspace is not at the reviewed commit');
        if (!allowed()) return;
        const pushed = await workspace.push(ws.path, { branch, remoteUrl: ws.access.url, authHeader: ws.access.authHeader });
        if (pushed.sha !== head) throw new Error(`Pushed ${short(pushed.sha)} but the reviewed commit is ${short(head)}`);
      }
      const existing = pr !== null;
      if (!pr) {
        if (!allowed()) return;
        const { publishing } = ctx.policy(repo.id);
        const local = store.checksOf(taskId).filter((c) => c.sha === head && c.source === 'local');
        const review = reviewSummary(taskId, head);
        const vars = { issue: String(task.number), validation: validationSummary(local), review: review === null ? 'No review was required by the rules.' : publishable(review, 4000) };
        const created = await github.createDraftPr(repo, {
          head: branch, base: repo.defaultBranch, title: renderTemplate(publishing.prTitle, { ...vars, summary: firstLine(task.title) }),
          body: renderTemplate(publishing.prBodyTemplate, { ...vars, summary: publishable(task.plan ?? task.title, 6000) }),
        });
        pr = { ...created, headSha: head };
      }
      const opened = pr;
      store.write(() => {
        store.publications.done(taskId, 'create_draft_pr', head, opened);
        if (!stillValid()) return;
        store.event({ type: existing ? 'publication.updated' : 'publication.created', repoId: repo.id, taskId, message: `${existing ? 'Updated' : 'Opened'} draft PR #${opened.number} for #${task.number} at ${short(head)}`, data: { prNumber: opened.number, url: opened.url, sha: head, branch } });
        store.transition(taskId, 'draft_pr', { reason: `Draft PR #${opened.number} is open`, patch: { prNumber: opened.number, prUrl: opened.url }, data: { sha: head } });
        if (ctx.policy(repo.id).validation.requireCi) store.transition(taskId, 'waiting_ci', { reason: `Waiting for CI on ${short(head)}` });
        else store.transition(taskId, 'ready_for_merge', { reason: 'The pull request is ready for a human to review and merge' });
      });
    } catch (error) {
      rt.stepFailed(taskId, 'Publishing', error);
    } finally {
      rt.busy.delete(taskId);
    }
  }

  /** GitHub answered no and will again (permissions, branch rules, a conflict, something gone): asking every pass only repeats it. */
  /** Every path a unified diff touches, the old and the new name of each file. */
  const pathsIn = (diff: string): string[] => [...new Set([...diff.matchAll(/^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/gm)].flatMap((match) => [match[1]!, match[2]!]))];
  const refusedByGitHub = (error: unknown): boolean => {
    const { status = 0, name } = error as { status?: number; name?: string };
    return name === 'GraphqlResponseError' || (status >= 400 && status < 500 && status !== 408 && status !== 429);
  };
  /** A failure that may pass is tried again on every pass, and said once (per start of the service), not once a minute. */
  const retrying = new Set<string>();
  const failedForNow = (key: string, event: Omit<EventInput, 'type' | 'level'>) => {
    if (!retrying.has(key)) store.event({ ...event, type: 'publication.failed', level: 'warn' });
    retrying.add(key);
  };

  /**
   * Takes the bot's own pull request out of draft once the task is ready for a merge review, so it does not sit as a
   * draft. The gate decides as it does for opening it. A refusal by GitHub that will not go away is reported once and
   * left to a human; anything else is tried again on the next pass.
   */
  async function markReady(taskId: string): Promise<void> {
    const task = store.mustTask(taskId);
    const { prNumber } = task;
    const repo = repoOf(task);
    if (task.state !== 'ready_for_merge' || task.kind !== 'issue' || prNumber === null || ctx.paused() || rt.busy.has(taskId)) return;
    if (store.note.get('marked_ready', taskId) === String(prNumber)) return;
    if (!checkPublication(publicationRequest(task, repo, ctx.policy(repo.id), 'create_draft_pr', false)).allowed) return;
    const settled = (event: Pick<EventInput, 'type' | 'level' | 'message'>) =>
      store.write(() => {
        store.note.set('marked_ready', taskId, String(prNumber));
        store.event({ ...event, repoId: repo.id, taskId, data: { prNumber } });
      });

    rt.busy.add(taskId);
    try {
      await github.markReadyForReview(repo, prNumber);
      settled({ type: 'publication.ready', message: `Marked pull request #${prNumber} for #${task.number} as ready for review` });
    } catch (error) {
      const why = errorText(error);
      if (refusedByGitHub(error)) settled({ type: 'publication.denied', level: 'warn', message: `Pull request #${prNumber} could not be marked ready for review (${why}). Do it on GitHub.` });
      else failedForNow(`ready:${taskId}`, { repoId: repo.id, taskId, message: `Marking pull request #${prNumber} ready for review failed, it is tried again: ${why}`, data: { prNumber } });
    } finally {
      rt.busy.delete(taskId);
    }
  }

  /**
   * Merges a pull request when the rules ask for it (`publishing.autoMerge` for the bot's own, `autoMergeReviewedPrs`
   * for one it reviewed), at exactly the commit that is ready: GitHub refuses if the head moved. The gate decides first.
   * A refusal by the gate or by GitHub (branch rules, a conflict) is reported once per commit and the pull request is
   * left for a human; anything else is tried again.
   */
  async function autoMerge(taskId: string): Promise<void> {
    const task = store.mustTask(taskId);
    const head = task.headSha;
    const own = task.kind === 'issue';
    const prNumber = own ? task.prNumber : task.number;
    const repo = repoOf(task);
    const policy = ctx.policy(repo.id);
    const ready = () => !ctx.paused() && store.task(taskId)?.state === 'ready_for_merge' && store.task(taskId)?.headSha === head;
    if (!ready() || prNumber === null || head === null || !(own ? policy.publishing.autoMerge : policy.publishing.autoMergeReviewedPrs)) return;
    if (rt.busy.has(taskId) || store.note.get('merge_refused', taskId) === head) return;
    const leaveToHuman = (why: string, data: Record<string, unknown>) =>
      store.write(() => {
        store.note.set('merge_refused', taskId, head);
        store.event({ type: 'publication.denied', level: 'warn', repoId: repo.id, taskId, message: `Pull request #${prNumber} was not merged: ${why}`, data: { ...data, sha: head, prNumber } });
        store.updateTask(taskId, { stateReason: `Not merged by CraftOps: ${why} Merge it yourself.` });
      });
    rt.busy.add(taskId);
    try {
      // a reviewed pull request has no workspace here: the files it changes are read from GitHub
      const theirFiles = own ? null : pathsIn(await github.getPullRequestDiff(repo, prNumber));
      if (!ready()) return;
      if (theirFiles?.length === 0) return leaveToHuman('GitHub did not say which files it changes.', { github: 'no_files' });
      // gate on the state as it is now, immediately before the call
      const request = publicationRequest(store.mustTask(taskId), repo, policy, 'merge', false);
      const { reasons } = checkPublication(theirFiles ? { ...request, changedFiles: theirFiles } : request);
      if (reasons.length) return leaveToHuman(reasons.join(' '), { gate: 'denied', reasons });

      await github.mergePullRequest(repo, prNumber, head);
      store.write(() => {
        store.event({ type: 'publication.merged', repoId: repo.id, taskId, message: `Merged pull request #${prNumber}${own ? ` for #${task.number}` : ''} at ${short(head)}`, data: { prNumber, sha: head } });
        // a crash before this line is repaired by reconciliation, which sees the pull request as merged
        if (store.task(taskId)?.state === 'ready_for_merge') store.transition(taskId, 'completed', { reason: `Pull request #${prNumber} was merged by CraftOps`, data: { sha: head } });
      });
    } catch (error) {
      if (refusedByGitHub(error)) leaveToHuman(`GitHub refused (${errorText(error)}).`, { github: 'refused' });
      else failedForNow(`merge:${taskId}:${head}`, { repoId: repo.id, taskId, message: `Merging pull request #${prNumber} failed, it is tried again: ${errorText(error)}`, data: { prNumber, sha: head } });
    } finally {
      rt.busy.delete(taskId);
    }
  }

  const stages: Record<AgentRole, (stage: StageContext) => Promise<void>> = { triage, implement, validate, review };
  return { stages, conclude, reviewDone, settleCi, postReviewComment, markReady, autoMerge };
}
