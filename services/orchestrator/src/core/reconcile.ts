import { randomUUID } from 'node:crypto';
import { ZERO_USAGE, canTransition, isTerminal } from '@craftops/contracts';
import type { Repo, Task, WorkItem } from '@craftops/contracts';
import { checkEligibility, priorityFor } from '@craftops/policy';
import { errorText } from './engine';
import type { Ctx, Engine } from './engine';
import { ciToCheck } from './pipeline';
import type { TaskPatch } from './store';

const GITHUB = { kind: 'github', id: 'github' } as const;
const DEFAULT_RECONCILE_MS = 60_000;
/** listings overlap by this much, so clock skew between us and GitHub never hides a close or a merge */
const SYNC_OVERLAP_MS = 120_000;
const short = (sha: string) => sha.slice(0, 7);
// GitHub logins are case-insensitive and apps carry a "[bot]" suffix
const login = (name: string) => name.replace(/\[bot\]$/i, '').toLowerCase();
const sameLabels = (a: string[], b: string[]) => a.length === b.length && a.every((label) => b.includes(label));

/** Deterministic reconciliation with GitHub: no model is involved in anything here. */
export function createReconciler(ctx: Ctx, engine: Pick<Engine, 'cancelRuns' | 'revise'>) {
  const { store } = ctx;
  const { github } = ctx.ports;
  let lastRun = -Infinity;
  const dirty = new Set<string>();
  /** last reason an item was refused, so the same refusal is reported once */
  const refused = new Map<string, string>();
  let bot: string | undefined;
  /** the scheduler breaks ties on createdAt: items found in one pass get increasing stamps, so they are worked oldest first, not in random id order */
  let lastAdmitted = 0;

  const abort = (task: Task, detail: string) => engine.cancelRuns(detail, (run) => run.taskId === task.id);

  function refuse(repo: Repo, item: WorkItem, reason: string): void {
    const key = `${repo.id}:${item.kind}:${item.number}`;
    if (refused.get(key) === reason) return;
    refused.set(key, reason);
    store.event({ type: 'admission.skipped', repoId: repo.id, actor: GITHUB, message: `#${item.number} was not picked up: ${reason}`, data: { kind: item.kind, number: item.number, reason } });
  }

  function admit(repo: Repo, item: WorkItem): void {
    const policy = ctx.policy(repo.id);
    const verdict = checkEligibility(item, repo, policy, bot);
    if (!verdict.eligible) return refuse(repo, item, verdict.reason);
    refused.delete(`${repo.id}:${item.kind}:${item.number}`);
    const task = store.insertTask({
      id: randomUUID(), repoId: repo.id, kind: item.pr ? 'pr_review' : 'issue', number: item.number, title: item.title, url: item.url, author: item.author,
      contributorOwned: item.pr !== null && login(item.author) !== login(bot ?? ''), labels: item.labels, state: 'discovered', stateReason: null, pausedFrom: null,
      priority: priorityFor(item.labels, policy), complexity: null, scope: [], dependsOn: [], plan: null, baseRef: item.pr?.baseRef ?? null, baseSha: item.pr?.baseSha ?? null,
      branch: item.pr?.headRef ?? null, headSha: item.pr?.headSha ?? null, validatedSha: null, reviewedSha: null, reviewVerdict: null, prNumber: null, prUrl: null,
      revision: 0, attempts: 0, usage: ZERO_USAGE, policyVersion: ctx.policyVersion(), createdAt: new Date((lastAdmitted = Math.max(ctx.now(), lastAdmitted + 1))).toISOString(),
    });
    store.event({ type: 'task.admitted', repoId: repo.id, taskId: task.id, actor: GITHUB, message: `Picked up ${item.pr ? 'pull request' : 'issue'} #${item.number}: ${verdict.reason}`, data: { number: item.number, kind: task.kind } });
  }

  const leave = (task: Task, to: 'closed' | 'superseded' | 'blocked' | 'completed', reason: string) => {
    if (!canTransition(task.state, to)) return;
    abort(task, reason);
    store.transition(task.id, to, { reason, actor: GITHUB });
  };
  /** `completed` exists only here: the tracked pull request was observed as merged while it was ready for merge. */
  const merged = (task: Task, prNumber: number) =>
    task.state === 'ready_for_merge' ? leave(task, 'completed', `Pull request #${prNumber} was merged`) : leave(task, 'closed', `Pull request #${prNumber} was merged before CraftOps had marked it ready`);

  /** Title and labels follow GitHub. A label change is re-checked: removing the trusted label or adding a blocked one stops the work. */
  function refresh(repo: Repo, task: Task, item: WorkItem): void {
    const relabelled = !sameLabels(task.labels, item.labels);
    if (!relabelled && task.title === item.title) return;
    store.updateTask(task.id, { title: item.title, labels: item.labels });
    const verdict = relabelled ? checkEligibility(item, repo, ctx.policy(repo.id), bot) : null;
    if (verdict && !verdict.eligible) leave(task, 'blocked', `No longer eligible: ${verdict.reason}`);
  }

  function syncPullRequest(repo: Repo, task: Task | undefined, item: WorkItem): void {
    const pr = item.pr!;
    if (!task) return item.state === 'open' ? admit(repo, item) : undefined;
    if (isTerminal(task.state)) return;
    if (item.merged) return merged(task, item.number);
    if (item.state === 'closed') return leave(task, 'closed', 'Pull request was closed on GitHub');
    if (pr.headSha === task.headSha) return refresh(repo, task, item);

    // new commits: whatever was validated or reviewed belongs to the old commit (reviewedSha no longer matches headSha)
    const reason = 'New commits pushed — re-reviewing';
    abort(task, reason);
    const patch: TaskPatch = { headSha: pr.headSha, baseSha: pr.baseSha, baseRef: pr.baseRef, branch: pr.headRef, title: item.title, labels: item.labels, attempts: 0 };
    store.backoffs.clear('task', task.id);
    if (task.state === 'paused' || !canTransition(task.state, 'queued')) store.updateTask(task.id, patch);
    else store.transition(task.id, 'queued', { reason, patch, actor: GITHUB, data: { previousSha: task.headSha, sha: pr.headSha } });
  }

  function syncIssue(repo: Repo, task: Task | undefined, item: WorkItem, linkedPr: number | undefined, prs: Map<number, WorkItem | null>): void {
    const duplicate = linkedPr === undefined ? null : `Pull request #${linkedPr} already addresses this issue`;
    if (!task) {
      if (item.state !== 'open') return;
      return duplicate ? refuse(repo, item, duplicate) : admit(repo, item);
    }
    if (isTerminal(task.state)) return;
    if (item.state === 'closed') return task.prNumber !== null && prs.get(task.prNumber)?.merged ? merged(task, task.prNumber) : leave(task, 'closed', 'Issue was closed on GitHub');
    // someone else's PR for an issue we have not published anything for: stop duplicating their work
    if (duplicate && task.prNumber === null) return leave(task, 'superseded', duplicate);
    refresh(repo, task, item);
  }

  /** Reads CI for tasks waiting on it. Merge-ready needs positive evidence: at least one check, none pending, none failed. */
  async function checkCi(repo: Repo): Promise<void> {
    for (const task of store.tasksIn(repo.id)) {
      if (task.state === 'draft_pr') {
        // only reached after a crash between the two transitions of a publication
        if (ctx.policy(repo.id).validation.requireCi) store.transition(task.id, 'waiting_ci', { reason: 'Waiting for CI' });
        else store.transition(task.id, 'ready_for_merge', { reason: 'Draft PR is ready for a human to review and merge' });
        continue;
      }
      const sha = task.headSha;
      if (task.state !== 'waiting_ci' || sha === null) continue;
      const ci = await github.getChecks(repo, sha);
      store.write(() => {
        const current = store.task(task.id);
        if (current?.state !== 'waiting_ci' || current.headSha !== sha) return;
        const known = store.checksOf(task.id).filter((c) => c.sha === sha && c.source === 'ci');
        const unchanged = known.length === ci.length && ci.every((c) => known.some((k) => k.name === c.name && k.status === c.status && k.required === c.required));
        const checks = unchanged ? known : store.setChecks(task.id, sha, 'ci', ci.map((c) => ciToCheck(c, store.iso())));
        const relevant = ci.some((c) => c.required) ? ci.filter((c) => c.required) : ci;
        const names = (status: string) => relevant.filter((c) => c.status === status).map((c) => c.name).join(', ');
        const input = { actor: GITHUB, data: { sha, checkIds: checks.map((c) => c.id) } };
        if (names('failed')) return engine.revise(current, `CI failed on ${short(sha)}: ${names('failed')}`, `CI still failing after ${current.revision} revision${current.revision === 1 ? '' : 's'}: ${names('failed')}`, input);
        const waiting = !relevant.length ? `no checks reported yet for ${short(sha)}` : names('pending') ? `${names('pending')} still running` : !names('passed') ? 'every check was skipped' : null;
        if (waiting === null) return void store.transition(task.id, 'ready_for_merge', { ...input, reason: `CI passed on ${short(sha)} — ready for a human to review and merge` });
        if (current.stateReason !== `Waiting for CI: ${waiting}`) store.updateTask(task.id, { stateReason: `Waiting for CI: ${waiting}` });
      });
    }
  }

  async function reconcileRepo(repo: Repo): Promise<void> {
    try {
      const syncedAt = store.iso();
      bot ??= await github.botLogin();
      const items = (await github.listWorkItems(repo, repo.lastSyncedAt ? new Date(Date.parse(repo.lastSyncedAt) - SYNC_OVERLAP_MS).toISOString() : undefined)).sort((a, b) => a.number - b.number);
      // a closed issue whose PR is not in this listing: look the PR up, so a merge is never mistaken for a plain close
      const prs = new Map<number, WorkItem | null>(items.filter((i) => i.pr).map((i) => [i.number, i]));
      const closed = new Set(items.filter((i) => !i.pr && i.state === 'closed').map((i) => i.number));
      for (const task of store.tasksIn(repo.id)) {
        if (task.kind === 'issue' && task.prNumber !== null && closed.has(task.number) && !prs.has(task.prNumber) && !isTerminal(task.state)) prs.set(task.prNumber, await github.getWorkItem(repo, task.prNumber));
      }

      store.batch(() =>
        store.write(() => {
          const tasks = store.tasksIn(repo.id);
          const ownPr = new Map(tasks.filter((t) => t.kind === 'issue' && t.prNumber !== null).map((t) => [t.prNumber!, t]));
          const find = (kind: Task['kind'], number: number) => tasks.find((t) => t.kind === kind && t.number === number);
          const current = (task: Task | undefined) => (task ? store.mustTask(task.id) : undefined);
          const linked = new Map<number, number>();

          // pull requests first, so a merge is seen before the issue it closes
          for (const item of items.filter((i) => i.pr)) {
            const own = ownPr.get(item.number);
            if (own) {
              const task = store.mustTask(own.id);
              if (isTerminal(task.state)) continue;
              if (item.merged) merged(task, item.number);
              else if (item.state === 'closed') leave(task, 'closed', `Pull request #${item.number} was closed without merging`);
              continue;
            }
            if (item.state === 'open' && login(item.author) !== login(bot ?? '')) for (const issue of item.pr!.linkedIssues) linked.set(issue, item.number);
            syncPullRequest(repo, current(find('pr_review', item.number)), item);
          }
          for (const item of items.filter((i) => !i.pr)) syncIssue(repo, current(find('issue', item.number)), item, linked.get(item.number), prs);
        }),
      );
      await checkCi(repo);
      const latest = store.repo(repo.id);
      if (latest && (latest.health !== 'ok' || latest.lastSyncedAt !== syncedAt)) store.saveRepo({ ...latest, health: 'ok', healthDetail: null, lastSyncedAt: syncedAt });
    } catch (error) {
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
