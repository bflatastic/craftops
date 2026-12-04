import { canTransition } from '@craftops/contracts';
import type { AgentRole, AgentRunRequest, AgentRunResult, Check, CiCheck, ImplementOutput, Policy, PublicationRequest, Repo, ReviewOutput, Run, Task, TriageOutput, ValidationResult } from '@craftops/contracts';
import { branchNameFor, checkPublication, matchesAny, renderTemplate } from '@craftops/policy';
import { scopesOverlap } from '@craftops/scheduler';
import { RunFailure, errorText } from './engine';
import type { Ctx, StageContext } from './engine';
import { SYSTEM_PROMPT, implementPrompt, reviewComment, reviewPrompt, triagePrompt, validationSummary } from './prompts';
import type { TaskPatch, TransitionInput } from './store';

type AiRole = AgentRunRequest['role'];
export type RoleOutput = { triage: TriageOutput; implement: ImplementOutput; review: ReviewOutput };

/** Run-lifecycle helpers owned by the engine. */
export interface Runtime {
  agent<R extends AiRole>(stage: StageContext, role: R, input: Pick<AgentRunRequest, 'cwd' | 'readOnly' | 'system' | 'prompt' | 'resumeSession'>): Promise<{ output: RoleOutput[R]; result: AgentRunResult }>;
  complete(run: Run, patch: Partial<Run>, apply: (task: Task) => void, result?: AgentRunResult | null): boolean;
  step<R>(run: Run, fn: () => R): R;
  revise(task: Task, reason: string, exhausted: string, input?: TransitionInput): void;
  consumeAttempt(task: Task, detail: string, withBackoff: boolean, runId?: string | null): void;
  busy: Set<string>;
}

type CheckInput = Omit<Check, 'id' | 'taskId' | 'sha' | 'source'>;
const GITHUB = { kind: 'github', id: 'github' } as const;
const REVIEW_MARKER = 'craftops-review';
const short = (sha: string) => sha.slice(0, 7);
const firstLine = (text: string) => (text.split(/\r?\n/, 1)[0] ?? '').trim().slice(0, 72);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export const ciToCheck = (check: CiCheck, finishedAt: string): CheckInput => ({
  name: check.name, required: check.required, status: check.status, command: null, durationMs: null, outputTail: null, url: check.url, finishedAt: check.status === 'pending' ? null : finishedAt,
});
const localToCheck = (result: ValidationResult, finishedAt: string): CheckInput => ({
  name: result.name, required: result.required, status: result.status, command: result.command, durationMs: result.durationMs, outputTail: result.outputTail, url: null, finishedAt,
});

