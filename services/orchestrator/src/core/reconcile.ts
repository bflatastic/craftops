import { randomUUID } from 'node:crypto';
import { ZERO_USAGE, canTransition, isActive, isTerminal, mergedEarlyReason, ownWork, repoSlug, taskRef } from '@craftops/contracts';
import type { Actor, Repo, Task, WorkItem } from '@craftops/contracts';
import { branchNameFor, checkEligibility, isBotBranch, priorityFor } from '@craftops/policy';
import { errorText, retryHint } from './engine';
import type { Ctx, Engine } from './engine';
import { ciVerdict, cleanCi } from './pipeline';
import { blockingThreads, samePullRequest } from './preflight';
import { thankable } from './prompts';

const GITHUB = { kind: 'github', id: 'github' } as const;
const DEFAULT_RECONCILE_MS = 60_000;
/** listings overlap by this much, so clock skew between us and GitHub never hides a close or a merge */
const SYNC_OVERLAP_MS = 120_000;
/** Bound simultaneous reads during catch-up, when every outstanding question is checked. */
const COMMENT_BATCH = 4;
/** Each getChecks already fans out into several GitHub requests for checks, statuses and branch rules. */
const CI_BATCH = 2;
/** accounts whose pull request can stand in for CraftOps' own work on an issue: the ones with write access */
const WRITE_ACCESS: ReadonlySet<string> = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const NEW_COMMITS = 'New commits pushed — re-reviewing';
/** A task parked with this reason is released by reconciliation alone, once GitHub says it is eligible again. */
export const INELIGIBLE = 'No longer eligible: ';
const short = (sha: string) => sha.slice(0, 7);
// GitHub logins are case-insensitive and apps carry a "[bot]" suffix
const login = (name: string) => name.replace(/\[bot\]$/i, '').toLowerCase();
const sameLabels = (a: string[], b: string[]) => a.length === b.length && a.every((label) => b.includes(label));

/** Deterministic reconciliation with GitHub: no model is involved in anything here. */
// Community PRs bypass model triage. Use GitHub's diff stats, never claims in PR text.
const reviewSize = (pr: WorkItem['pr']) => (pr?.changedFiles ?? 0) >= 20 || (pr?.changedLines ?? 0) >= 800 ? 'large' : null;

