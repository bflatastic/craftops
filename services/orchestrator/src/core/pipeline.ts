import { HELD_REASON, NEEDS_APPROVAL, canTakeOver, canTransition, isTerminal, madeHere, ownWork, taskRef } from '@craftops/contracts';
import type { Actor, AgentRole, AgentRunRequest, AgentRunResult, ChatChoice, Check, CiCheck, DiscussionEntry, Finding, ImplementOutput, PlanOutput, Policy, PublicationRequest, Repo, RepoRef, ReviewOutput, Run, Task, TriageOutput, ValidationResult, WorkItem } from '@craftops/contracts';
import { branchNameFor, checkPublication, contributorBranchRefusals, isRestricted, matchesAny, renderTemplate } from '@craftops/policy';
import { heldAlone, scopesOverlap } from '@craftops/scheduler';
import { RunFailure, errorText, retryHint } from './engine';
import { blockingThreads, instructions, samePullRequest, type Hold } from './preflight';
import { createTriageBatch } from './triage-batch';
import type { Ctx, StageContext } from './engine';
import { attachmentDir, attachmentPath } from './chat';
import { compareEvidence, comparisonReport, gapKey } from './comparison';
import { finishParityPlan, parityPlan } from './roadmap';
import { randomUUID } from 'node:crypto';
import { MAX_BLOCK, MAX_FEATURES, SYSTEM_PROMPT, commitBody, commitSubject, continuationBrief, continuationCredit, implementPrompt, mustFix, planPrompt, publishable, questionComment, reviewComment, reviewPrompt, thankable, triagePrompt, validationSummary, withoutIssue } from './prompts';
import type { FixCommit, OperatorMessage, PullRequestContext } from './prompts';
import { FRESH_TASK } from './store';
import type { EventInput, TaskPatch, TransitionInput } from './store';

type AiRole = AgentRunRequest['role'];
export type RoleOutput = { triage: TriageOutput; implement: ImplementOutput; review: ReviewOutput; plan: PlanOutput };
/** What a stage says about a run. `baseSha`: the commit of the base branch its checkout started from, or was last brought up to date with. */
export type AgentInput = Pick<AgentRunRequest, 'cwd' | 'readOnly' | 'system' | 'prompt' | 'resumeSession' | 'readDirs'> & { baseSha?: string };

/** Run-lifecycle helpers owned by the engine. */
export interface Runtime {
  agent<R extends AiRole>(stage: StageContext, role: R, input: AgentInput): Promise<{ output: RoleOutput[R]; result: AgentRunResult; searches: number }>;
  complete(run: Run, patch: Partial<Run>, apply: (task: Task) => void, result?: AgentRunResult | null): boolean;
  step<R>(run: Run, fn: () => R): R;
  revise(task: Task, reason: string, exhausted: string | null, input?: TransitionInput): void;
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
/** the hidden marker of the comment that asks an issue's reporter for what is missing */
const QUESTION_MARKER = 'question-for-reporter';
/** how often the reporter of one issue is asked: a third question would be nagging, so the task waits for you instead */
const MAX_QUESTIONS = 2;
/** How the reason of a task starts that triage turned down. Such a task is set aside, not blocked: no decision of yours is open. */
export const TRIAGE_DECLINED = 'Triage: ';
/** what the marker was before the service stopped naming itself on GitHub: such a comment is still updated in place */
const OLD_REVIEW_MARKERS = ['craftops-review'];
const short = (sha: string) => sha.slice(0, 7);
const VERDICT_WORDS = { approve: 'Approved.', request_changes: 'Changes requested.', needs_human: 'This needs a person.' } as const;
const firstLine = (text: string) => (text.split(/\r?\n/, 1)[0] ?? '').trim().slice(0, 72);
const STAGING_RETRY = 'The writer stopped at Git staging. Recheck the working files in a fresh session and leave staging to CraftOps.';
const stagingProblem = /\b(?:(?:git|worktree|shared) index|index\.lock|index (?:write|lock)|write (?:to )?the index|git add|please stage|stage the resol(?:ved|utions)|staged as resolved)\b/i;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
/** shortcut: only "#12" in the same repository is followed, read "owner/name#12" too once work spans repositories */
const NUMBER_REFERENCE = /(?<![\w/])#(\d{1,7})\b/g;
const MAX_REFERENCED = 6;

/** Check names come from workflow files a contributor controls: one bounded line each. */
export const cleanCi = (checks: CiCheck[]): CiCheck[] => checks.map((c) => ({ ...c, name: c.name.replace(/\s+/g, ' ').trim().slice(0, 100) || '(unnamed check)' }));
const ciToCheck = (check: CiCheck, finishedAt: string): CheckInput => ({
  name: check.name, required: check.required, status: check.status, command: null, durationMs: null, outputTail: null, url: check.url, finishedAt: check.status === 'pending' ? null : finishedAt,
});
const localToCheck = (result: ValidationResult, finishedAt: string): CheckInput => ({
  name: result.name, required: result.required, status: result.status, command: result.command, durationMs: result.durationMs, outputTail: result.outputTail, url: null, finishedAt,
});

/** how many failed CI checks have the end of their log put in front of the fixer: a prompt has room for a few */
const MAX_CHECK_LOGS = 3;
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
  const triageCandidates = createTriageBatch();