/** Triage scope comes from a model reading untrusted text: keep only plain repository-relative prefixes. */
const cleanScope = (scope: string[]): string[] => {
  const paths = scope.map((p) => p.trim().replaceAll('\\', '/').replace(/^(\.\/)+|^\/+/, '')).filter((p) => p && !p.split('/').includes('..'));
  return paths.length ? [...new Set(paths)] : ['*'];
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

  /** Bot branch based on the default branch for issue tasks; a detached, read-only checkout of the PR head for reviews. */
  async function openWorkspace(task: Task, repo: Repo, policy: Policy) {
    const access = await github.gitAccess(repo);
    const inspect = task.kind === 'pr_review';
    const branch = task.branch ?? branchNameFor(task, policy);
    const ws = await workspace.prepare({
      taskId: task.id, repo: { owner: repo.owner, name: repo.name }, cloneUrl: access.url, authHeader: access.authHeader,
      baseRef: (inspect && task.baseRef) || repo.defaultBranch, branch, ...(inspect && task.headSha ? { checkoutSha: task.headSha } : {}),
    });
    return { ...ws, branch, access };
  }

  /* ───── triage ───── */

  async function triage(stage: StageContext): Promise<void> {
    const { run } = stage;
    const task = store.mustTask(run.taskId);
    const repo = repoOf(task);
    const policy = ctx.policy(repo.id);
    const siblings = () => store.tasksIn(repo.id).filter((t) => t.kind === 'issue' && t.id !== task.id);
    const item = await itemOf(task, repo);
    const { output, result } = await rt.agent(stage, 'triage', {
      cwd: null, readOnly: true, system: SYSTEM_PROMPT.triage, resumeSession: null,
      prompt: triagePrompt(item, repo, siblings().filter((t) => canTransition(t.state, 'cancelled'))),
    });

    rt.complete(run, {}, () => {
      if (!output.eligible) return void store.transition(task.id, 'blocked', { runId: run.id, reason: `Triage: ${output.ineligibleReason ?? 'not suitable for automation'}` });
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
      store.transition(task.id, 'triaged', {
        runId: run.id, reason: 'Triage complete', data: { classification: output.classification },
        patch: { scope: withCoarseLocks(cleanScope(output.scope), policy), complexity: output.complexity, dependsOn, plan: output.summary },
      });
    }, result);
  }

  /* ───── implement / revise ───── */

  async function implement(stage: StageContext): Promise<void> {
    const { run } = stage;
    const task = store.mustTask(run.taskId);
    const repo = repoOf(task);
    const policy = ctx.policy(repo.id);
    const ws = await openWorkspace(task, repo, policy);

    const evidence = store.checksOf(task.id).filter((c) => c.sha === task.headSha);
    const failedChecks = evidence.filter((c) => c.required && c.status === 'failed');
    const findings = task.reviewedSha === task.headSha && task.reviewVerdict === 'request_changes' ? store.findingsOf(task.id).filter((f) => f.status === 'open') : [];
    const hasWork = task.headSha !== null && ws.headSha === task.headSha && ws.headSha !== ws.baseSha;
    // work that is already committed and has nothing to fix (parked for a scope lock, crash, re-queue) is not redone
    const needsAgent = run.stage === 'revising' || !hasWork || failedChecks.length > 0 || findings.length > 0;

    rt.step(run, () => {
      const patch: TaskPatch = { branch: ws.branch, baseRef: repo.defaultBranch, baseSha: ws.baseSha };
      if (store.mustTask(task.id).state === 'planning') store.transition(task.id, 'implementing', { runId: run.id, patch });
      else store.updateTask(task.id, patch);
    });

    let output: ImplementOutput | null = null;
    let result: AgentRunResult | null = null;
    if (needsAgent) {
      const item = await itemOf(task, repo);
      ({ output, result } = await rt.agent(stage, 'implement', {
        cwd: ws.path, readOnly: false, system: SYSTEM_PROMPT.implement(ctx.workflowMd()), prompt: implementPrompt({ item, repo, task, findings, failedChecks }),
        resumeSession: store.runsOf(task.id).find((r) => r.role === 'implement' && r.sessionRef)?.sessionRef ?? null,
      }));
      if (output.needsHuman) {
        const reason = `The agent stopped and asks for a human: ${output.needsHuman}`;
        return void rt.complete(run, {}, () => void store.transition(task.id, 'blocked', { runId: run.id, reason }), result);
      }
      await workspace.commitAll(ws.path, renderTemplate(policy.publishing.commitFormat, { type: output.commitType, summary: firstLine(output.summary), issue: String(task.number) }));
    }
    const head = await workspace.headSha(ws.path);
    const diff = await workspace.diff(ws.path, ws.baseSha);
    if (!diff.files.length || (needsAgent && head === ws.headSha)) {
      const reason = `${run.stage === 'revising' ? 'The revision' : 'The agent'} produced no changes — needs human review`;
      return void rt.complete(run, {}, () => void store.transition(task.id, 'blocked', { runId: run.id, reason }), result);
    }

    rt.complete(run, { sha: head }, (current) => {
      store.setArtifact(task.id, { diff: diff.patch, changedFiles: diff.files });
      const paths = diff.files.map((f) => f.path);
      const patch: TaskPatch = { headSha: head, baseSha: ws.baseSha, ...(output && { plan: `${output.summary}\n\n${output.plan}`.trim() }) };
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
    const ws = await openWorkspace(task, repo, policy);
    const head = task.headSha;
    if (head === null || ws.headSha !== head) throw new RunFailure('validation', 'The workspace is not at the commit recorded for this task');
    const skipped = (outputTail: string): CheckInput => ({ name: 'validation', required: false, status: 'skipped', command: null, durationMs: null, outputTail, url: null, finishedAt: store.iso() });

    if (task.kind === 'issue') {
      // first-party bot branch: trusted enough for the host runner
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

    // contributor code runs only inside a container, and only when policy allows it; otherwise CI is the evidence
    const isolated = runContributorCode === 'container_only' && commands.length > 0 && (await workspace.capabilities()).container;
    const results = isolated ? await workspace.validate(ws.path, commands, { runner: 'container', signal, onLog: log }) : null;
    const ci = await github.getChecks(repo, head);
    rt.complete(run, { sha: head }, () => {
      const local = results ? results.map((r) => localToCheck(r, store.iso())) : ci.length ? [] : [skipped('Contributor code is not executed; read-only inspection only.')];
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
    const ws = await openWorkspace(task, repo, policy);
    const head = task.headSha;
    const requeue = (reason: string, result: AgentRunResult | null = null) => void rt.complete(run, {}, () => void store.transition(task.id, 'queued', { runId: run.id, reason }), result);
    if (head === null || ws.headSha !== head || task.validatedSha !== head) return requeue('Validation evidence is missing for the current commit — validating again');

    // the reviewer sees the change itself and the check evidence, never the implementer's own account of it
    const diff = isPr ? await github.getPullRequestDiff(repo, task.number) : (await workspace.diff(ws.path, ws.baseSha)).patch;
    const item = await itemOf(task, repo);
    const checks = store.checksOf(task.id).filter((c) => c.sha === head);
    const { output, result } = await rt.agent(stage, 'review', { cwd: ws.path, readOnly: true, system: SYSTEM_PROMPT.review, prompt: reviewPrompt({ item, repo, sha: head, diff, checks }), resumeSession: null });

    const current = isPr ? ((await github.getWorkItem(repo, task.number))?.pr?.headSha ?? null) : await workspace.headSha(ws.path);
    if (current !== head) return requeue('The commit changed while it was being reviewed — reviewing the new one', result);

    // an approval that lists a blocking finding is not an approval
    const verdict = output.verdict === 'approve' && output.findings.some((f) => f.severity === 'blocking') ? 'request_changes' : output.verdict;
    const applied = rt.complete(run, { sha: head }, (fresh) => {
      const findings = store.setFindings(task.id, run.id, head, output.findings);
      const patch: TaskPatch = { reviewedSha: head, reviewVerdict: verdict };
      const input: TransitionInput = { runId: run.id, patch, data: { sha: head, findingIds: findings.map((f) => f.id) } };
      store.event({ type: 'review.recorded', repoId: repo.id, taskId: task.id, runId: run.id, actor: { kind: 'agent', id: run.provider }, message: `Review of ${short(head)}: ${verdict.replace('_', ' ')}`, data: { sha: head, verdict, summary: output.summary, findings: findings.length } });
      if (verdict === 'needs_human') store.transition(task.id, 'blocked', { ...input, reason: `The reviewer asks for a human: ${firstLine(output.summary)}` });
      else if (isPr) store.transition(task.id, verdict === 'approve' ? 'ready_for_merge' : 'changes_requested', { ...input, reason: verdict === 'approve' ? `Review passed on ${short(head)} — ready for a maintainer` : `Review found ${plural(findings.length, 'issue')} on ${short(head)} — waiting for the author` });
      else if (verdict === 'request_changes') rt.revise(fresh, `Review requested changes (${plural(findings.length, 'finding')})`, `Revision limit reached: the review still requests changes after ${plural(fresh.revision, 'revision')}`, input);
      else store.updateTask(task.id, patch);
    }, result);
    if (!applied) return;
    if (isPr) await postReviewComment(task.id, output);
    else if (verdict === 'approve') await publish(task.id);
  }

  /* ───── publication (control plane only, always through the gate) ───── */

  function publicationRequest(task: Task, repo: Repo, policy: Policy, operation: PublicationRequest['operation'], branchProtected: boolean): PublicationRequest {
    const required = task.headSha === null ? [] : store.checksOf(task.id).filter((c) => c.sha === task.headSha && c.required);
    return {
      repo, policy, operation, task, branchProtected, serverMode: ctx.opts.mode, branch: task.branch, base: task.kind === 'issue' ? repo.defaultBranch : task.baseRef,
      changedFiles: store.artifact(task.id).changedFiles.map((f) => f.path), requiredChecksPassed: required.every((c) => c.status === 'passed'),
    };
  }

  async function postReviewComment(taskId: string, output: ReviewOutput): Promise<void> {
    const task = store.mustTask(taskId);
    const repo = repoOf(task);
    const policy = ctx.policy(repo.id);
    const head = task.headSha;
    // off by default: feedback stays in CraftOps. One comment per commit at most.
    if (!policy.publishing.postReviewComments || head === null || store.publications.get(taskId, 'comment', head)?.status === 'done') return;
    const gate = checkPublication(publicationRequest(task, repo, policy, 'comment', false));
    if (!gate.allowed) return void store.event({ type: 'publication.denied', level: 'warn', repoId: repo.id, taskId, message: `Review comment not posted: ${gate.reasons.join(' ')}`, data: { operation: 'comment', reasons: gate.reasons } });
    try {
      store.publications.begin(taskId, 'comment', head);
      const { url } = await github.upsertComment(repo, task.number, { marker: REVIEW_MARKER, body: reviewComment(head, output.summary, output.findings) });
      store.write(() => {
        store.publications.done(taskId, 'comment', head, null);
        store.event({ type: 'publication.comment', repoId: repo.id, taskId, message: `Review feedback posted on #${task.number}`, data: { sha: head, url } });
      });
    } catch (error) {
      store.event({ type: 'publication.failed', level: 'warn', repoId: repo.id, taskId, message: `Could not post review feedback: ${errorText(error)}`, data: { operation: 'comment' } });
    }
  }

  /** An issue task whose current commit has everything the gate asks for, so no review run is needed. */
  function readyToPublish(task: Task): boolean {
    if (task.kind !== 'issue' || task.state !== 'reviewing' || task.headSha === null || task.validatedSha !== task.headSha) return false;
    return !ctx.policy(task.repoId).review.required || (task.reviewedSha === task.headSha && task.reviewVerdict === 'approve');
  }

  /**
   * Pushes the bot branch and opens the draft PR. Safe to repeat: the intent is recorded first, GitHub is asked for
   * an existing PR before anything is created, and a push of the same commit is a no-op.
   */
  async function publish(taskId: string): Promise<void> {
    if (rt.busy.has(taskId)) return;
    rt.busy.add(taskId);
    try {
      const task = store.mustTask(taskId);
      const head = task.headSha;
      const branch = task.branch;
      if (!readyToPublish(task) || head === null) return;
      const repo = repoOf(task);
      const policy = ctx.policy(repo.id);
      const stillValid = () => {
        const now = store.task(taskId);
        return now?.state === 'reviewing' && now.headSha === head && !ctx.paused();
      };

      const branchProtected = branch === null ? false : await github.isBranchProtected(repo, branch);
      const reasons = [...new Set((['push_branch', 'create_draft_pr'] as const).flatMap((operation) => checkPublication(publicationRequest(task, repo, policy, operation, branchProtected)).reasons))];
      if (reasons.length || branch === null) {
        return void store.write(() => {
          if (!stillValid()) return;
          store.event({ type: 'publication.denied', level: 'warn', repoId: repo.id, taskId, message: `Publishing #${task.number} was denied by the gate`, data: { reasons, sha: head } });
          store.transition(taskId, 'blocked', { reason: reasons.join(' ') || 'There is no branch to publish.', data: { gate: 'denied', sha: head } });
        });
      }

      store.publications.begin(taskId, 'create_draft_pr', head);
      let pr = await github.findOpenPrByHead(repo, branch);
      if (pr?.headSha !== head) {
        const ws = await openWorkspace(task, repo, policy);
        if (ws.headSha !== head) throw new Error('The workspace is not at the reviewed commit');
        if (!stillValid()) return;
        const pushed = await workspace.push(ws.path, { branch, remoteUrl: ws.access.url, authHeader: ws.access.authHeader });
        if (pushed.sha !== head) throw new Error(`Pushed ${short(pushed.sha)} but the reviewed commit is ${short(head)}`);
      }
      const existing = pr !== null;
      if (!pr) {
        if (!stillValid()) return;
        const required = store.checksOf(taskId).filter((c) => c.sha === head && c.source === 'local');
        const review = store.events({ taskId, type: 'review.recorded', limit: 1 })[0]?.data.summary;
        const vars = { issue: String(task.number), summary: task.title, validation: validationSummary(required), review: typeof review === 'string' ? review : 'No review was required by the rules.' };
        const created = await github.createDraftPr(repo, {
          head: branch, base: repo.defaultBranch, title: renderTemplate(policy.publishing.prTitle, vars),
          body: renderTemplate(policy.publishing.prBodyTemplate, { ...vars, summary: task.plan ?? task.title }),
        });
        pr = { ...created, headSha: head };
      }
      const opened = pr;
      store.write(() => {
        store.publications.done(taskId, 'create_draft_pr', head, opened);
        if (!stillValid()) return;
        store.event({ type: existing ? 'publication.updated' : 'publication.created', repoId: repo.id, taskId, message: `${existing ? 'Updated' : 'Opened'} draft PR #${opened.number} for #${task.number} at ${short(head)}`, data: { prNumber: opened.number, url: opened.url, sha: head, branch } });
        store.transition(taskId, 'draft_pr', { reason: `Draft PR #${opened.number} is open`, patch: { prNumber: opened.number, prUrl: opened.url }, data: { sha: head } });
        if (policy.validation.requireCi) store.transition(taskId, 'waiting_ci', { reason: `Waiting for CI on ${short(head)}` });
        else store.transition(taskId, 'ready_for_merge', { reason: 'Draft PR is ready for a human to review and merge' });
      });
    } catch (error) {
      store.write(() => {
        const task = store.task(taskId);
        if (!task) return;
        store.event({ type: 'publication.failed', level: 'error', repoId: task.repoId, taskId, message: `Publishing #${task.number} failed: ${errorText(error)}` });
        rt.consumeAttempt(task, `Publishing failed: ${errorText(error)}`, true);
      });
    } finally {
      rt.busy.delete(taskId);
    }
  }

  const stages: Record<AgentRole, (stage: StageContext) => Promise<void>> = { triage, implement, validate, review };
  return { stages, publish, readyToPublish, actor: GITHUB };
}