export function createReconciler(ctx: Ctx, engine: Pick<Engine, 'cancelRuns' | 'settleCi' | 'markReady' | 'autoMerge' | 'checkConflict' | 'mayFix' | 'resolveFailedCi' | 'deleteMergedBranch' | 'askReporter'>) {
  const { store } = ctx;
  const { github } = ctx.ports;
  let lastRun = -Infinity;
  const dirty = new Set<string>();
  const retryAt = new Map<string, number>();
  /** last reason an item was refused, so the same refusal is reported once */
  const refused = new Map<string, string>();
  let bot: string | undefined;
  /** the scheduler breaks ties on createdAt: items found in one pass get increasing stamps, so they are worked oldest first, not in random id order */
  let lastAdmitted = 0;

  const abort = (task: Task, detail: string) => engine.cancelRuns(detail, (run) => run.taskId === task.id);
  /**
   * A pull request CraftOps opened itself. With a dedicated app login the author says so. When CraftOps acts as a person
   * (`github.personal`), that person's hand-made pull requests carry the same login, so only its own branch tells.
   */
  const isOwn = (repo: Repo, item: WorkItem) =>
    github.personal ? item.pr !== null && !item.pr.isFork && isBotBranch(item.pr.headRef, ctx.policy(repo.id)) : login(item.author) === login(bot ?? '');
  /** Written by the person CraftOps acts as: their pull requests are reviewed like anyone's, and are not called someone else's. */
  const byOperator = (author: string | null) => github.personal === true && author !== null && login(author) === login(bot ?? '');
  /** CraftOps's login is its own, or the person's it acts as: `checkEligibility` takes the two apart */
  const eligibility = (repo: Repo, item: WorkItem) => checkEligibility(item, repo, ctx.policy(repo.id), github.personal ? undefined : bot, github.personal ? bot : undefined);

  function refuse(repo: Repo, item: WorkItem, reason: string): void {
    const key = `${repo.id}:${item.kind}:${item.number}`;
    if (refused.get(key) === reason) return;
    refused.set(key, reason);
    store.event({ type: 'admission.skipped', repoId: repo.id, actor: GITHUB, message: `#${item.number} was not picked up: ${reason}`, data: { kind: item.kind, number: item.number, reason } });
  }

  /**
   * `previous` is the finished task of a reopened item: it stays as history and the new task's id is derived from it.
   * `asked`: the person who named the item. The new task, or why the rules refuse the item.
   */
  function admit(repo: Repo, item: WorkItem, previous?: Task, asked?: Actor): Task | string {
    const policy = ctx.policy(repo.id);
    const verdict = eligibility(repo, item);
    if (!verdict.eligible) {
      refuse(repo, item, verdict.reason);
      return verdict.reason;
    }
    refused.delete(`${repo.id}:${item.kind}:${item.number}`);
    const kind = item.pr ? 'pr_review' : 'issue';
    const round = previous ? `-r${store.tasksOfItem(repo.id, kind, item.number) + 1}` : '';
    const task = store.insertTask({
      id: previous ? `${previous.id.replace(/-r\d+$/, '')}${round}` : randomUUID(),
      repoId: repo.id, kind, number: item.number, title: item.title, brief: null, closesIssue: null, url: item.url, author: item.author,
      contributorOwned: item.pr !== null && !isOwn(repo, item) && !byOperator(item.author), labels: item.labels, state: 'discovered', stateReason: null, pausedFrom: null, startedAt: null,
      priority: priorityFor(item.labels, policy), complexity: reviewSize(item.pr), scope: [], dependsOn: [], plan: null, baseRef: item.pr?.baseRef ?? null, baseSha: item.pr?.baseSha ?? null,
      // new work on a reopened issue gets its own branch (and pull request): the earlier one may be merged, or still checked out
      branch: item.pr?.headRef ?? (previous ? `${branchNameFor(item, policy)}${round}` : null), headSha: item.pr?.headSha ?? null, validatedSha: null, reviewedSha: null, reviewVerdict: null, prNumber: null, prUrl: null,
      revision: 0, attempts: 0, usage: ZERO_USAGE, policyVersion: ctx.policyVersion(), createdAt: new Date((lastAdmitted = Math.max(ctx.now(), lastAdmitted + 1))).toISOString(), openedAt: item.createdAt, finishedAt: null,
    });
    const what = `${item.pr ? 'pull request' : 'issue'} #${item.number}`;
    const message = asked ? `Picked up ${what}${previous ? ' again' : ''}, as ${asked.id} asked: ${verdict.reason}` : previous ? `Picked up ${what} again: it is open again. ${verdict.reason}` : `Picked up ${what}: ${verdict.reason}`;
    store.event({ type: 'task.admitted', repoId: repo.id, taskId: task.id, actor: asked ?? GITHUB, message, data: { number: item.number, kind, ...(previous && { previousTaskId: previous.id }) } });
    return task;
  }

  const leave = (task: Task, to: 'closed' | 'superseded' | 'blocked' | 'completed', reason: string) => {
    if (!canTransition(task.state, to)) return;
    abort(task, reason);
    store.transition(task.id, to, { reason, actor: GITHUB });
  };
  /** `completed` exists only here: the tracked pull request was observed as merged while it was ready for merge. */
  const merged = (task: Task, prNumber: number) => {
    const to = task.state === 'ready_for_merge' ? 'completed' : 'closed';
    if (!canTransition(task.state, to)) return;
    // CraftOps's own branch has served its purpose, whoever merged it (`deleteMergedBranch`); someone else's is theirs
    if (ownWork(task) && task.headSha !== null && ctx.policy(task.repoId).publishing.deleteMergedBranches) store.publications.begin(task.id, 'delete_branch', task.headSha);
    leave(task, to, to === 'completed' ? `Pull request #${prNumber} was merged` : mergedEarlyReason(prNumber));
  };
  /** The tracked item itself was closed. Remembered, because only then is seeing it open again a reopen. */
  const itemClosed = (task: Task, reason: string) => {
    store.note.set('item_closed', task.id, '1');
    leave(task, 'closed', reason);
  };
  /** Back to the queue after its commit changed. A paused or parked task keeps its state: a human resumes or retries it, or the reporter answers. */
  const KEEPS_STATE: readonly Task['state'][] = ['paused', 'blocked', 'waiting_reporter', 'set_aside'];
  function requeue(taskId: string, reason: string, data: Record<string, unknown>): void {
    const task = store.mustTask(taskId);
    if (!KEEPS_STATE.includes(task.state) && canTransition(task.state, 'queued')) store.transition(taskId, 'queued', { reason, actor: GITHUB, data });
  }

  /**
   * Title and labels follow GitHub, and eligibility is decided again on every pass, before anything is re-queued:
   * a blocked label, a removed trusted label, a pull request turned draft or a workflow switched off stops the work.
   */
  function stillEligible(repo: Repo, task: Task, item: WorkItem): boolean {
    if (task.title !== item.title || !sameLabels(task.labels, item.labels) || task.openedAt !== item.createdAt) store.updateTask(task.id, { title: item.title, labels: item.labels, openedAt: item.createdAt });
    const verdict = eligibility(repo, item);
    if (!verdict.eligible) leave(task, 'blocked', `${INELIGIBLE}${verdict.reason}`);
    else if (task.state === 'blocked' && task.stateReason?.startsWith(INELIGIBLE)) store.transition(task.id, 'queued', { actor: GITHUB, reason: `Eligible again: ${verdict.reason}` });
    return verdict.eligible;
  }

  /**
   * The task to sync for an item: its open task, after admitting an item that is new or was reopened. A finished task
   * is only picked up again when its item was seen closed in between (a reopen), or when the pull request it was set
   * aside for went away unmerged. A task an operator cancelled, or triage marked as a duplicate, stays finished.
   */
  function tracked(repo: Repo, task: Task | undefined, item: WorkItem, covering: WorkItem | undefined, prs: Map<number, WorkItem | null>): Task | null {
    if (task && !isTerminal(task.state)) return task;
    if (item.state !== 'open') {
      if (task) store.note.set('item_closed', task.id, '1');
      return null;
    }
    const setAsideFor = task ? store.note.get('covered_by', task.id) : null;
    if (setAsideFor !== null && prs.get(Number(setAsideFor))?.merged) store.note.set('covered_by', task!.id, null);
    const again = task && (task.state === 'closed' || task.state === 'completed' ? store.note.get('item_closed', task.id) !== null : task.state === 'superseded' && !covering && store.note.get('covered_by', task.id) !== null);
    if (task && !again) return null;
    if (covering) refuse(repo, item, `Pull request #${covering.number} already addresses this issue`);
    else admit(repo, item, task);
    return null;
  }

  function syncPullRequest(repo: Repo, found: Task | undefined, item: WorkItem, prs: Map<number, WorkItem | null>): void {
    const task = tracked(repo, found, item, undefined, prs);
    const pr = item.pr!;
    if (!task) return;
    if (item.merged) return merged(task, item.number);
    if (item.state === 'closed') return itemClosed(task, 'Pull request was closed on GitHub');
    // while a fix of ours is not pushed yet, the task is ahead of GitHub, which still has the commit the fix sits on
    const moved = pr.headSha !== task.headSha && pr.headSha !== store.note.get('fix_base', task.id);
    const retargeted = task.baseRef !== pr.baseRef || task.branch !== pr.headRef;
    const reason = retargeted ? 'Pull request branches changed. Revalidating against the new target.' : NEW_COMMITS;
    if (moved || retargeted) {
      // record the new commit first: whatever was validated or reviewed belongs to the old one (reviewedSha no longer matches headSha)
      abort(task, reason);
      store.backoffs.clear('task', task.id);
      // the author's new commit starts over: a fix in the making is dropped, and the fixes are counted from zero
      for (const note of ['fix_base', 'fix_commits', 'fix_gave_up', 'fix_up_to_date', 'fix_transfer'] as const) store.note.set(note, task.id, null);
      // A retarget can leave the SHA unchanged. An approval, skipped CI, or
      // permission to fix a different branch cannot carry over to this one.
      if (retargeted) {
        for (const key of ['ci_skipped', 'ci_failed', 'conflict', 'merge_refused', 'merge_probe', 'taken_over', 'reviewed_paths', 'up_to_date_rounds'] as const) store.note.set(key, task.id, null);
        store.publications.drop(task.id, 'comment', pr.headSha);
        store.setChecks(task.id, pr.headSha, 'ci', []);
        store.setChecks(task.id, pr.headSha, 'local', []);
      }
      store.updateTask(task.id, { headSha: pr.headSha, baseSha: pr.baseSha, baseRef: pr.baseRef, branch: pr.headRef, complexity: reviewSize(pr), attempts: 0, revision: 0,
        ...(retargeted && { validatedSha: null, reviewedSha: null, reviewVerdict: null, ...(task.state === 'paused' && { pausedFrom: 'queued' as const }) }) });
    }
    if (stillEligible(repo, task, item) && (moved || retargeted)) requeue(task.id, reason, { previousSha: task.headSha, sha: pr.headSha, previousBase: task.baseRef, base: pr.baseRef });
  }

  /** Revisit only the failed signal. No checkout, model or active worker is
   * retained while we wait. Every released PR starts again at validation. */
  async function recheckPreflights(repo: Repo, prs: Map<number, WorkItem | null>) {
    const waiting = store.note.tasks('preflight').flatMap((id) => {
      const task = store.task(id);
      return task?.repoId === repo.id && task.state === 'changes_requested' && task.headSha ? [task] : [];
    });
    for (let i = 0; i < waiting.length; i += COMMENT_BATCH) {
      const batch = waiting.slice(i, i + COMMENT_BATCH);
      const results = await Promise.allSettled(batch.map(async (task) => {
        const reason = store.note.get('preflight', task.id);
        const policy = ctx.policy(repo.id);
        const { review, validation } = policy;
        if (reason === 'threads') return !(await blockingThreads(github, repo, task, review.codeRabbit));
        if (!review.screenContributors) return true;
        if (reason === 'ci') {
          if (!validation.requireCi) return true;
          const checks = cleanCi(await github.getChecks(repo, task.headSha!, task.baseRef ?? undefined));
          if (checks.length && ciVerdict(checks, short(task.headSha!)).status !== 'failed') return true;
          if (!policy.publishing.fixReviewedPrs || validation.runContributorCode !== 'host' || repo.mode !== 'draft_pr') return false;
        }
        const item = prs.get(task.number) ?? await github.getWorkItem(repo, task.number);
        if (!item?.pr || !samePullRequest(task, item)) return false;
        if (reason === 'conflict' && item.pr.mergeable === true) return true;
        return engine.mayFix(task, repo, policy, item.pr, reason === 'conflict');
      }));
      for (const [index, result] of results.entries()) {
        const task = batch[index]!;
        if (result.status === 'rejected') {
          if (retryHint(result.reason) !== null) throw result.reason;
          const reason = `Waiting before review. Could not verify the blocker. Retrying on the next sync. ${errorText(result.reason)}`;
          if (store.task(task.id)?.version === task.version && task.stateReason !== reason) store.updateTask(task.id, { stateReason: reason });
        } else if (result.value && store.task(task.id)?.version === task.version && store.repo(repo.id)?.enabled) {
          store.transition(task.id, 'queued', { actor: GITHUB, reason: 'Review or repair can proceed. Rechecking the pull request.' });
        }
      }
    }
  }

  /**
   * The bot's own pull request must be at a commit the bot pushed. Any other head was put there by someone with write
   * access (a push, a committed suggestion, "Update branch"): the stored validation and review do not describe it, so
   * the task leaves `waiting_ci` / `ready_for_merge` and that commit is validated and reviewed read-only. The branch is never overwritten.
   */
  function observeOwnHead(task: Task, sha: string): void {
    const inspected = store.note.get('foreign_head', task.id) === task.headSha;
    // the bot's own commits: every one it pushed has a publication record, every one it made has the implement run that made it
    const ours = () => store.publications.get(task.id, 'create_draft_pr', sha) !== null || store.runsOf(task.id).some((run) => run.role === 'implement' && run.sha === sha);
    if (sha === task.headSha || (!inspected && ours())) return;
    const reason = `Commit ${short(sha)} was pushed to the CraftOps branch by someone else — validating and reviewing it`;
    abort(task, reason);
    store.note.set('foreign_head', task.id, sha);
    store.backoffs.clear('task', task.id);
    store.updateTask(task.id, { headSha: sha, attempts: 0 });
    store.event({ type: 'task.foreign_commit', level: 'warn', repoId: task.repoId, taskId: task.id, actor: GITHUB, message: `${taskRef(task)}: ${reason}`, data: { previousSha: task.headSha, sha } });
    requeue(task.id, reason, { previousSha: task.headSha, sha });
  }

  function syncIssue(repo: Repo, found: Task | undefined, item: WorkItem, covering: WorkItem | undefined, prs: Map<number, WorkItem | null>): void {
    const task = tracked(repo, found, item, covering, prs);
    if (!task) return;
    if (item.state === 'closed') return task.prNumber !== null && prs.get(task.prNumber)?.merged ? merged(task, task.prNumber) : itemClosed(task, 'Issue was closed on GitHub');
    if (!stillEligible(repo, task, item)) return;

    const setAsideFor = store.note.get('covered_by', task.id);
    if (covering && task.prNumber === null) {
      if (setAsideFor !== null || task.state === 'blocked') return;
      // a maintainer's pull request for an issue we have not published anything for: stop duplicating their work
      store.note.set('covered_by', task.id, String(covering.number));
      const reason = `Pull request #${covering.number} already addresses this issue`;
      // work that has not started is dropped quietly; work in progress is parked with everything it has, and a human decides
      if (task.headSha === null && !isActive(task.state)) leave(task, 'superseded', reason);
      else leave(task, 'blocked', `${reason} (${covering.url}) — retry to continue anyway, or cancel this task`);
    } else if (setAsideFor !== null && !covering) {
      store.note.set('covered_by', task.id, null);
      // closed without merging, turned into a draft, or no longer linking the issue
      if (task.state === 'blocked' && !prs.get(Number(setAsideFor))?.merged) store.transition(task.id, 'queued', { actor: GITHUB, reason: `Pull request #${setAsideFor} no longer covers this issue — continuing` });
    }
  }

  /** Only independent reads overlap. Conflict resolution, CI decisions and merges stay in task order. */
  async function checkCi(repo: Repo): Promise<void> {
    const { requireCi } = ctx.policy(repo.id).validation;
    const enabled = () => store.repo(repo.id)?.enabled && ctx.policy(repo.id).validation.requireCi === requireCi;
    const unchanged = (task: Task) => store.task(task.id)?.version === task.version;
    const waiting = (task: Task) => task.state === 'waiting_ci' || task.state === 'ready_for_merge';
    const unavailable = (task: Task, error: unknown) => {
      if (retryHint(error) !== null) throw error;
      if (!enabled() || !unchanged(task)) return;
      const reason = `Could not refresh PR checks for ${short(task.headSha!)}. Retrying on the next sync. ${errorText(error)}`;
      if (task.state === 'ready_for_merge') store.transition(task.id, 'waiting_ci', { actor: GITHUB, reason });
      else if (task.stateReason !== reason) store.updateTask(task.id, { stateReason: reason });
    };
    const inspect = async (task: Task, step: (id: string) => Promise<void>) => {
      try {
        await step(task.id);
        return true;
      } catch (error) {
        unavailable(task, error);
        return false;
      }
    };
    const pending = store.tasksIn(repo.id).filter((t) => waiting(t) || t.state === 'draft_pr');
    const checked: Task[] = [];
    for (let i = 0; i < pending.length; i += CI_BATCH) {
      const batch: Task[] = [];
      for (let task of pending.slice(i, i + CI_BATCH)) {
        if (!enabled()) return;
        if (task.headSha === null || !unchanged(task)) continue;
        // Recover a crash between the two transitions of a publication.
        if (task.state === 'draft_pr') task = store.transition(task.id, requireCi ? 'waiting_ci' : 'ready_for_merge', { reason: requireCi ? 'Waiting for CI' : 'The pull request is ready for a human to review and merge' });
        if (await inspect(task, engine.checkConflict)) batch.push(task);
      }
      if (!enabled()) return;
      const ready = batch.filter(unchanged);
      const results = await Promise.allSettled(ready.map(async (task) =>
        requireCi ? github.getChecks(repo, task.headSha!, task.baseRef ?? undefined) : []));
      // Drain the batch before stopping on a rate limit. A single unavailable check otherwise holds only its PR.
      for (const read of results) if (read.status === 'rejected' && retryHint(read.reason) !== null) throw read.reason;
      for (const [index, read] of results.entries()) {
        if (!enabled()) return;
        const task = ready[index]!;
        if (!unchanged(task)) continue;
        if (read.status === 'rejected') {
          unavailable(task, read.reason);
          continue;
        }
        const settle = requireCi || task.state === 'waiting_ci';
        if (settle) engine.settleCi(task.id, task.headSha!, cleanCi(read.value));
        const current = store.task(task.id);
        if (!current || current.headSha !== task.headSha || !waiting(current)) continue;
        if (!settle || await inspect(current, engine.resolveFailedCi)) checked.push(current);
      }
    }
    // A task that became ready during these reads needs its own fresh check on the next pass.
    for (const task of checked) {
      if (!enabled()) return;
      if (!unchanged(task)) continue;
      await engine.markReady(task.id);
      if (task.state === 'ready_for_merge' && enabled() && unchanged(task)) await engine.autoMerge(task.id);
    }
  }

  /** The repositories whose waiting pull requests and issues were all looked at for an answer since this process started. */
  const answersRead = new Set<string>();
  async function* replies(repo: Repo, items: WorkItem[], all: boolean, review: boolean) {
    const listed = new Set(items.filter((item) => !!item.pr === review && item.state === 'open').map((item) => item.number));
    const waiting = store.tasksIn(repo.id).flatMap((task) => {
      if (!all && !listed.has(task.number)) return [];
      if (review ? task.kind !== 'pr_review' || task.state !== 'changes_requested' || task.author === bot || store.note.get('preflight', task.id) !== null
        : task.kind !== 'issue' || task.state !== 'waiting_reporter') return [];
      const event = store.events({ taskId: task.id, type: review ? 'review.recorded' : 'publication.question', limit: 1 })[0];
      if (!event || (review && event.data.sha !== task.headSha)) return [];
      return [{ task, since: Date.parse(event.ts) }];
    });
    // Read in parallel, apply in task order. No writes are left running if a read fails.
    for (let i = 0; i < waiting.length; i += COMMENT_BATCH) {
      const batch = waiting.slice(i, i + COMMENT_BATCH);
      yield* await Promise.all(batch.map(async ({ task, since }) => {
        const comments = await github.getIssueComments(repo, task.number);
        const answer = comments.findLast((entry) => Date.parse(entry.at) > since &&
          (review ? entry.author === task.author : thankable(entry.author, bot ?? '') !== null));
        return { task, answer };
      }));
    }
  }

  /**
   * An author who answers the review without pushing (the finding was dealt with already, or is wrong) gets the pull
   * request reviewed again, and that review reads the answer. Asked about: the pull requests that changed on GitHub
   * since the last pass, and all of them once after a start, for the answers given while nothing was running. Only
   * the author's own comments on the pull request count, written after the review; their replies in other threads do
   * not. An author who is this account is left out: its comments cannot be told from the review's.
   */
  async function reviewAnswers(repo: Repo, items: WorkItem[], all: boolean): Promise<void> {
    for await (const { task, answer } of replies(repo, items, all, true)) {
      if (!answer) continue;
      store.write(() => {
        const now = store.mustTask(task.id);
        if (now.state !== 'changes_requested' || now.headSha !== task.headSha) return;
        // the comment on this commit is written again, by the review that read the answer
        store.publications.drop(task.id, 'comment', task.headSha!);
        store.transition(task.id, 'queued', { actor: GITHUB, reason: `@${task.author} answered the review — reviewing it again`, patch: { reviewedSha: null, reviewVerdict: null }, data: { sha: task.headSha, answeredAt: answer.at } });
      });
    }
  }

  /**
   * An issue whose reporter was asked for what is missing goes back to work once someone answers there: the next run
   * reads the issue's comments. Asked about like the review answers: the issues that changed on GitHub since the last
   * pass, and all of them once after a start. Any person's comment written after the question counts, because the
   * steps to reproduce often come from someone else who has the problem. This account's own comments and those of
   * bots do not: they cannot be told from the question, and are no answer.
   */
  async function reporterAnswers(repo: Repo, items: WorkItem[], all: boolean): Promise<void> {
    for await (const { task, answer } of replies(repo, items, all, false)) {
      if (!answer) continue;
      store.write(() => {
        if (store.task(task.id)?.state !== 'waiting_reporter') return;
        store.backoffs.clear('task', task.id);
        store.transition(task.id, 'queued', { actor: GITHUB, reason: `@${answer.author} answered on the issue — continuing`, patch: { attempts: 0 }, data: { answeredAt: answer.at } });
      });
    }
  }

  /** How many tasks `learnOpened` asks GitHub about in one pass. */
  const OPENED_PER_PASS = 20;
  /** A task from before `openedAt` was kept learns it from GitHub, a few per pass. One whose item is gone keeps the day it was picked up. */
  async function learnOpened(repo: Repo): Promise<void> {
    const unknown = store.tasksIn(repo.id).filter((task) => task.openedAt === null && (task.kind === 'issue' || task.kind === 'pr_review'));
    for (const task of unknown.slice(0, OPENED_PER_PASS)) store.updateTask(task.id, { openedAt: (await github.getWorkItem(repo, task.number))?.createdAt ?? task.createdAt });
  }

  async function reconcileRepo(repo: Repo): Promise<void> {
    if (ctx.now() < (retryAt.get(repo.id) ?? 0)) return;
    try {
      const syncedAt = store.iso();
      bot ??= await github.botLogin();
      const items = (await github.listWorkItems(repo, repo.lastSyncedAt ? new Date(Date.parse(repo.lastSyncedAt) - SYNC_OVERLAP_MS).toISOString() : undefined)).sort((a, b) => a.number - b.number);
      ctx.references.remember(repo, items);
      const prs = new Map<number, WorkItem | null>(items.filter((i) => i.pr).map((i) => [i.number, i]));
      const closed = new Set(items.filter((i) => !i.pr && i.state === 'closed').map((i) => i.number));
      // pull requests this pass has to know about that the listing does not carry: never mistake a merge for a plain close
      for (const task of store.tasksIn(repo.id)) {
        const own = task.kind === 'issue' && task.prNumber !== null && closed.has(task.number) && !isTerminal(task.state) ? task.prNumber : null;
        const setAsideFor = task.state === 'blocked' || task.state === 'superseded' ? store.note.get('covered_by', task.id) : null;
        for (const number of [own, setAsideFor === null ? null : Number(setAsideFor)]) if (number !== null && !prs.has(number)) prs.set(number, await github.getWorkItem(repo, number));
      }

      store.batch(() =>
        store.write(() => {
          const tasks = store.tasksIn(repo.id);
          const ownPr = new Map(tasks.filter((t) => ownWork(t) && t.prNumber !== null).map((t) => [t.prNumber!, t]));
          const find = (kind: Task['kind'], number: number) => tasks.find((t) => t.kind === kind && t.number === number);
          const current = (task: Task | undefined) => (task ? store.mustTask(task.id) : undefined);
          const covering = new Map<number, WorkItem>();
          // tasks from before a person's own pull requests were told apart from other people's
          for (const task of tasks) if (task.kind === 'pr_review' && task.contributorOwned && byOperator(task.author)) store.updateTask(task.id, { contributorOwned: false });
          const answering = new Map(tasks.filter((t) => t.closesIssue !== null && !isTerminal(t.state)).map((t) => [t.closesIssue!, t]));

          // pull requests first, so a merge is seen before the issue it closes
          for (const item of items.filter((i) => i.pr)) {
            const own = ownPr.get(item.number);
            if (own) {
              const task = store.mustTask(own.id);
              if (isTerminal(task.state)) continue;
              if (item.merged) merged(task, item.number);
              else if (item.state === 'closed') leave(task, 'closed', `Pull request #${item.number} was closed without merging`);
              else if (item.pr!.baseRef !== repo.defaultBranch) leave(task, 'blocked', 'The pull request target changed. Check the base branch before continuing.');
              else observeOwnHead(task, item.pr!.headSha);
              continue;
            }
            // "Fixes #N" is text anyone can write: it only counts on an open, non-draft pull request from an account with write access.
            // The bot's own pull requests are tracked through their task instead (and must not set that task aside after a crash).
            if (item.state === 'open' && !item.draft && !isOwn(repo, item) && WRITE_ACCESS.has(item.authorAssociation)) for (const issue of item.pr!.linkedIssues) covering.set(issue, item);
            syncPullRequest(repo, current(find('pr_review', item.number)), item, prs);
          }
          for (const item of items.filter((i) => !i.pr)) {
            const issue = find('issue', item.number);
            const feature = answering.get(item.number);
            // a feature that answers this issue is the work on it: the issue is not taken on a second time
            if (feature && !issue && item.state === 'open') refuse(repo, item, `${taskRef(feature)} already covers this issue`);
            else syncIssue(repo, current(issue), item, covering.get(item.number), prs);
          }
        }),
      );
      await checkCi(repo);
      await recheckPreflights(repo, prs);
      for (const pending of store.publications.pending('delete_branch')) if (store.task(pending.taskId)?.repoId === repo.id) await engine.deleteMergedBranch(pending.taskId);
      // a question that could not be posted when its run ended (paused, or GitHub out of reach) is posted now
      for (const pending of store.publications.pending('ask_reporter')) if (store.task(pending.taskId)?.repoId === repo.id) await engine.askReporter(pending.taskId);
      const all = !answersRead.has(repo.id);
      await reviewAnswers(repo, items, all);
      await reporterAnswers(repo, items, all);
      answersRead.add(repo.id);
      await learnOpened(repo);
      const latest = store.repo(repo.id);
      if (latest && (latest.health !== 'ok' || latest.lastSyncedAt !== syncedAt)) store.saveRepo({ ...latest, health: 'ok', healthDetail: null, lastSyncedAt: syncedAt });
    } catch (error) {
      const delay = retryHint(error);
      if (delay !== null) retryAt.set(repo.id, ctx.now() + delay);
      const detail = errorText(error);
      const latest = store.repo(repo.id);
      if (latest && (latest.health !== 'unreachable' || latest.healthDetail !== detail)) {
        store.write(() => {
          store.saveRepo({ ...latest, health: 'unreachable', healthDetail: detail });
          store.event({ type: 'repo.unreachable', level: 'error', repoId: repo.id, message: `Could not sync ${repo.owner}/${repo.name}: ${detail}` });
        });
      }
    }
  }

  return {
    /**
     * An issue or pull request a person named by its number, with no open task: read from GitHub and taken in by the
     * same rules, also when its last task was cancelled or finished. `admitted` is false when an open task turned up meanwhile.
     */
    async takeIn(repo: Repo, number: number, asked: Actor): Promise<{ task: Task; admitted: boolean } | { error: string }> {
      let item: WorkItem | null;
      try {
        bot ??= await github.botLogin();
        item = await github.getWorkItem(repo, number);
      } catch (error) {
        return { error: `GitHub could not be reached: ${errorText(error)}` };
      }
      if (!item) return { error: `${repoSlug(repo)} has no issue or pull request #${number}.` };
      const what = `${item.pr ? 'Pull request' : 'Issue'} #${number}`;
      if (item.state !== 'open') return { error: `${what} is ${item.merged ? 'merged' : 'closed'} on GitHub. Reopen it there first.` };
      const found = item;
      return store.write(() => {
        const kind = found.pr ? 'pr_review' : 'issue';
        const previous = store.tasksIn(repo.id).find((t) => t.kind === kind && t.number === number);
        if (previous && !isTerminal(previous.state)) return { task: previous, admitted: false };
        const task = admit(repo, found, previous, asked);
        return typeof task === 'string' ? { error: `${what} is not taken on by the rules of ${repoSlug(repo)}: ${task}` } : { task, admitted: true };
      });
    },
    /** a webhook arrived for this repository: reconcile it on the next tick instead of waiting for the interval */
    markDirty: (repoId: string) => void dirty.add(repoId),
    /** Enabled repositories only: a disabled one is never listed. */
    async ifDue(): Promise<void> {
      const due = ctx.now() - lastRun >= (ctx.opts.reconcileMs ?? DEFAULT_RECONCILE_MS);
      if (!due && !dirty.size) return;
      const repos = store.repos().filter((r) => r.enabled && (due || dirty.has(r.id)));
      if (due) lastRun = ctx.now();
      dirty.clear();
      for (const repo of repos) await reconcileRepo(repo);
    },
  };
}