  /** The number of work made here is not an issue's: its commit and pull request point at one only when it answers that issue. */
  const templateFor = (task: Task, template: string) => (madeHere(task) && task.closesIssue === null ? withoutIssue(template) : template);
  const issueOf = (task: Task) => String(task.closesIssue ?? task.number);
  const repoOf = (task: Task): Repo => {
    const repo = store.repo(task.repoId);
    if (!repo) throw new Error(`Task ${task.id} belongs to an unknown repository`);
    return repo;
  };
  const itemOf = async (task: Task, repo: Repo): Promise<WorkItem> => {
    // work made here has no item on GitHub: what it is to do is kept with its task
    if (task.kind === 'feature' || task.kind === 'fix') {
      // the issue it answers is part of the request; when GitHub cannot be asked, the brief is enough to work from
      const issue = task.closesIssue === null ? null : await github.getWorkItem(repo, task.closesIssue).catch(() => null);
      const asked = issue ? `\n\n${issue.pr ? 'The pull request this continues' : 'The open issue that asks for this'}, #${issue.number} "${issue.title}":\n${issue.body}` : '';
      return { kind: task.kind, number: task.number, title: task.title, body: `${task.brief ?? ''}${asked}`, url: task.url, state: 'open', merged: false, draft: false, author: task.author, authorAssociation: 'OWNER', labels: [], assignees: [], milestone: null, createdAt: task.createdAt, updatedAt: task.updatedAt, pr: null };
    }
    const item = await github.getWorkItem(repo, task.number);
    if (!item) throw new RunFailure('provider_error', `${taskRef(task)} was not found on GitHub`);
    return item;
  };
  /** What was said on a pull request, what its description refers to, and the other open work: a review judges the change against all of it. */
  async function pullRequestContext(task: Task, repo: Repo, item: WorkItem): Promise<PullRequestContext> {
    const numbers = [...new Set([...(item.pr?.linkedIssues ?? []), ...[...item.body.matchAll(NUMBER_REFERENCE)].map((match) => Number(match[1]))])].filter((n) => n !== item.number).slice(0, MAX_REFERENCED);
    const [self, discussion, referenced] = await Promise.all([github.botLogin(), github.getPullRequestDiscussion(repo, item.number), Promise.all(numbers.map((n) => ctx.references.get(repo, n)))]);
    return {
      author: thankable(item.author, self), self, discussion, referenced: referenced.filter((found) => found !== null), open: store.tasksIn(repo.id).filter((t) => t.id !== task.id && !isTerminal(t.state)),
      // What GitHub says describes the commit it has: a fix that is not pushed yet already carries the base branch. Each time the
      // base branch moves GitHub has no answer for a while: a conflict already found for this commit (`resolveConflict`) stands until it has.
      conflictsWith: item.pr && fixBase(task.id) === null && (item.pr.mergeable === false || (item.pr.mergeable === null && store.note.get('conflict', task.id) === item.pr.headSha)) ? item.pr.baseRef : null,
      fixes: fixCommits(task.id),
    };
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
  const agentSays = (run: Run, text: string | null | undefined, choices: ChatChoice[] = []) => {
    if (text?.trim()) store.chat.add({ taskId: run.taskId, role: 'agent', agent: run.role, author: run.provider, text: text.trim(), attachments: [], choices, status: 'delivered', runId: run.id });
  };

  /** What was said on the issue a task works on, where the reporter's answer to a question is found. A feature and a pull request have none here. */
  const commentsOf = (task: Task, repo: Repo): Promise<DiscussionEntry[]> => (task.kind === 'issue' ? github.getIssueComments(repo, task.number) : Promise.resolve([]));
  const questionsAsked = (taskId: string) => Number(store.note.get('questions', taskId) ?? 0);
  /**
   * The question a run wants to put to the reporter of its issue, when it may be put: the rules allow it, a person
   * other than this account reported the issue, and they were not asked `MAX_QUESTIONS` times already. Null otherwise.
   */
  async function questionFor(task: Task, repo: Repo, policy: Policy, question: string | null): Promise<string | null> {
    if (!question?.trim() || questionsAsked(task.id) >= MAX_QUESTIONS || !checkPublication(publicationRequest(task, repo, policy, 'ask_reporter', false)).allowed) return null;
    return thankable(task.author, await github.botLogin()) ? question.trim() : null;
  }
  /** Inside a run's final write: the task waits for the reporter of its issue, and the question is recorded to be posted (`askReporter`). `why`: what is missing, in a line. */
  function waitForReporter(run: Run, question: string, why: string): void {
    const task = store.mustTask(run.taskId);
    agentSays(run, `Question for the reporter:\n\n${question}`);
    store.note.set('question', task.id, question);
    store.note.set('questions', task.id, String(questionsAsked(task.id) + 1));
    store.publications.begin(task.id, 'ask_reporter', run.id);
    store.transition(task.id, 'waiting_reporter', { runId: run.id, reason: `Asked @${task.author} on the issue — ${why}` });
  }

  /** A commit CraftOps did not write (a contributor's PR, or someone's push to the bot branch): looked at, never executed on the host, never changed. */
  const inspecting = (task: Task) => task.kind === 'pr_review' || rt.foreignHead(task);
  /** the pull request whose head is the task's commit, when someone else can move it */
  const watchedPr = (task: Task) => (task.kind === 'pr_review' ? task.number : rt.foreignHead(task) ? task.prNumber : null);

  /** the branch a task's change is measured against: a pull request's own base, the default branch for the bot's work */
  const baseRefOf = (task: Task, repo: Repo) => (task.kind === 'pr_review' && task.baseRef) || repo.defaultBranch;

  /** The commit of someone's pull request that this task's own branch starts from (`continueInOwnPr`). */
  const continues = (taskId: string) => store.note.get('continues', taskId);
  /** Bot branch based on the default branch for the bot's own work, or on the commit it continues; a detached checkout of the exact commit for inspection. */
  async function openWorkspace(task: Task, repo: Repo, policy: Policy) {
    const access = await github.gitAccess(repo);
    const branch = task.branch ?? branchNameFor(task, policy);
    const ws = await workspace.prepare({
      taskId: task.id, repo: { owner: repo.owner, name: repo.name }, cloneUrl: access.url, authHeader: access.authHeader,
      baseRef: baseRefOf(task, repo), branch, ...(inspecting(task) && task.headSha ? { checkoutSha: task.headSha } : {}), ...(continues(task.id) && { startSha: continues(task.id)! }), locations: ctx.policy(null).storage.locations,
    });
    return { ...ws, branch, access };
  }

  /* ───── fixing someone else's pull request ───── */

  /** The commit on GitHub that our own commits on someone's pull request sit on, while they are not pushed. Null: the task's commit is the one on GitHub. */
  const fixBase = (taskId: string) => store.note.get('fix_base', taskId);
  /** Our commits on someone's pull request only bring it up to date with its base branch (see `PublicationRequest.upToDate`). */
  const onlyUpToDate = (taskId: string) => store.note.get('fix_up_to_date', taskId) !== null;
  /** A person asked to have this pull request of someone else fixed here (the `take_over` action). */
  const takenOver = (taskId: string) => store.note.get('taken_over', taskId) !== null || store.note.get('fix_transfer', taskId) !== null;
  /**
   * How often one pull request is brought up to date with its base branch. That costs no revision, so this is its limit:
   * a branch that conflicts again and again is not getting there, and a person merges it.
   */
  const MAX_UP_TO_DATE = 5;
  const upToDateRounds = (taskId: string) => Number(store.note.get('up_to_date_rounds', taskId) ?? 0);
  const countUpToDate = (taskId: string) => store.note.set('up_to_date_rounds', taskId, String(upToDateRounds(taskId) + 1));
  /** Our commits on someone's pull request since its author last pushed, oldest first. */
  const fixCommits = (taskId: string): FixCommit[] => JSON.parse(store.note.get('fix_commits', taskId) ?? '[]') as FixCommit[];
  type PullHead = NonNullable<WorkItem['pr']>;
  /** Where a pull request's branch lives, and whether this sign-in may push to it: its own repository, or a fork whose author allows edits when CraftOps acts as a person. */
  const theirBranch = (pr: PullHead) => ({ fork: pr.isFork, writable: !pr.isFork || (pr.maintainerCanModify && github.personal === true && pr.headRepo.includes('/')) });
  const headRepoOf = (repo: Repo, pr: PullHead): RepoRef => (pr.isFork ? { owner: pr.headRepo.split('/')[0]!, name: pr.headRepo.split('/')[1]! } : repo);

  /**
   * Whether CraftOps fixes this pull request itself instead of asking its author: the rules allow it, its branch may be
   * written to, and the fixes are not used up. What the pull request itself changes does not decide: see `fixPaths`.
   * `upToDate`: the review approved it and only a conflict with its base branch is to be resolved, which needs no switch in the rules.
   * Neither does a pull request opened by the person CraftOps acts as: there is no other author to ask.
   */
  /** A branch that took a push of ours before, or that GitHub is asked about later: only the rules and the repository are asked. */
  const WRITABLE = { fork: true, writable: true };
  /**
   * Why nothing may be pushed to someone's pull request, as far as the repository and the rules say; null when they allow it.
   * `asked`: a person wants this one fixed here, which stands in for `publishing.fixReviewedPrs`.
   */
  function fixRefusal(task: Task, repo: Repo, policy: Policy, branch: string | null, theirs: PublicationRequest['theirBranch'], upToDate = false, asked = takenOver(task.id)): string | null {
    if (!repo.enabled || repo.mode !== 'draft_pr') return 'Its repository is disabled or read-only, so nothing can be pushed to it.';
    // a fix needs something to vouch for it before it is pushed or merged
    if (!policy.validation.requireCi && !policy.validation.commands.length) return 'A fix needs something to vouch for it, and the rules name neither CI nor a validation command.';
    return contributorBranchRefusals({ repo, policy, task, branch, branchProtected: false, theirBranch: theirs, upToDate, takenOver: asked })[0] ?? null;
  }
  async function mayFix(task: Task, repo: Repo, policy: Policy, pr: PullHead, upToDate: boolean): Promise<boolean> {
    // bringing a pull request up to date costs none of the fixes, and has its own limit
    if ((upToDate ? upToDateRounds(task.id) >= MAX_UP_TO_DATE : task.revision >= policy.review.maxRevisions) || store.note.get('fix_gave_up', task.id) === (fixBase(task.id) ?? task.headSha)) return false;
    // GitHub is asked about the branch only when nothing else already says no
    return fixRefusal(task, repo, policy, pr.headRef, theirBranch(pr), upToDate) === null && !(await github.isBranchProtected(headRepoOf(repo, pr), pr.headRef));
  }
  /**
   * A pull request a person took over whose branch takes no push is continued in one of ours: a task made here whose
   * branch starts from their commits, so they stay the author of what they wrote, and whose pull request names them.
   * The review of theirs ends here; what it found is what the new task is asked to fix.
   */
  function continueInOwnPr(task: Task, findings: Finding[], input: TransitionInput): void {
    const at = store.iso();
    const seq = `fix_seq:${task.repoId}`;
    const number = Number(store.meta.get(seq) ?? 0) + 1;
    store.meta.set(seq, String(number));
    // taken over by a person, so it does not wait to be started
    const next = store.insertTask({ ...FRESH_TASK, id: randomUUID(), repoId: task.repoId, kind: 'fix', number, title: task.title, brief: continuationBrief(task, findings), closesIssue: task.number, url: task.url, author: task.author, startedAt: at, priority: task.priority, policyVersion: ctx.policyVersion(), createdAt: at });
    store.note.set('continues', next.id, task.headSha);
    store.event({ type: 'task.created', repoId: task.repoId, taskId: next.id, runId: input.runId ?? null, message: `${taskRef(next)} continues ${taskRef(task)} by ${task.author}: its branch takes no push, so the work goes on in a pull request of its own that starts from their commits` });
    store.transition(task.id, 'superseded', { ...input, reason: `Continued as ${taskRef(next)}: its branch takes no push, so their commits go into a pull request of ours that names them, with the fixes on top` });
  }
  /** Why a person cannot have this pull request fixed here; null when it can be taken over. Whether its branch takes a push shows at the review. */
  const takeOverRefusal = (task: Task): string | null =>
    canTakeOver(task) ? fixRefusal(task, repoOf(task), ctx.policy(task.repoId), task.branch, WRITABLE, false, true) : 'Only someone else’s pull request that waits for its author can be taken over';

  type Transfer = { sourceId: string; sourceRef: string; headRepo: string; branch: string; baseRef: string; headSha: string; patch: string };
  const transferOf = (id: string): Transfer | null => JSON.parse(store.note.get('fix_transfer', id) ?? 'null');
  const matchesTransfer = (ref: Transfer, item: WorkItem | null) =>
    item?.state === 'open' && !item.merged && item.pr?.headRepo === ref.headRepo && item.pr.headRef === ref.branch && item.pr.baseRef === ref.baseRef;

  /** Check the real branch before pausing the source. Never fall back to a replacement PR for this operation. */
  async function prepareTransfer(source: Task, target: Task): Promise<Transfer> {
    if (!workspace.fixReference) throw new Error('This workspace cannot read a task’s local changes.');
    const repo = repoOf(target);
    const policy = ctx.policy(repo.id);
    const item = await itemOf(target, repo);
    const pr = item.pr;
    if (!pr || item.state !== 'open' || item.merged || pr.headSha !== target.headSha || pr.headRef !== target.branch || pr.baseRef !== target.baseRef) {
      throw new Error('The target PR changed or closed. Refresh and select it again.');
    }
    const reason = fixRefusal(target, repo, policy, pr.headRef, theirBranch(pr), false, true);
    if (reason) throw new Error(reason);
    if (policy.review.maxRevisions < 1) throw new Error('This repository does not allow revision rounds.');
    if (await github.isBranchProtected(headRepoOf(repo, pr), pr.headRef)) throw new Error('The target PR branch is protected.');
    const patch = rt.redact(await workspace.fixReference(source.id, source.baseSha!, source.headSha!));
    if (!patch.trim()) throw new Error('No changes were found in the original task.');
    if (patch.length > MAX_BLOCK || /^Binary files .* differ$/m.test(patch)) throw new Error('The changes contain binary files or exceed the reference size limit. No partial changes were sent.');
    return { sourceId: source.id, sourceRef: taskRef(source), headRepo: pr.headRepo, branch: pr.headRef, baseRef: pr.baseRef, headSha: pr.headSha, patch };
  }

  /**
   * Stops fixing someone's pull request. Our commits that are not pushed are left behind, and the commit that is on
   * GitHub is reviewed again, this time to tell its author what is open.
   */
  function giveUpFix(taskId: string, why: string, input: TransitionInput = {}): void {
    store.write(() => {
      const task = store.mustTask(taskId);
      const base = fixBase(taskId) ?? task.headSha;
      const commits = fixCommits(taskId);
      // what was pushed earlier stays on the branch, and in the list
      store.note.set('fix_commits', taskId, JSON.stringify(commits.slice(0, commits.findIndex((commit) => commit.sha === base) + 1)));
      store.note.set('fix_base', taskId, null);
      store.note.set('fix_gave_up', taskId, base);
      store.note.set('fix_transfer', taskId, null);
      store.event({ type: 'task.fix_dropped', level: 'warn', repoId: task.repoId, taskId, runId: input.runId ?? null, message: `${taskRef(task)} is left to its author: ${why}`, data: { sha: task.headSha, base } });
      store.transition(taskId, 'queued', { ...input, reason: `${why}. The pull request is left to its author: reviewing it once more to tell them what is open`, patch: { ...input.patch, headSha: base, reviewedSha: null, reviewVerdict: null } });
    });
  }

  type Workspace = Awaited<ReturnType<typeof openWorkspace>>;

  /**
   * The paths a fix on someone's pull request answers for. What the pull request changes is its author's: one that
   * touches a restricted path can still be fixed, as long as our commits (everything since `theirs`, the commit of
   * theirs they sit on) touch none. A base branch merged in counts as ours. CraftOps never merges such a pull request.
   */
  const fixPaths = async (ws: Workspace, policy: Policy, whole: string[], theirs: string): Promise<string[]> =>
    whole.some((path) => isRestricted(path, policy)) ? (await workspace.diff(ws.path, theirs)).files.map((file) => file.path) : whole;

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

  /** A person decided that this commit does not wait for its checks (`skipCi`). */
  const ciSkipped = (taskId: string, sha: string | null) => sha !== null && store.note.get('ci_skipped', taskId) === sha;
  /** the CI checks of a commit that decide */
  const decidingCi = (taskId: string, sha: string) => deciding(store.checksOf(taskId).filter((c) => c.sha === sha && c.source === 'ci'));
  const failedCi = (taskId: string, sha: string) => decidingCi(taskId, sha).filter((c) => c.status === 'failed');
  /** Those of them that hold the commit back: none where CI is not required, or a person skipped it for this commit. */
  const failingCi = (task: Task, sha: string) => (ctx.policy(task.repoId).validation.requireCi && !ciSkipped(task.id, sha) ? failedCi(task.id, sha) : []);
  const readyReason = (task: Task, how: string) => `${how} — ready for a ${task.kind === 'pr_review' ? 'maintainer' : 'human to review and merge'}`;

  /**
   * Stops waiting for CI on the commit a task is at, on a person's word: the task counts as ready, and the checks no
   * longer hold back a merge the rules allow. Only that commit: a new one waits again. The error to show, or null.
   */
  function skipCi(task: Task, actor: Actor): string | null {
    const sha = task.headSha;
    if (task.state !== 'waiting_ci' || sha === null) return 'Only a task that waits for CI can skip it';
    store.note.set('ci_skipped', task.id, sha);
    store.transition(task.id, 'ready_for_merge', { actor, reason: readyReason(task, `CI skipped on ${short(sha)} by an operator`), data: { sha, ciSkipped: true } });
    return null;
  }

  /**
   * Records what CI says about `sha` and moves the task accordingly: after a review of a commit someone else owns, and
   * on every reconciliation for tasks that wait for CI or were already marked ready. Nothing stays "ready" on a commit
   * whose deciding checks are failed or pending.
   */
  function settleCi(taskId: string, sha: string, ci: CiCheck[], input: TransitionInput = { actor: GITHUB }): void {
    store.write(() => {
      const task = store.task(taskId);
      if (!task || task.headSha !== sha || (task.state !== 'reviewing' && task.state !== 'waiting_ci' && task.state !== 'ready_for_merge')) return;
      const policy = ctx.policy(task.repoId);
      const { requireCi } = policy.validation;
      const known = store.checksOf(taskId).filter((c) => c.sha === sha && c.source === 'ci');
      const unchanged = known.length === ci.length && ci.every((c) => known.some((k) => k.name === c.name && k.status === c.status && k.required === c.required));
      const checks = unchanged ? known : store.setChecks(taskId, sha, 'ci', ci.map((c) => ciToCheck(c, store.iso())));
      const at = short(sha);
      const others = inspecting(task);
      const verdict = requireCi && !ciSkipped(taskId, sha) ? ciVerdict(ci, at) : { status: 'passed' as const, detail: '' };
      const next: TransitionInput = { ...input, data: { ...input.data, sha, checkIds: checks.map((c) => c.id) } };

      if (verdict.status === 'passed') {
        const reason = readyReason(task, task.kind === 'pr_review' ? `Review ${requireCi ? 'and CI ' : ''}passed on ${at}` : `CI passed on ${at}`);
        if (task.state !== 'ready_for_merge') store.transition(taskId, 'ready_for_merge', { ...next, reason });
        return;
      }
      const failed = verdict.status === 'failed';
      const problem = failed ? `CI failed on ${at}: ${verdict.detail}` : `Waiting for CI: ${verdict.detail}`;
      // the bot fixes its own commit; a commit someone else owns waits for them
      if (failed && !others) return rt.revise(task, problem, `CI still failing after ${plural(task.revision, 'revision')}: ${verdict.detail}`, next);
      // a failure `resolveFailedCi` already acted on and is not fixing: said so, because nothing more happens here
      const reason = failed ? `${problem} — ${store.note.get('ci_failed', taskId)?.startsWith(sha) ? 'not fixed by CraftOps, ' : ''}waiting for a new commit` : problem;
      // same commit, same review: only the CI evidence is gone, so nothing is re-implemented or re-reviewed
      if (task.state === 'ready_for_merge') return void store.transition(taskId, 'waiting_ci', { ...next, reason });
      // a commit CraftOps pushed onto someone's pull request is its own to fix too, while the rules and the fixes last
      const pushedByUs = store.publications.get(taskId, 'push_branch', sha)?.status === 'done' && store.note.get('fix_gave_up', taskId) !== sha && task.revision < policy.review.maxRevisions;
      // the branch took our push before: only the rules are asked again
      if (failed && pushedByUs && !contributorBranchRefusals({ repo: repoOf(task), policy, task, branch: task.branch, branchProtected: false, theirBranch: WRITABLE, upToDate: onlyUpToDate(taskId), takenOver: takenOver(taskId) }).length) {
        return rt.revise(task, `${problem} — fixing it`, 'The fixes for this pull request are used up', next);
      }
      if (task.state === 'reviewing') {
        // the state machine reaches `waiting_ci` only through `draft_pr`
        if (!canTransition(task.state, 'waiting_ci')) store.transition(taskId, 'draft_pr', { ...next, reason: `Reviewed at ${at}; its pull request is open` });
        store.transition(taskId, 'waiting_ci', { ...next, reason });
      } else if (task.stateReason !== reason) store.updateTask(taskId, { stateReason: reason });
    });
  }

  /* ───── triage ───── */

  /** The tasks a task was set aside for as a duplicate: its original, that one's original, and so on. */
  function duplicateChain(taskId: string): string[] {
    const chain: string[] = [];
    for (let at = store.note.get('duplicate_of', taskId); at !== null && !chain.includes(at); at = store.note.get('duplicate_of', at)) chain.push(at);
    return chain;
  }

  // Issues and contributor PRs share GitHub numbering. Roadmap features have
  // their own numbers. A reference alone is never a reason to wait for a PR.
  function requiredPullRequests(body: string): Set<number> {
    const required = new Set<number>();
    let fence = '';
    for (const line of body.split(/\r?\n/)) {
      const marker = /^ {0,3}(\x60{3,}|~{3,})/.exec(line)?.[1];
      if (marker) {
        if (!fence) fence = marker;
        else if (marker.startsWith(fence)) fence = '';
        continue;
      }
      if (fence) continue;
      const list = /^ {0,3}(?:[-*] )?(?:this (?:issue )?)?(?:depends on|waits for|blocked by|requires):?\s+(.+)/i.exec(line)?.[1];
      if (!list) continue;
      const refs = list.trim().replace(/[.!]$/, '').split(/,\s*|\s+and\s+/i);
      if (refs.every((ref) => /^(?:pr\s*)?#\d+$/i.test(ref))) {
        for (const ref of refs) required.add(Number(ref.split('#')[1]));
      }
    }
    return required;
  }

  async function triage(stage: StageContext): Promise<void> {
    const { run } = stage;
    const task = store.mustTask(run.taskId);
    const repo = repoOf(task);
    const policy = ctx.policy(repo.id);
    // features count for themselves, so a number only means something among tasks of the same kind
    const sibling = (t: Task) => t.kind === task.kind && t.number !== task.number;
    const [item, comments] = await Promise.all([itemOf(task, repo), commentsOf(task, repo)]);
    const operator = operatorMessages(task.id);
    const { output, result } = await rt.agent(stage, 'triage', {
      cwd: null, readOnly: true, system: SYSTEM_PROMPT.triage(ctx.ruleFiles(repo.id, task.kind)), resumeSession: null,
      prompt: triagePrompt(item, repo, triageCandidates(task, item, store.tasksIn(repo.id), operator, comments), operator, comments),
    });
    const question = output.eligible ? null : await questionFor(task, repo, policy, output.askReporter);

    rt.complete(run, {}, (current) => {
      const tracked = store.tasksIn(repo.id);
      const others = tracked.filter(sibling);
      const byId = new Map(others.map((t) => [t.id, t]));
      const reaches = (from: Task, target: string, seen = new Set<string>()): boolean =>
        from.dependsOn.some((id) => id === target || (!seen.has(id) && seen.add(id) && byId.has(id) && reaches(byId.get(id)!, target, seen)));
      // a duplicate or dependency the service does not track is a guess, not a fact
      const original = output.duplicateOf === null ? undefined : others.find((t) => t.number === output.duplicateOf);
      // Two issues that each name the other as the original would both be set aside, and the work done by nobody:
      // the one set aside first stays so, and this one is the original.
      const setAsideForThis = original !== undefined && original.state === 'superseded' && duplicateChain(original.id).includes(task.id);
      store.note.set('duplicate_of', task.id, null);
      if (original && !setAsideForThis) {
        store.note.set('duplicate_of', task.id, original.id);
        // what waited for this task waits for the original instead, and the original itself for nothing
        for (const t of others) {
          if (t.dependsOn.includes(task.id)) store.updateTask(t.id, { dependsOn: [...new Set(t.dependsOn.flatMap((id) => (id !== task.id ? [id] : t.id === original.id || reaches(original, t.id) ? [] : [original.id])))] });
        }
        return void store.transition(task.id, 'superseded', { runId: run.id, reason: `Duplicate of ${taskRef(original)}` });
      }
      // turned down only as a duplicate of a task that is itself set aside for this one: it is taken on
      if (!output.eligible && !setAsideForThis) {
        agentSays(run, output.ineligibleReason ?? 'This is not something I can do by myself.');
        const why = firstLine(output.ineligibleReason ?? '');
        // what only the reporter can supply is asked for; anything else is not work for an agent, and no decision of yours is open
        if (question) return waitForReporter(run, question, why || 'more information is needed');
        return void store.transition(task.id, 'set_aside', { runId: run.id, reason: `${TRIAGE_DECLINED}${why || 'not suitable for automation'}` });
      }
      // never create a cycle: two tasks waiting on each other would wait forever
      const dependsOn = others.filter((t) => output.dependsOn.includes(t.number) && !reaches(t, task.id)).map((t) => t.id);
      if (task.kind === 'issue') {
        const required = requiredPullRequests(item.body);
        for (const pr of tracked) {
          if (pr.kind === 'pr_review' && required.has(pr.number) && !isTerminal(pr.state)) dependsOn.push(pr.id);
        }
      }
      const patch: TaskPatch = { scope: withCoarseLocks(cleanScope(output.scope), policy), complexity: output.complexity, dependsOn, plan: output.summary };
      // What the rules leave to a person waits for them, scoped and ready to go. A task a person already sent to work has its answer.
      if (output.needsApproval && current.startedAt === null) {
        agentSays(run, output.needsApproval);
        return void store.transition(task.id, 'blocked', { runId: run.id, reason: `${NEEDS_APPROVAL}${firstLine(output.needsApproval)}`, patch });
      }
      // a retried task is triaged where it stands: the scheduler takes it from `queued` once it has a scope
      if (canTransition(current.state, 'triaged')) store.transition(task.id, 'triaged', { runId: run.id, reason: 'Triage complete', data: { classification: output.classification }, patch });
      else store.updateTask(task.id, { ...patch, stateReason: 'Triage complete' });
    }, result);
    if (question) await askReporter(task.id);
  }

  /* ───── roadmap → features ───── */

  /** Research is read-only. Only separately authorized continuous scans may start their proposals. */
  async function plan(stage: StageContext): Promise<void> {
    const { run } = stage;
    const task = store.mustTask(run.taskId);
    const repo = repoOf(task);
    const policy = ctx.policy(repo.id);
    const goal = task.planRequest;
    const reference = goal ? null : task.brief;
    if (reference && !policy.web.access) {
      rt.complete(run, {}, () => store.transition(task.id, 'blocked', { runId: run.id, reason: 'Web access was turned off before the comparison. Check Rules → Web, then retry.' }));
      return;
    }
    const scheduled = goal ? null : parityPlan(ctx, task);
    if (scheduled?.remaining === 0) {
      rt.complete(run, {}, () => {
        finishParityPlan(ctx, task, 0);
        store.transition(task.id, 'closed', { runId: run.id, reason: 'Backlog target already reached. No research needed.' });
      });
      return;
    }
    const ws = await openWorkspace(task, repo, policy);
    // An unattended loop must not reintroduce work the operator dismissed.
    const tracked = () => store.tasksIn(repo.id).filter((t) => ownWork(t) && (scheduled || t.state !== 'cancelled'));
    // what is open on GitHub, whatever the rules pick up: a feature can already be someone's pull request, or be asked for in an issue
    const open = github.listOpenTitles ? await github.listOpenTitles(repo) : (await github.listWorkItems(repo)).filter((item) => item.state === 'open');
    const rules = ctx.ruleFiles(repo.id, 'feature');
    const { output, result, searches } = await rt.agent(stage, 'plan', {
      cwd: ws.path, baseSha: ws.baseSha, readOnly: true, resumeSession: null,
      system: goal ? SYSTEM_PROMPT.breakdown(rules) : reference ? SYSTEM_PROMPT.compare(rules, scheduled?.remaining) : SYSTEM_PROMPT.plan(rules),
      prompt: planPrompt(repo, policy.features.documents, tracked(), open, reference, scheduled?.round, goal),
    });

    rt.complete(run, { sha: ws.baseSha }, () => {
      const evidence = reference ? compareEvidence(output, searches) : null;
      if (evidence?.error) {
        store.transition(task.id, 'blocked', { runId: run.id, reason: evidence.error });
        return;
      }
      const current = scheduled && parityPlan(ctx, task);
      if (scheduled && !current) {
        store.transition(task.id, 'closed', { runId: run.id, reason: 'Continuous comparison settings changed. No proposals were added.' });
        return;
      }
      const same = (title: string) => reference || goal ? gapKey(firstLine(title)) : firstLine(title.trim()).toLowerCase().replace(/\s+/g, ' ');
      const existing = tracked();
      const known = new Set(existing.map((t) => same(t.title)));
      if (reference || goal) for (const item of open) known.add(same(item.title));
      const openIssues = new Set(open.filter((item) => item.kind === 'issue').map((item) => item.number));
      // an issue that is a task here, or that a feature already answers, is being taken care of
      const answered = new Set(existing.map((t) => (t.kind === 'issue' ? t.number : t.closesIssue)));
      const taken = (issue: number | null) => issue !== null && answered.has(issue);
      // a model repeats itself, and lists what it was told is tracked: the same title is one feature
      // the documents' own short name of a milestone ("M2") goes in front of the title, and so into the branch and the pull request
      const named = (evidence?.features ?? output.features).map((f) => {
        const milestone = /^[\w.][\w. -]{0,19}$/.test(f.milestone?.trim() ?? '') ? f.milestone!.trim() : null;
        const bare = f.title.trim();
        return { ...f, milestone, bare, title: milestone && !same(bare).startsWith(same(milestone)) ? `${milestone}: ${bare}` : bare };
      });
      // a feature listed before milestones were named is tracked under its bare title
      const fresh = named.filter((f) => {
        const bare = same(f.bare), title = same(f.title);
        if (!bare || !f.brief.trim() || taken(f.issue) || known.has(bare) || known.has(title)) return false;
        known.add(bare).add(title);
        return true;
      }).slice(0, Math.min(MAX_FEATURES, current?.remaining ?? MAX_FEATURES));
      // a number a model wrote counts only when it is an open issue; of several features naming one issue, the last finishes it
      const closes = new Map(fresh.flatMap((f, index) => (f.issue !== null && openIssues.has(f.issue) ? [[f.issue, index] as const] : [])));
      const home = `https://github.com/${repo.owner}/${repo.name}`;
      const first = Number(store.meta.get(`feature_seq:${repo.id}`) ?? 0) + 1;
      const featureIds: string[] = [];
      fresh.forEach((feature, index) => {
        const source = feature.source.trim().replace(/^\.?\//, '');
        // a path a model wrote goes into a link only when it is a plain path
        const linkable = /^[\w.-][\w./ -]*$/.test(source) && !source.split('/').includes('..');
        const created = store.insertTask({
          ...FRESH_TASK, id: randomUUID(), repoId: repo.id, kind: 'feature', number: first + index, title: firstLine(feature.title),
          brief: [feature.brief.trim(), reference && `Reference: ${reference.replace('\n', ' · ')}`, feature.milestone && `Milestone: ${feature.milestone}`, source && `Source: ${source}`].filter(Boolean).join('\n\n'),
          closesIssue: feature.issue !== null && closes.get(feature.issue) === index ? feature.issue : null,
          url: linkable ? `${home}/blob/${repo.defaultBranch}/${encodeURI(source)}` : home, author: task.author, priority: current?.autoStart ? 3 : 2, policyVersion: ctx.policyVersion(),
          startedAt: current?.autoStart ? store.iso() : null,
          stateReason: goal ? HELD_REASON : null,
          // in the order they were listed: the most valuable first
          createdAt: new Date(ctx.now() + index).toISOString(),
        });
        featureIds.push(created.id);
      });
      if (fresh.length) store.meta.set(`feature_seq:${repo.id}`, String(first + fresh.length - 1));
      if (goal) {
        const reason = fresh.length ? `Created ${plural(fresh.length, 'task')}. Choose which to start.`
          : output.features.length ? 'All proposed tasks are already tracked.' : 'No new tasks proposed. See the plan for details.';
        store.event({ type: 'roadmap.planned', repoId: repo.id, taskId: task.id, runId: run.id, message: reason, data: { featureIds, listed: output.features.length } });
        store.transition(task.id, 'closed', { runId: run.id, reason, patch: { plan: output.summary } });
        return;
      }
      if (evidence) {
        const { documents, excluded } = evidence;
        const plan = comparisonReport(output.summary, documents, searches, excluded, ws.baseSha, store.iso(), fresh.map((f) => ({ title: firstLine(f.title), source: f.source })));
        const reason = !fresh.length ? 'No new gaps were added in the areas checked.'
          : current?.autoStart ? `Queued ${plural(fresh.length, 'feature')} for implementation.`
          : `Proposed ${plural(fresh.length, 'feature')} for review. Nothing has started.`;
        if (current) finishParityPlan(ctx, task, fresh.length, output.areas);
        store.event({ type: 'roadmap.compared', repoId: repo.id, taskId: task.id, runId: run.id, message: `${task.title} · ${reason}`, data: { searches, sources: documents.length, excluded, featureIds, ...(current && { round: current.round }) } });
        store.transition(task.id, 'closed', { runId: run.id, reason, patch: { plan } });
        return;
      }
      const documents = output.documents.map((path) => path.trim()).filter(Boolean);
      const from = documents.length ? ` in ${documents.slice(0, 6).join(', ')}${documents.length > 6 ? ', …' : ''}` : '';
      const reason = !documents.length ? 'No roadmap, parity, TODO or plan document was found' : fresh.length ? `Found ${plural(fresh.length, 'feature')}${from}. Pick the ones to work on.` : `Nothing new was found${from}`;
      store.event({ type: 'roadmap.read', repoId: repo.id, taskId: task.id, runId: run.id, message: `${taskRef(task)}: ${reason}`, data: { documents, features: fresh.length, featureIds, listed: output.features.length, answerIssues: [...closes.keys()] } });
      // `closed`, not `completed`: that one means a pull request was merged
      store.transition(task.id, 'closed', { runId: run.id, reason, patch: { plan: output.summary } });
    }, result);
  }

  /* ───── implement / revise ───── */

  /** A broken base can fail many branches at once. Include upstream fixes in the existing CI revision, subject to
   * the ordinary revision budget. This never restarts a parked task or grants access to a contributor branch. */
  async function refreshForRevision(task: Task, repo: Repo, ws: Workspace, signal: AbortSignal, ci: boolean) {
    if (!ownWork(task) || !repo.enabled || repo.mode !== 'draft_pr' || task.branch !== ws.branch ||
      task.headSha !== ws.headSha || task.baseRef !== repo.defaultBranch || continues(task.id) || ctx.paused() || signal.aborted) return null;
    if (ci && (!workspace.refreshForCi || task.prNumber === null || ciSkipped(task.id, ws.headSha))) return null;
    if (!ci && !workspace.mergeConflictingBase) return null;
    if (task.prNumber !== null) {
      if (store.publications.get(task.id, 'create_draft_pr', ws.headSha)?.status !== 'done') return null;
      const current = await github.getWorkItem(repo, task.prNumber);
      const pr = current?.pr;
      if (!pr || current.state !== 'open' || current.merged || pr.isFork || pr.headRef !== ws.branch || pr.headSha !== ws.headSha ||
        pr.baseRef !== repo.defaultBranch || signal.aborted || ctx.paused()) return null;
    }
    const input = { branch: ws.branch, headSha: ws.headSha, baseRef: repo.defaultBranch, baseSha: ws.baseSha };
    const refresh = ci ? workspace.refreshForCi! : workspace.mergeConflictingBase!;
    return refresh.call(workspace, ws.path, input, approvedResolutions(repo.id));
  }

  function approvedResolutions(repoId: string): Record<string, string> {
    return JSON.parse(store.meta.get(`approved_resolutions:${repoId}`) ?? '{}');
  }

  /** Cache Git identifiers only. A different head, a failed review, or a PR that
   * never cleared merge checks cannot teach another task a resolution. */
  function rememberResolutions(task: Task, head: string) {
    const pending = store.note.get('resolution_candidates', task.id);
    if (!pending) return;
    store.note.set('resolution_candidates', task.id, null);
    const { sha, keys } = JSON.parse(pending) as { sha: string; keys: string[] };
    if (sha !== head || task.reviewVerdict !== 'approve' || task.reviewedSha !== head || task.validatedSha !== head) return;
    const cache = approvedResolutions(task.repoId);
    for (const key of keys) {
      delete cache[key];
      cache[key] = head;
    }
    store.meta.set(`approved_resolutions:${task.repoId}`, JSON.stringify(Object.fromEntries(Object.entries(cache).slice(-256))));
  }

  async function implement(stage: StageContext): Promise<void> {
    const { run } = stage;
    const task = store.mustTask(run.taskId);
    const repo = repoOf(task);
    const policy = ctx.policy(repo.id);
    const foreign = rt.foreignHead(task);
    // someone else's pull request: the checkout is their branch, and only what must change is fixed
    const fixing = task.kind === 'pr_review';
    const ws = await openWorkspace(task, repo, policy);
    if ((foreign || fixing) && ws.headSha !== task.headSha) throw new RunFailure('validation', 'The workspace is not at the commit that was pushed to the branch');

    const failedChecks = task.headSha === null ? [] : [...store.checksOf(task.id).filter((c) => c.sha === task.headSha && c.source === 'local' && c.required && c.status === 'failed'), ...failedCi(task.id, task.headSha)];
    const findings = task.reviewedSha === task.headSha && task.reviewVerdict === 'request_changes' ? store.findingsOf(task.id).filter((f) => f.status === 'open' && (!fixing || mustFix(f))) : [];
    const hasWork = task.headSha !== null && ws.headSha === task.headSha && ws.headSha !== ws.baseSha;
    // work that is already committed and has nothing to fix (parked for a scope lock, crash, re-queue) is not redone; someone else's commit is never built on
    // operator messages waiting for an answer. Someone else's commit is never built on, so there they keep waiting.
    const asked = foreign ? 0 : store.chat.queued(task.id).length;
    // our own pull request stopped merging cleanly (see `checkConflict`): the base branch is merged in before the agent goes on
    const outdated = !fixing && task.headSha !== null && store.note.get('conflict', task.id) === task.headSha;
    const needsAgent = !foreign && (run.stage === 'revising' || !hasWork || failedChecks.length > 0 || findings.length > 0 || asked > 0 || outdated);

    rt.step(run, () => {
      const patch: TaskPatch = { branch: ws.branch, baseRef: baseRefOf(task, repo), baseSha: ws.baseSha };
      if (store.mustTask(task.id).state === 'planning') store.transition(task.id, 'implementing', { runId: run.id, patch });
      else store.updateTask(task.id, patch);
      if (asked) store.chat.take(task.id, run.id);
    });
    /** The run's messages leave the queue and its answer joins the chat, in the run's final write. */
    const say = (text: string | null | undefined, choices?: ChatChoice[]) => {
      store.chat.answered(task.id, run.id);
      agentSays(run, text, choices);
    };

    let output: ImplementOutput | null = null;
    let result: AgentRunResult | null = null;
    let baseSha = ws.baseSha;
    let subject = '';
    let candidates: string[] = [];
    if (needsAgent) {
      const item = await itemOf(task, repo);
      const transfer = fixing ? transferOf(task.id) : null;
      if (transfer && (!matchesTransfer(transfer, item) || item.pr?.headSha !== transfer.headSha ||
        fixRefusal(task, repo, policy, item.pr.headRef, theirBranch(item.pr)) || await github.isBranchProtected(headRepoOf(repo, item.pr), item.pr.headRef))) {
        return void rt.complete(run, {}, () => giveUpFix(task.id, 'The selected PR changed or its branch no longer allows fixes', { runId: run.id }));
      }
      // a pull request that conflicts with its base gets the base merged in, and the agent resolves what git could not
      const conflicting = outdated || (fixing && task.headSha !== null && (item.pr?.mergeable === false || reviewRecord(task.id, task.headSha).conflictsWith !== null));
      // A person explicitly retrying a blocked CI failure re-enters through planning rather than revising.
      const ciRevision = !fixing && !asked && !findings.length && policy.validation.requireCi && failedChecks.some((c) => c.source === 'ci');
      // Fix a real collision during an existing correction so it doesn't need another PR cycle.
      // No speculative merge when main merely advanced, or for new work and operator messages.
      const correcting = !fixing && !asked && hasWork && (findings.length || failedChecks.length);
      const merged = conflicting ? await workspace.mergeBase(ws.path, baseRefOf(task, repo), fixing ? undefined : {
        branch: ws.branch, headSha: task.headSha!, baseSha: ws.baseSha, approved: approvedResolutions(repo.id),
      })
        : correcting ? await refreshForRevision(task, repo, ws, stage.signal, ciRevision) : null;
      const { combined = [], reused = [], fingerprints = [] } = merged?.assistance ?? {};
      const fixed = [...combined, ...reused];
      if (merged) {
        baseSha = merged.baseSha;
        // Learn only from dedicated first-party repairs. An unrelated change to the
        // same file in a normal revision must never become part of a saved resolution.
        if (outdated && !asked && !findings.length && !failedChecks.length && task.reviewVerdict === 'approve'
          && task.reviewedSha === ws.headSha && task.validatedSha === ws.headSha) candidates = fingerprints;
        const doing = merged.resumed ? `Continuing the interrupted merge with ${baseRefOf(task, repo)}`
          : merged.conflicts.length ? `Resolving the conflict with ${baseRefOf(task, repo)} in ${plural(merged.conflicts.length, 'file')}`
          : fixed.length ? `Resolved ${plural(fixed.length, 'file')} automatically` : `Bringing it up to date with ${baseRefOf(task, repo)}: git found no conflict`;
        rt.step(run, () => {
          store.updateTask(task.id, { stateReason: doing });
          if (fixed.length) store.event({ type: 'git.resolved', taskId: task.id, repoId: repo.id, runId: run.id,
            message: `Combined ${plural(combined.length, 'shared document')} and reused ${plural(reused.length, 'verified resolution')}`,
            data: { sha: ws.headSha, baseSha, combined: combined.length, reused: reused.length, paths: fixed.map((p) => rt.redact(p).slice(0, 300)) } });
          if (merged.conflicts.length) {
            const paths = merged.conflicts.slice(0, 100).map((p) => rt.redact(p).slice(0, 300));
            store.event({ type: 'git.conflict', taskId: task.id, repoId: repo.id, runId: run.id,
              message: `${doing}: ${paths.slice(0, 3).join(', ')}`,
              data: { sha: ws.headSha, baseSha, paths, count: merged.conflicts.length, during: conflicting ? 'repair' : ciRevision ? 'ci' : 'revision' } });
          }
          if (!conflicting && ciRevision) store.event({ type: 'ci.base_updated', taskId: task.id, repoId: repo.id, runId: run.id,
            message: `Brought ${repo.defaultBranch} at ${short(baseSha)} into the workspace to check for upstream fixes to failing CI`,
            data: { sha: ws.headSha, baseSha, previousBaseSha: ws.baseSha, conflicts: merged.conflicts.length } });
        });
      }
      // GitHub can report a conflict that disappears by the time we fetch. A clean merge
      // of an already approved head still goes through validation, independent review and CI.
      const onlyMerge = conflicting && merged && !merged.resumed && !merged.conflicts.length && !transfer && !asked && !findings.length && !failedChecks.length
        && task.reviewVerdict === 'approve' && task.reviewedSha === ws.headSha && task.validatedSha === ws.headSha;
      if (onlyMerge) {
        subject = `Merge ${baseRefOf(task, repo)} into ${ws.branch}`;
        await workspace.commitAll(ws.path, subject);
      } else {
        // CI reports only which check failed: the end of its log says why. Without it the agent works from the name alone.
        const logged = new Set(failedChecks.filter((check) => check.source === 'ci' && check.url).slice(0, MAX_CHECK_LOGS));
        const withLogs = await Promise.all(failedChecks.map(async (check) => (logged.has(check) ? { ...check, outputTail: await github.getCheckLog(repo, check.url!).then((log) => log && rt.redact(log), () => null) } : check)));
        // A session belongs to one provider. Switching to a standby starts from the
        // current checkout and evidence without first trying a foreign session ID.
        const history = store.runsOf(task.id).filter((r) => r.role === 'implement' && r.id !== run.id);
        const stagingFailure = history.find(r => r.sha === task.headSha && r.failureDetail === STAGING_RETRY);
        const retryStaging = !!stagingFailure && stagingFailure === history[0];
        const interrupted = retryStaging || history[0]?.status === 'timeout' || history[0]?.status === 'cancelled';
        // A long conversation can replay millions of cached tokens on every
        // correction. Restart from the committed work and current evidence.
        const previous = history.find(r => r.sessionRef);
        const fresh = !interrupted && !asked && hasWork && run.stage === 'revising' &&
          (previous?.usage.cacheReadTokens ?? 0) >= 2_000_000;
        ({ output, result } = await rt.agent(stage, 'implement', {
          cwd: ws.path, baseSha, readOnly: false, system: SYSTEM_PROMPT.implement(ctx.workflowMd(), ctx.ruleFiles(repo.id, task.kind), fixing),
          prompt: implementPrompt({ item, repo, task, interrupted, findings, reference: transfer, failedChecks: withLogs, offLimits: policy.paths.restricted, operator: operatorMessages(task.id, run.id),
            merged: merged && { base: baseRefOf(task, repo), conflicts: merged.conflicts, resolved: fixed, resumed: merged.resumed }, comments: await commentsOf(task, repo) }),
          resumeSession: !retryStaging && !fresh && previous?.provider === run.provider && previous.model === run.model ? previous.sessionRef : null, readDirs: readDirs(task.id),
        }));
        const { needsHuman: question, choices } = output;
        if (question) {
          // A fresh writer must verify the edits. Never turn a request for help into a commit.
          if (merged && hasWork && !fixing && !asked && !output.askReporter && !choices.length &&
              run.stage === 'revising' && !stagingFailure && task.attempts + 1 < policy.retries.maxAttempts && stagingProblem.test(question)) {
            throw new RunFailure('provider_error', STAGING_RETRY, result);
          }
          // a pull request that cannot be brought up to date here is merged by a person, like any other we do not merge
          const reason = outdated ? `Not merged by CraftOps: pull request #${task.prNumber} conflicts with ${baseRefOf(task, repo)} and could not be brought up to date (${firstLine(question)}). Merge it yourself.` : `The agent stopped and asks for a human: ${firstLine(question)}`;
          // what only the reporter of the issue can supply is asked of them; a pull request that exists already is yours to decide on
          const ask = fixing || task.prNumber !== null ? null : await questionFor(task, repo, policy, output.askReporter);
          rt.complete(run, {}, () => {
            // a choice is offered only where the operator is the one asked: not when the task goes back to an author or waits for a reporter
            say(question, fixing || ask ? [] : choices);
            // work that cannot go on by itself waits for a human; someone else's pull request goes back to its author
            if (fixing) giveUpFix(task.id, reason, { runId: run.id });
            else if (ask) waitForReporter(run, ask, firstLine(question));
            else store.transition(task.id, 'blocked', { runId: run.id, reason });
          }, result);
          if (ask) await askReporter(task.id);
          return;
        }
        // the title the agent gave the commit, without a type it repeated in front; where it gave none, the first line of its summary
        const title = output.commitTitle.replace(/^\s*(?:fix|feat|chore|docs|test|refactor)(?:\([^)]*\))?:\s*/i, '').trim().replace(/\.$/, '');
        const named = { type: output.commitType, summary: commitSubject(title || output.summary), issue: issueOf(task) };
        subject = renderTemplate(templateFor(task, policy.publishing.commitFormat), named);
        const body = commitBody(output.summary, title !== '');
        await workspace.commitAll(ws.path, body ? `${subject}\n\n${body}` : subject);
        // Keep the first title for the merge commit description, even when a revision has a different title.
        if (!fixing && title && store.note.get('commit_title', task.id) === null) store.note.set('commit_title', task.id, renderTemplate(withoutIssue(policy.publishing.commitFormat), named));
        // what the pull request says about itself: the whole change as it now stands. A run that gives none leaves the earlier one, or the first run's summary.
        const whole = output.description.trim() || (store.note.get('description', task.id) === null ? output.summary.trim() : '');
        if (!fixing && whole) store.note.set('description', task.id, whole);
      }
    }
    const head = await workspace.headSha(ws.path);
    const diff = await workspace.diff(ws.path, baseSha);
    const answer = output?.reply ?? output?.summary;
    const paths = diff.files.map((f) => f.path);
    const restricted = (fixing && task.headSha !== null ? await fixPaths(ws, policy, paths, fixBase(task.id) ?? task.headSha) : paths).filter((p) => isRestricted(p, policy));
    // a question was answered and nothing was open to fix: the commit and its evidence stand, and the task goes on from them
    const onlyAnswered = asked > 0 && run.stage !== 'revising' && !failedChecks.length && !findings.length;
    if (!diff.files.length || (needsAgent && head === ws.headSha && !onlyAnswered)) {
      return void rt.complete(run, {}, () => {
        say(answer);
        if (asked && !diff.files.length) store.transition(task.id, 'blocked', { runId: run.id, reason: 'The agent answered without changing anything — write in the chat to continue' });
        else if (fixing) giveUpFix(task.id, 'The fix changed nothing', { runId: run.id });
        else store.transition(task.id, 'blocked', { runId: run.id, reason: `${run.stage === 'revising' ? 'The revision' : 'The agent'} produced no changes — needs human review` });
      }, result);
    }

    rt.complete(run, { sha: head }, (current) => {
      say(answer);
      store.setArtifact(task.id, { diff: rt.redact(diff.patch), changedFiles: diff.files });
      // the plan describes the commit: an answer that changed nothing leaves it as it is
      const patch: TaskPatch = { headSha: head, baseSha, ...(output && head !== task.headSha && { plan: `${output.summary}\n\n${output.plan}`.trim() }) };
      if (fixing) {
        // our commit on their branch: remembered with the commit on GitHub it sits on, until it is pushed
        if (fixBase(task.id) === null) store.note.set('fix_base', task.id, task.headSha);
        store.note.set('fix_commits', task.id, JSON.stringify([...fixCommits(task.id), { sha: head, subject: subject.split('\n', 1)[0]! } satisfies FixCommit]));
      }
      if (restricted.length) {
        // someone else's pull request goes back to its author, like any fix that cannot go on
        if (fixing) return giveUpFix(task.id, `The fix would change restricted path ${restricted.join(', ')}`, { runId: run.id });
        return void store.transition(task.id, 'blocked', { runId: run.id, patch, reason: `Change touches restricted path ${restricted.join(', ')} — needs human review` });
      }
      // a pull request review reserves no files, and neither does a fix on it
      if (fixing) return void store.transition(task.id, 'validating', { runId: run.id, patch, data: { sha: head, files: paths.length } });
      if (candidates.length) store.note.set('resolution_candidates', task.id, JSON.stringify({ sha: head, keys: candidates }));
      else if (head !== task.headSha) store.note.set('resolution_candidates', task.id, null);
      // what the change really touched, beyond what triage predicted
      const touched = withCoarseLocks(paths, policy);
      // Shared work needs explicit lock names. A broad scope such as "*" covers Cargo.lock
      // for path matching but heldAlone() only reserves the exact lock name on redispatch.
      const outside = touched.filter((p) => policy.concurrency.shareFiles && policy.paths.coarseLock.includes(p)
        ? !current.scope.includes(p)
        : !scopesOverlap([p], current.scope));
      if (outside.length) patch.scope = [...current.scope, ...outside];
      // of that, what this task has to hold alone (see `heldAlone`) and does not hold yet
      const locks = store.locks().filter((l) => l.repoId === task.repoId);
      const mine = locks.find((l) => l.taskId === task.id)?.paths ?? [];
      const claim = heldAlone(touched, policy).filter((p) => !scopesOverlap([p], mine));
      if (claim.length) {
        const holders = locks.filter((l) => l.taskId !== task.id && scopesOverlap(claim, l.paths)).map((l) => store.mustTask(l.taskId));
        if (holders.length) {
          // the commit stays in the workspace; the task continues from it once the files are free
          const reason = `Waiting for ${holders.map((t) => `${taskRef(t)} "${t.title}"`).join(', ')} to release ${claim.slice(0, 3).join(', ')}${claim.length > 3 ? ', …' : ''}`;
          return void store.transition(task.id, 'waiting_scope_lock', { runId: run.id, patch, reason, data: { blockedByTaskIds: holders.map((t) => t.id) } });
        }
        store.lock(current, claim);
      }
      store.transition(task.id, 'validating', { runId: run.id, patch, data: { sha: head, files: paths.length } });
    }, result);
  }

  /* ───── validate (deterministic) ───── */

  /** Screening can defer a review, never approve one. Recheck the exact branch
   * and the operator's publishing rules before sending any optional notice. */
  async function notifyAuthor(taskId: string, hold: Hold): Promise<void> {
    const task = store.mustTask(taskId);
    const sha = task.headSha;
    const repo = repoOf(task);
    if (!sha || ctx.paused() || !ctx.policy(repo.id).publishing.preflightComment.trim() ||
        store.publications.get(taskId, 'preflight_comment', sha)) return;
    try {
      if (!samePullRequest(task, await github.getWorkItem(repo, task.number))) return;
      const now = store.mustTask(taskId);
      const policy = ctx.policy(repo.id);
      if (ctx.paused() || now.version !== task.version || store.note.get('preflight', taskId) !== hold ||
          !checkPublication(publicationRequest(now, repoOf(now), policy, 'preflight_comment', false)).allowed) return;
      const body = publishable(policy.publishing.preflightComment.replaceAll('{reason}', instructions[hold]), 2000);
      // At most one attempt per commit, including when a network timeout makes the outcome uncertain.
      store.write(() => {
        store.publications.begin(taskId, 'preflight_comment', sha);
        store.publications.done(taskId, 'preflight_comment', sha, null);
      });
      const { url, already = false } = await github.upsertComment(repo, task.number, { marker: REVIEW_MARKER, oldMarkers: OLD_REVIEW_MARKERS, body, unlessAnswered: sha });
      store.event({ type: 'publication.comment', taskId, repoId: repo.id, message: already ? 'This commit already has feedback' : 'Posted the configured pre-review message', data: { sha, url, already } });
    } catch (error) {
      store.event({ type: 'publication.failed', level: 'warn', taskId, repoId: repo.id, message: `Could not confirm the pre-review message: ${errorText(error)}` });
    }
  }

  async function validate(stage: StageContext): Promise<void> {
    const { run, signal, log } = stage;
    const task = store.mustTask(run.taskId);
    const repo = repoOf(task);
    const policy = ctx.policy(repo.id);
    const { commands, runContributorCode } = policy.validation;
    const head = task.headSha;
    const fixing = fixBase(task.id) !== null;
    let snapshot: CiCheck[] | undefined;
    if (task.kind === 'pr_review' && task.contributorOwned && head && !fixing && !takenOver(task.id) &&
        store.note.get('fix_gave_up', task.id) !== head && task.reviewedSha !== head &&
        (policy.review.screenContributors || policy.review.codeRabbit !== 'off')) {
      const [item, checks, threads] = await Promise.all([
        github.getWorkItem(repo, task.number),
        github.getChecks(repo, head, task.baseRef ?? undefined),
        blockingThreads(github, repo, task, policy.review.codeRabbit).catch((error) => {
          if (retryHint(error) !== null) throw error;
          // An unavailable thread service need not stop read-only review. Merging checks again.
          return false;
        }),
      ]);
      if (!samePullRequest(task, item)) return void rt.complete(run, {}, () => {
        store.backoffs.set('task', task.id, ctx.now() + 60_000);
        store.transition(task.id, 'queued', { runId: run.id, reason: 'The pull request changed before validation. Refreshing from GitHub.' });
      });
      const screened = cleanCi(checks);
      snapshot = screened;
      let hold: Hold | null = threads ? 'threads' : null;
      if (!hold && policy.review.screenContributors && item?.pr) {
        if (item.pr.mergeable === false && !(await mayFix(task, repo, policy, item.pr, true))) hold = 'conflict';
        else if (policy.validation.requireCi && !ciSkipped(task.id, head) && ciVerdict(snapshot, short(head)).status === 'failed' &&
          !(await mayFix(task, repo, policy, item.pr, false))) hold = 'ci';
      }
      if (hold) {
        const reason = hold;
        const applied = rt.complete(run, { sha: head }, () => {
          store.setChecks(task.id, head, 'ci', screened.map((c) => ciToCheck(c, store.iso())));
          store.note.set('preflight', task.id, reason);
          store.transition(task.id, 'changes_requested', { runId: run.id, reason: `Waiting before review. ${instructions[reason]}`, data: { preflight: reason, sha: head } });
        });
        if (applied) await notifyAuthor(task.id, reason);
        return;
      }
    }
    const ws = await cleanAt(task, repo, policy, await openWorkspace(task, repo, policy));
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

    // Code CraftOps did not write runs only where the rules allow it: in a container, or on this computer once a review has read it
    // and CraftOps is fixing it. A commit nobody has looked at yet is never run here: CI is its evidence.
    const runner = !commands.length ? null : runContributorCode === 'host' && fixing ? 'host' : runContributorCode === 'container_only' && (await workspace.capabilities()).container ? 'container' : null;
    const results = runner ? await workspace.validate(ws.path, commands, { runner, signal, onLog: log }) : null;
    // GitHub has no checks for a fix that is not pushed yet
    const ci = fixing ? [] : snapshot ?? cleanCi(await github.getChecks(repo, head, task.baseRef ?? undefined));
    rt.complete(run, { sha: head }, () => {
      const local = results ? results.map((r) => localToCheck(r, store.iso())) : ci.length ? [] : [skipped('This code is not executed; read-only inspection only.')];
      const checks = [...store.setChecks(task.id, head, 'local', local), ...store.setChecks(task.id, head, 'ci', ci.map((c) => ciToCheck(c, store.iso())))];
      // Resuming a stopped revision re-enters through the queue. Run the requested transfer before approval.
      const pendingTransfer = !fixing && transferOf(task.id)?.headSha === head;
      store.transition(task.id, pendingTransfer ? 'revising' : 'reviewing', { runId: run.id, patch: { validatedSha: head }, data: { sha: head, checkIds: checks.map((c) => c.id) } });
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

    // our own commits on someone's pull request that are not pushed yet sit on this commit, the one GitHub has
    const onto = fixBase(task.id);
    // the reviewer sees the change itself and the check evidence, never the implementer's own account of it
    const [diff, item, revisionDiff] = await Promise.all([
      isPr && onto === null ? github.getPullRequestDiff(repo, task.number) : workspace.diff(ws.path, ws.baseSha).then((d) => d.patch),
      itemOf(task, repo),
      task.reviewedSha && task.reviewedSha !== head ? workspace.revisionPatch?.(ws.path, task.reviewedSha, head).catch(() => undefined) : undefined,
    ]);
    if (isPr && !samePullRequest(task, item, onto ?? head)) {
      return requeue('The pull request changed before review. Refreshing its validation.');
    }
    const pr = isPr ? await pullRequestContext(task, repo, item) : undefined;
    const checks = store.checksOf(task.id).filter((c) => c.sha === head);
    // what the last review asked for, when this is another commit: the reviewer judges the fix instead of starting over.
    // What a review of our own work let through was not sent back to be fixed, so it is not asked for again
    const history = isPr || task.reviewVerdict === 'request_changes' ? store.findingsOf(task.id) : [];
    const earlier = history.filter((f) => f.status === 'open' && f.sha !== head);
    // our own work past its rounds at the full bar: only a blocking finding sends it back, and what is left is followed up once it is merged
    const late = !isPr && task.revision >= policy.review.strictRounds;
    const { output, result } = await rt.agent(stage, 'review', { cwd: ws.path, baseSha: ws.baseSha, readOnly: true, system: SYSTEM_PROMPT.review(ctx.ruleFiles(repo.id, task.kind)), prompt: reviewPrompt({ item, repo, sha: head, baseSha: ws.baseSha, previousSha: task.reviewedSha, diff, revisionDiff, checks, operator: operatorMessages(task.id), pr, earlier, late }), resumeSession: null, readDirs: readDirs(task.id) });

    const watched = watchedPr(task);
    const latest = watched === null ? null : await github.getWorkItem(repo, watched);
    const remote = latest?.pr;
    const current = watched === null ? await workspace.headSha(ws.path) : remote?.headSha;
    if (remote && remote.baseRef !== baseRefOf(task, repo)) return requeue('The target branch changed during review. Revalidating.', result);
    if (current !== (onto ?? head)) return requeue('The commit changed while it was being reviewed — reviewing the new one', result);
    if (isPr && !samePullRequest(task, latest, onto ?? head)) return requeue('The pull request changed during review. Refreshing from GitHub.', result);
    const ci = others && onto === null && policy.validation.requireCi ? cleanCi(await github.getChecks(repo, head, task.baseRef ?? undefined)) : [];

    // The gate and the published list of required PR fixes must agree. Only our
    // own work can enter the configured late rounds with a lower threshold.
    const required = output.findings.some((f) => late ? f.severity === 'blocking' : mustFix(f));
    const verdict = output.verdict === 'approve' && required ? 'request_changes' : late && output.verdict === 'request_changes' && !required ? 'approve' : output.verdict;
    // someone else's pull request that has to change, or conflicts with its base, is fixed here when the rules allow it
    const fixable = pr !== undefined && item.pr !== null && ((verdict === 'request_changes' && output.findings.some(mustFix)) || (verdict === 'approve' && pr.conflictsWith !== null));
    const fix = fixable && (await mayFix(task, repo, policy, item.pr!, verdict === 'approve'));
    // one a person took over that only its branch keeps from being fixed is continued on a branch of ours, which the default branch takes
    const carryOn = fixable && !fix && verdict === 'request_changes' && onto === null && !transferOf(task.id) && takenOver(task.id) && store.note.get('fix_gave_up', task.id) === null
      && baseRefOf(task, repo) === repo.defaultBranch && fixRefusal(task, repo, policy, task.branch, WRITABLE) === null;
    const applied = rt.complete(run, { sha: head }, (fresh) => {
      const findings = store.setFindings(task.id, run.id, head, output.findings);
      agentSays(run, `${VERDICT_WORDS[verdict]} ${output.summary}`);
      const patch: TaskPatch = { reviewedSha: head, reviewVerdict: verdict };
      if (isPr) store.note.set('reviewed_paths', task.id, JSON.stringify(pathsIn(diff).filter((p) => p.length <= 300).slice(0, 300)));
      const input: TransitionInput = { runId: run.id, patch, data: { sha: head, findingIds: findings.map((f) => f.id) } };
      store.event({ type: 'review.recorded', repoId: repo.id, taskId: task.id, runId: run.id, actor: { kind: 'agent', id: run.provider }, message: `Review of ${short(head)}: ${verdict.replace('_', ' ')}`, data: { sha: head, verdict, summary: output.summary, findings: findings.length, conflictsWith: pr?.conflictsWith ?? null } });
      // this review deals with the conflict of this commit (the fixer, or the comment to its author): `resolveConflict` leaves it alone
      if (pr?.conflictsWith) store.note.set('conflict', task.id, head);
      // an approval that leaves something that should be fixed is followed up by itself once merged; a follow-up is not followed up again
      if (!isPr) store.note.set('follow_up', task.id, verdict === 'approve' && findings.some(mustFix) && store.note.get('followed_from', task.id) === null ? '1' : null);
      // The intent to comment is recorded with the review itself, so a crash before it is posted is repaired at the next start.
      // A commit that is being fixed, or is not on GitHub yet, gets no comment: the one after the push says it all.
      // nor does one that is continued in a pull request of ours: that one refers to theirs
      if (isPr && policy.publishing.postReviewComments && !fix && !carryOn && onto === null) store.publications.begin(task.id, 'comment', head);
      if (verdict === 'needs_human') store.transition(task.id, 'blocked', { ...input, reason: `The reviewer asks for a human: ${firstLine(output.summary)}` });
      else if (verdict === 'request_changes' && (!isPr || fix) && fresh.revision >= 2 &&
        findings.some(f => {
          if (!mustFix(f) || !f.file) return false;
          const matches = history.filter(p => p.file === f.file && p.title.trim().toLowerCase() === f.title.trim().toLowerCase() && mustFix(p) && p.sha !== head);
          return matches.some(p => p.status === 'open') && new Set(matches.map(p => p.sha)).size >= 2;
        })) {
        store.transition(task.id, 'blocked', { ...input, reason: 'The same required review finding recurred on three commits. Inspect the fixes before retrying.' });
      } else if (fix) {
        store.note.set('fix_up_to_date', task.id, verdict === 'approve' ? '1' : null);
        if (verdict === 'approve') countUpToDate(task.id);
        if (pr?.conflictsWith) input.data = { ...input.data, conflictsWith: pr.conflictsWith };
        rt.revise(fresh, pr?.conflictsWith ? `${short(head)} conflicts with ${pr.conflictsWith} — bringing it up to date` : `Review found ${plural(findings.length, 'issue')} on ${short(head)} — fixing what must change`, verdict === 'approve' ? null : 'The fixes for this pull request are used up', input);
      } else if (onto !== null && verdict !== 'approve') giveUpFix(task.id, `The review still asks for changes after ${plural(fresh.revision, 'fix round')}`, input);
      else if (verdict === 'approve') {
        // the bot's own commit is published next, and so is a fix; for anyone else's commit, CI decides between ready and waiting
        store.updateTask(task.id, patch);
        if (others && onto === null) settleCi(task.id, head, ci, { runId: run.id, data: input.data });
      } else if (carryOn) continueInOwnPr(fresh, findings, input);
      else if (isPr) {
        // their own pull request that was being fixed here has no other author to wait for: it is theirs to fix, or to hand back with a retry
        // one a person took over says why it is back with its author
        const mine = !task.contributorOwned;
        const refused = !mine && takenOver(task.id) && item.pr !== null ? fixRefusal(task, repo, policy, item.pr.headRef, theirBranch(item.pr)) : null;
        const next = (mine || takenOver(task.id)) && store.note.get('fix_gave_up', task.id) !== null ? `CraftOps stopped fixing it. ${mine ? 'Retry' : 'Take it over again'} to have it fixed again`
          : refused ? `it cannot be fixed here (${refused.replace(/\.$/, '')}), so it waits for the author` : 'waiting for the author';
        store.transition(task.id, 'changes_requested', { ...input, reason: `Review found ${plural(findings.length, 'issue')} on ${short(head)} — ${next}` });
      }
      else rt.revise(fresh, `Review requested changes (${plural(findings.length, 'finding')})`, `Revision limit reached: the review still requests changes after ${plural(fresh.revision, 'revision')}`, input);
    }, result);
    if (!applied) return;
    if (onto !== null) {
      if (verdict === 'approve') await pushFix(task.id);
    } else if (isPr) await postReviewComment(task.id);
    else if (verdict === 'approve' && !others) await publish(task.id);
  }

  /* ───── publication (control plane only, always through the gate) ───── */

  function publicationRequest(task: Task, repo: Repo, policy: Policy, operation: PublicationRequest['operation'], branchProtected: boolean): PublicationRequest {
    const skipped = ciSkipped(task.id, task.headSha);
    const required = task.headSha === null ? [] : store.checksOf(task.id).filter((c) => c.sha === task.headSha && c.required && !(skipped && c.source === 'ci'));
    return {
      repo, policy, operation, task, branchProtected, serverMode: ctx.opts.mode, branch: task.branch, base: ownWork(task) ? repo.defaultBranch : task.baseRef, takenOver: takenOver(task.id),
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
      const body = reviewComment(head, summary ?? '', findings, { author, note: await firstContactNote(task, repo, author), conflictsWith, pushed: fixCommits(taskId), failedChecks: failingCi(task, head).map((check) => check.name) });
      if (!samePullRequest(task, await github.getWorkItem(repo, task.number))) return;
      const now = store.mustTask(taskId);
      if (ctx.paused() || now.version !== task.version ||
          !checkPublication(publicationRequest(now, repoOf(now), ctx.policy(repo.id), 'comment', false)).allowed) return;
      // acting as a person, the account also speaks for its owner and their other tools: a commit it already commented on gets no second comment
      const { url, already = false } = await github.upsertComment(repo, task.number, { marker: REVIEW_MARKER, oldMarkers: OLD_REVIEW_MARKERS, body, unlessAnswered: head });
      store.write(() => {
        store.publications.done(taskId, 'comment', head, null);
        store.event({ type: 'publication.comment', repoId: repo.id, taskId, message: already ? `Review feedback not posted on ${taskRef(task)}: this account already commented on ${short(head)}` : `Review feedback posted on ${taskRef(task)}`, data: { sha: head, url, already } });
      });
    } catch (error) {
      store.event({ type: 'publication.failed', level: 'warn', repoId: repo.id, taskId, message: `Could not post review feedback: ${errorText(error)}`, data: { operation: 'comment' } });
    }
  }

  /**
   * Posts the question a run left for the reporter of the task's issue, as one comment from this account. Driven by the
   * recorded intent, so it can be repeated: a comment nobody answered yet is updated in place, never doubled. A question
   * that may not be put after all leaves the task blocked, with the question in its chat.
   */
  async function askReporter(taskId: string): Promise<void> {
    const task = store.task(taskId);
    const intent = store.publications.pending('ask_reporter').find((pending) => pending.taskId === taskId);
    // while automation is paused nothing is published: the intent stays recorded and is posted on resume
    if (!task || !intent || ctx.paused()) return;
    const drop = () => store.publications.drop(taskId, 'ask_reporter', intent.headSha);
    const question = store.note.get('question', taskId);
    // retried, closed or cancelled since: nobody waits for the answer any more
    if (task.state !== 'waiting_reporter' || question === null) return void drop();
    const repo = repoOf(task);
    const refuse = (why: string, reasons: string[] = []) =>
      store.write(() => {
        drop();
        store.event({ type: 'publication.denied', level: 'warn', repoId: repo.id, taskId, message: `The reporter of ${taskRef(task)} was not asked: ${why}`, data: { operation: 'ask_reporter', reasons } });
        store.transition(taskId, 'blocked', { reason: `The reporter was not asked: ${why} The question is in the chat.` });
      });
    // gate on the state as it is now, immediately before the call
    const gate = checkPublication(publicationRequest(task, repo, ctx.policy(repo.id), 'ask_reporter', false));
    if (!gate.allowed) return void refuse(gate.reasons.join(' '), gate.reasons);
    try {
      const { url } = await github.upsertComment(repo, task.number, { marker: QUESTION_MARKER, body: questionComment(question, thankable(task.author, await github.botLogin())) });
      store.write(() => {
        store.publications.done(taskId, 'ask_reporter', intent.headSha, null);
        store.event({ type: 'publication.question', repoId: repo.id, taskId, message: `Asked @${task.author} on ${taskRef(task)} for what is missing`, data: { url } });
      });
    } catch (error) {
      // a refusal will not go away by itself; anything else is tried again at the next pass
      if (refusedByGitHub(error)) refuse(`GitHub refused (${errorText(error)}).`);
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
    if (fixBase(taskId) !== null) return pushFix(taskId);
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
          store.event({ type: 'publication.denied', level: 'warn', repoId: repo.id, taskId, message: `Publishing ${taskRef(task)} was denied by the gate`, data: { reasons, sha: head } });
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
        const vars = { issue: issueOf(task), validation: validationSummary(local), review: review === null ? 'No review was required by the rules.' : publishable(review, 4000) };
        const created = await github.createDraftPr(repo, {
          head: branch, base: repo.defaultBranch, title: renderTemplate(templateFor(task, publishing.prTitle), { ...vars, summary: firstLine(task.title) }),
          body: renderTemplate(templateFor(task, publishing.prBodyTemplate), { ...vars, summary: publishable(store.note.get('description', taskId) ?? task.plan ?? task.title, 6000) }) + (await creditOf(task, repo)),
        });
        pr = { ...created, headSha: head };
      }
      const opened = pr;
      store.write(() => {
        store.publications.done(taskId, 'create_draft_pr', head, opened);
        if (!stillValid()) return;
        store.event({ type: existing ? 'publication.updated' : 'publication.created', repoId: repo.id, taskId, message: `${existing ? 'Updated' : 'Opened'} draft PR #${opened.number} for ${taskRef(task)} at ${short(head)}`, data: { prNumber: opened.number, url: opened.url, sha: head, branch } });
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

  /** What the pull request of a task that continues someone's says about them, last in its description; empty for any other task. */
  async function creditOf(task: Task, repo: Repo): Promise<string> {
    const theirs = continues(task.id);
    if (theirs === null || task.closesIssue === null) return '';
    const ws = await openWorkspace(task, repo, ctx.policy(repo.id));
    return continuationCredit(task.closesIssue, thankable(task.author, await github.botLogin()), await workspace.authors(ws.path, ws.baseSha, theirs));
  }

  /**
   * Pushes our reviewed commits onto someone else's pull request, on top of the commit GitHub has, then posts the review
   * and lets CI decide. The gate decides first, on the state as it is immediately before the push. When the gate, the
   * worker or GitHub refuses, or the author pushed in the meantime, the fix is dropped and the pull request is theirs again.
   */
  async function pushFix(taskId: string): Promise<void> {
    if (rt.busy.has(taskId)) return;
    rt.busy.add(taskId);
    let pushed = false;
    try {
      const task = store.mustTask(taskId);
      const head = task.headSha;
      const onto = fixBase(taskId);
      if (!reviewDone(task) || head === null || onto === null || ctx.paused()) return;
      const repo = repoOf(task);
      const policy = ctx.policy(repo.id);
      const item = await github.getWorkItem(repo, task.number);
      const pr = item?.pr;
      const transfer = transferOf(taskId);
      if (transfer && (!matchesTransfer(transfer, item) || transfer.headSha !== onto)) return giveUpFix(taskId, 'The selected PR changed or closed while the fixes were being prepared');
      if (!pr || !samePullRequest(task, item, pr.headSha === head ? head : onto)) return giveUpFix(taskId, 'Its branch changed on GitHub while the fix was made');
      // already there: a push that went through just before the service stopped is only recorded
      if (pr.headSha !== head) {
        const target = theirBranch(pr);
        const headRepo = headRepoOf(repo, pr);
        // a branch this sign-in cannot write to is not asked about: the gate refuses it anyway
        const branchProtected = target.writable ? await github.isBranchProtected(headRepo, pr.headRef) : true;
        const ws = await openWorkspace(task, repo, policy);
        if (ws.headSha !== head) throw new Error('The workspace is not at the reviewed commit');
        const access = pr.isFork ? await github.gitAccess(headRepo) : ws.access;
        const changedFiles = await fixPaths(ws, policy, store.artifact(taskId).changedFiles.map((f) => f.path), onto);
        const latest = await github.getWorkItem(repo, task.number);
        // gate on the state as it is now, immediately before the call
        const now = store.mustTask(taskId);
        if (now.state !== 'reviewing' || now.version !== task.version || ctx.paused()) return;
        if (!samePullRequest(task, latest, onto)) return giveUpFix(taskId, 'Its branch changed on GitHub while the fix was made');
        const { reasons } = checkPublication({ ...publicationRequest(now, repoOf(now), ctx.policy(repo.id), 'push_branch', branchProtected), changedFiles, branch: pr.headRef, theirBranch: target, upToDate: onlyUpToDate(taskId) });
        if (reasons.length) {
          store.event({ type: 'publication.denied', level: 'warn', repoId: repo.id, taskId, message: `Pushing the fix for ${taskRef(task)} was denied by the gate`, data: { reasons, sha: head } });
          return giveUpFix(taskId, reasons.join(' '));
        }
        store.publications.begin(taskId, 'push_branch', head);
        try {
          await workspace.push(ws.path, { branch: pr.headRef, remoteUrl: access.url, authHeader: access.authHeader, onto });
        } catch (error) {
          if ((error as Error).name !== 'PushRefusedError') throw error;
          store.publications.drop(taskId, 'push_branch', head);
          return giveUpFix(taskId, `The push was refused (${errorText(error)})`);
        }
      }
      store.write(() => {
        store.publications.done(taskId, 'push_branch', head, null);
        // from here on the task's commit is the one on GitHub
        store.note.set('fix_base', taskId, null);
        store.note.set('fix_transfer', taskId, null);
        if (ctx.policy(repo.id).publishing.postReviewComments) store.publications.begin(taskId, 'comment', head);
        store.event({ type: 'publication.pushed', repoId: repo.id, taskId, message: `Pushed ${short(head)} to pull request ${taskRef(task)}, on top of ${short(onto)}`, data: { sha: head, onto, branch: pr.headRef } });
      });
      pushed = true;
    } catch (error) {
      rt.stepFailed(taskId, 'Pushing the fix', error);
    } finally {
      rt.busy.delete(taskId);
    }
    if (!pushed) return;
    await postReviewComment(taskId);
    await conclude(taskId);
  }

  /** Every path a unified diff touches, the old and the new name of each file. */
  const pathsIn = (diff: string): string[] => [...new Set([...diff.matchAll(/^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/gm)].flatMap((match) => [match[1]!, match[2]!]))];
  /** GitHub answered no and will again (permissions, branch rules, a conflict, something gone): asking every pass only repeats it. */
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
   * Takes the bot's own pull request out of draft as soon as it is open and waits: the commit passed validation and
   * review before it was pushed, and checks that skip drafts (review bots, many CI workflows) would otherwise never
   * report, which leaves the task waiting for CI for good. The gate decides as it does for opening it. A refusal by
   * GitHub that will not go away is reported once and left to a human; anything else is tried again on the next pass.
   */
  async function markReady(taskId: string): Promise<void> {
    const task = store.mustTask(taskId);
    const { prNumber } = task;
    const repo = repoOf(task);
    if ((task.state !== 'waiting_ci' && task.state !== 'ready_for_merge') || !ownWork(task) || prNumber === null || ctx.paused() || rt.busy.has(taskId)) return;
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
      settled({ type: 'publication.ready', message: `Marked pull request #${prNumber} for ${taskRef(task)} as ready for review` });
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
   * A refusal by the gate or by GitHub (branch rules) is reported once per commit and the pull request is left for a
   * human; a refusal for a conflict with the base branch goes to `resolveConflict` first. Anything else is tried again.
   */
  async function autoMerge(taskId: string): Promise<void> {
    const task = store.mustTask(taskId);
    const head = task.headSha;
    const own = ownWork(task);
    const prNumber = own ? task.prNumber : task.number;
    const repo = repoOf(task);
    const policy = ctx.policy(repo.id);
    const ready = () => {
      const current = store.repo(repo.id);
      return current?.enabled && current.mode === repo.mode && !ctx.paused() && task.state === 'ready_for_merge' &&
        store.task(taskId)?.version === task.version && ctx.policy(repo.id) === policy;
    };
    if (!ready() || prNumber === null || head === null || !(own ? policy.publishing.autoMerge : policy.publishing.autoMergeReviewedPrs)) return;
    if (rt.busy.has(taskId) || store.note.get('merge_refused', taskId) === head) return;
    const leaveToHuman = (why: string, data: Record<string, unknown>) =>
      store.write(() => {
        store.note.set('merge_refused', taskId, head);
        store.event({ type: 'publication.denied', level: 'warn', repoId: repo.id, taskId, message: `Pull request #${prNumber} was not merged: ${why}`, data: { ...data, sha: head, prNumber } });
        store.updateTask(taskId, { stateReason: `Not merged by CraftOps: ${why} Merge it yourself.` });
      });
    let attempted = false;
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

      // A thread can arrive while the reviewer or CI is working. A fresh check
      // is required even if an earlier preflight found no blockers.
      let blocked: boolean;
      try {
        blocked = await blockingThreads(github, repo, task, policy.review.codeRabbit);
      } catch (error) {
        if (retryHint(error) !== null) throw error;
        const stateReason = 'Automatic merge paused. Could not verify review threads. Retrying on the next sync.';
        if (ready() && task.stateReason !== stateReason) {
          store.updateTask(taskId, { stateReason });
          failedForNow(`threads:${taskId}:${head}`, { repoId: repo.id, taskId, message: `${stateReason} ${errorText(error)}`, data: { prNumber, sha: head } });
        }
        return;
      }
      if (blocked) {
        if (ready()) store.write(() => {
          store.note.set('preflight', taskId, 'threads');
          store.transition(taskId, 'changes_requested', { reason: instructions.threads, patch: { validatedSha: null, reviewedSha: null, reviewVerdict: null }, data: { preflight: 'threads', sha: head } });
        });
        return;
      }
      if (!ready()) return;
      attempted = true;
      const mergeSha = await github.mergePullRequest(repo, prNumber, head, own ? store.note.get('commit_title', taskId) : null, baseRefOf(task, repo));
      store.write(() => {
        if (own) rememberResolutions(task, head);
        store.event({ type: 'publication.merged', repoId: repo.id, taskId, message: `Merged pull request #${prNumber}${own ? ` for ${taskRef(task)}` : ''} in ${short(mergeSha)} with reviewed head ${short(head)}`, data: { prNumber, sha: head, mergeSha } });
        // a crash before this line is repaired by reconciliation, which sees the pull request as merged
        if (store.task(taskId)?.state === 'ready_for_merge') store.transition(taskId, 'completed', { reason: `Pull request #${prNumber} was merged by CraftOps`, data: { sha: head } });
        if (policy.publishing.deleteMergedBranches) store.publications.begin(taskId, 'delete_branch', head);
      });
      await deleteMergedBranch(taskId);
    } catch (error) {
      if (retryHint(error) !== null) throw error;
      if (!ready()) return;
      if (!attempted || !refusedByGitHub(error)) {
        failedForNow(`merge:${taskId}:${head}`, { repoId: repo.id, taskId, message: `Merging pull request #${prNumber} failed, it is tried again: ${errorText(error)}`, data: { prNumber, sha: head } });
        return;
      }
      // GitHub may be recomputing mergeability while other PRs land. Only
      // retry an inconclusive refusal, with fresh checks on each separate sync.
      const status = (error as { status?: number }).status;
      if ((status === 405 || status === 409) && !errorText(error).includes('disables merge commits')) {
        const resolved = await resolveConflict(taskId, head).catch((probeError) => {
          if (retryHint(probeError) !== null) throw probeError;
          return null;
        });
        if (resolved || !ready()) return;
        if (resolved === null) {
          const [sha, attempts] = (store.note.get('merge_probe', taskId) ?? '').split(':');
          const count = sha === head ? Number(attempts) : 0;
          if (count < 2) {
            store.note.set('merge_probe', taskId, `${head}:${count + 1}`);
            store.updateTask(taskId, { stateReason: `GitHub has not confirmed mergeability. Checking again on the next sync (${count + 1}/2).` });
            return;
          }
        }
      }
      leaveToHuman(`GitHub refused (${errorText(error)}).`, { github: 'refused' });
    } finally {
      rt.busy.delete(taskId);
    }
  }

  /**
   * Deletes the branch of a merged pull request when the rules ask for it (`publishing.deleteMergedBranches`): the
   * bot's own branch after any merge, someone else's only when CraftOps merged the pull request itself. Driven by the
   * recorded intent, so it can be repeated. GitHub is asked first whether the pull request really is merged, the gate
   * decides, and the branch goes only while it is still at the merged commit and no open pull request needs it.
   */
  async function deleteMergedBranch(taskId: string): Promise<void> {
    const task = store.task(taskId);
    const head = task?.headSha ?? null;
    if (!task || head === null || ctx.paused() || store.publications.get(taskId, 'delete_branch', head)?.status !== 'pending') return;
    const repo = repoOf(task);
    const prNumber = ownWork(task) ? task.prNumber : task.number;
    const settle = (event: Pick<EventInput, 'type' | 'message'> & Partial<EventInput>) =>
      store.write(() => {
        store.publications.done(taskId, 'delete_branch', head, null);
        store.event({ repoId: repo.id, taskId, ...event, data: { ...event.data, prNumber } });
      });
    try {
      const item = prNumber === null ? null : await github.getWorkItem(repo, prNumber);
      const pr = item?.pr;
      if (!item?.merged || !pr) return void store.publications.drop(taskId, 'delete_branch', head);
      // a fork's branch is not asked about: the gate refuses it for being in a fork
      const branchProtected = !pr.isFork && (await github.isBranchProtected(repo, pr.headRef));
      const { reasons } = checkPublication({ ...publicationRequest(task, repo, ctx.policy(repo.id), 'delete_branch', branchProtected), branch: pr.headRef, theirBranch: theirBranch(pr) });
      if (reasons.length) return settle({ type: 'publication.denied', level: 'warn', message: `Branch ${pr.headRef} of pull request #${prNumber} was not deleted: ${reasons.join(' ')}`, data: { operation: 'delete_branch', reasons } });
      const deleted = await github.deleteBranch(repo, pr.headRef, pr.headSha);
      settle(deleted
        ? { type: 'publication.branch_deleted', message: `Deleted branch ${pr.headRef} of merged pull request #${prNumber}`, data: { branch: pr.headRef, sha: pr.headSha } }
        : { type: 'publication.branch_kept', message: `Branch ${pr.headRef} of pull request #${prNumber} was left: it is gone already, got new commits, or an open pull request needs it`, data: { branch: pr.headRef } });
    } catch (error) {
      // a refusal will not go away by itself; anything else is tried again at the next pass
      if (refusedByGitHub(error)) settle({ type: 'publication.denied', level: 'warn', message: `The branch of pull request #${prNumber} was not deleted: GitHub refused (${errorText(error)}).`, data: { operation: 'delete_branch' } });
    }
  }

  /**
   * How often GitHub is asked whether a waiting pull request still merges cleanly: that only changes when its base branch
   * moves on. A commit is first asked about this long after it was seen, so GitHub has worked out an answer for it.
   */
  const CONFLICT_CHECK_MS = 5 * 60_000;
  const conflictChecked = new Map<string, { head: string; at: number }>();
  const waitingAt = (t: Task | null | undefined, head: string) => (t?.state === 'waiting_ci' || t?.state === 'ready_for_merge') && t.headSha === head;

  /**
   * A pull request that waits (for CI, or to be merged) starts to conflict when its base branch moves on, which happens
   * all the time where tasks work on the same files side by side. Our own is brought up to date here: the implementer
   * gets the base merged into the branch and resolves what git could not, and the new commit is validated, reviewed and
   * pushed like any revision, without costing one. Nothing is rebased, so nothing is force-pushed. Someone else's pull
   * request is reviewed again: that review fixes it when the rules allow, and asks its author when they do not. Each
   * commit is acted on once. False: GitHub reports no conflict, or this commit was acted on before. Null: GitHub has
   * not worked it out yet.
   */
  async function resolveConflict(taskId: string, head: string): Promise<boolean | null> {
    const task = store.mustTask(taskId);
    const own = ownWork(task);
    const prNumber = own ? task.prNumber : task.number;
    if (prNumber === null || store.note.get('conflict', taskId) === head) return false;
    const pr = (await github.getWorkItem(repoOf(task), prNumber))?.pr;
    if (!pr || pr.headSha !== head || pr.baseRef !== baseRefOf(task, repoOf(task))) return false;
    if (pr.mergeable !== false) return pr.mergeable === null ? null : false;
    return store.write(() => {
      const now = store.task(taskId);
      if (!now || !waitingAt(now, head)) return false;
      store.note.set('conflict', taskId, head);
      const problem = `Pull request #${prNumber} conflicts with ${pr.baseRef}`;
      const input: TransitionInput = { actor: GITHUB, data: { sha: head, conflictsWith: pr.baseRef } };
      if (own) {
        const rounds = upToDateRounds(taskId);
        if (rounds >= MAX_UP_TO_DATE) store.transition(taskId, 'blocked', { ...input, reason: `Not merged by CraftOps: pull request #${prNumber} conflicts with ${pr.baseRef} again, after it was brought up to date ${rounds} times. Merge it yourself.` });
        else {
          countUpToDate(taskId);
          rt.revise(now, rt.foreignHead(now) ? problem : `${problem} — merging ${pr.baseRef} into it`, null, input);
        }
        return true;
      }
      // the comment on this commit is written again, now with the conflict in it
      store.publications.drop(taskId, 'comment', head);
      store.transition(taskId, 'queued', { ...input, reason: `${problem} — reviewing it again`, patch: { reviewedSha: null, reviewVerdict: null } });
      return true;
    });
  }

  /** Asks GitHub about a waiting pull request every `CONFLICT_CHECK_MS`, and acts on a conflict (see `resolveConflict`). */
  async function checkConflict(taskId: string): Promise<void> {
    const head = store.mustTask(taskId).headSha;
    if (head === null || !waitingAt(store.task(taskId), head) || ctx.paused() || rt.busy.has(taskId)) return;
    const checked = conflictChecked.get(taskId);
    if (checked?.head !== head || ctx.now() - checked.at < CONFLICT_CHECK_MS) return void (checked?.head === head || conflictChecked.set(taskId, { head, at: ctx.now() }));
    checked.at = ctx.now();
    // no answer yet: asked again at the next pass
    if ((await resolveConflict(taskId, head)) === null) checked.at = 0;
  }

  /**
   * CI failed on a pull request whose commit the review approved: nobody is left to say so, and the task would wait for
   * a commit that may never come. It is fixed here when the rules allow it (`mayFix`): the implementer gets the failed
   * checks with the end of their logs, and its commit is validated, reviewed and pushed like any other fix. Otherwise the
   * comment on the pull request is written again and names the checks. Nothing happens while a check is still running:
   * it may fail too, and the fixer and the comment get all of them at once. Each set of failed checks of a commit is
   * acted on once; when they stop failing (someone ran them again) the comment is written once more, without them.
   */
  async function resolveFailedCi(taskId: string): Promise<void> {
    const task = store.mustTask(taskId);
    const head = task.headSha;
    if (task.kind !== 'pr_review' || head === null || !waitingAt(task, head) || task.reviewedSha !== head || ctx.paused() || rt.busy.has(taskId)) return;
    const names = failingCi(task, head).map((check) => check.name);
    const failed = task.state === 'waiting_ci' && names.length > 0;
    if (failed && decidingCi(taskId, head).some((check) => check.status === 'pending')) return;
    const acted = failed ? `${head} ${names.join(', ')}` : null;
    const noted = store.note.get('ci_failed', taskId);
    if ((noted?.startsWith(head) ? noted : null) === acted) return;
    const repo = repoOf(task);
    const policy = ctx.policy(repo.id);
    const pr = failed ? (await github.getWorkItem(repo, task.number))?.pr : null;
    // a new commit is on its way in: that one is reviewed, and its own checks decide
    if (failed && pr?.headSha !== head) return;
    const fix = !!pr && (await mayFix(task, repo, policy, pr, false));
    store.write(() => {
      const now = store.task(taskId);
      if (!now || !waitingAt(now, head) || now.reviewedSha !== head) return;
      store.note.set('ci_failed', taskId, acted);
      if (fix) {
        store.note.set('fix_up_to_date', taskId, null);
        return rt.revise(now, `CI failed on ${short(head)}: ${names.join(', ')} — fixing it`, 'The fixes for this pull request are used up', { actor: GITHUB, data: { sha: head } });
      }
      if (!policy.publishing.postReviewComments) return;
      store.publications.drop(taskId, 'comment', head);
      store.publications.begin(taskId, 'comment', head);
    });
    if (!fix) await postReviewComment(taskId);
  }

  const stages: Record<AgentRole, (stage: StageContext) => Promise<void>> = { triage, implement, validate, review, plan };
  return { stages, conclude, reviewDone, settleCi, skipCi, takeOverRefusal, prepareTransfer, postReviewComment, markReady, autoMerge, checkConflict, mayFix, resolveFailedCi, deleteMergedBranch, askReporter };
}
