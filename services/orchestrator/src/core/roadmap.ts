import { randomUUID } from 'node:crypto';
import { canStartParity, cleanParityAreas, isTerminal, parityBacklog, parityFocus, repoSlug } from '@craftops/contracts';
import type { ActionResult, Actor, ParitySettings, ReferenceApp, Repo, Task } from '@craftops/contracts';
import type { Ctx, Engine } from './engine';
import { FRESH_TASK, SYSTEM } from './store';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const DAILY_SCANS = 24;
const windowKey = (id: string) => `parity_window:${id}`;
const referenceBrief = (app: ReferenceApp) => [app.product, app.focus].filter(Boolean).join('\n');
const mayBuild = (repo: Repo) => canStartParity(repo) && repo.parity?.autoStart === true;

// A bounded rolling window, independent of restarting the server, deleting old reports or switching products.
function scanWindow(ctx: Ctx, repoId: string): number[] {
  const starts: number[] = JSON.parse(ctx.store.meta.get(windowKey(repoId)) ?? '[]');
  return starts.filter((start) => start > ctx.now() - DAY);
}

function remaining(ctx: Ctx, repoId: string, settings: ParitySettings): number {
  const features = ctx.store.openTasks({ repoId, kind: 'feature' });
  return Math.max(0, settings.target - parityBacklog(features, repoId, settings.product, settings.focus).length);
}

/** A manual comparison never inherits permission to start work, even for the same product. */
export function parityPlan(ctx: Ctx, task: Task) {
  const repo = ctx.store.repo(task.repoId);
  if (!repo?.parity || repo.parityStatus?.taskId !== task.id || task.brief !== referenceBrief(repo.parity)) return null;
  return {
    round: repo.parityStatus.round,
    remaining: remaining(ctx, repo.id, repo.parity),
    autoStart: mayBuild(repo) && !ctx.paused() && ctx.policy(repo.id).web.access && ctx.store.note.get('parity_auto', task.id) === '1',
  };
}

// A successful pass can refill soon. Empty or cancelled scans rotate to another area
// after a progressively longer break, up to six hours. A fresh result resets the delay.
function scheduleNext(ctx: Ctx, repo: Repo, count: number, suggested: string[] = []) {
  const status = repo.parityStatus!;
  const quietRounds = count ? 0 : status.quietRounds + 1;
  const delay = Math.min(360, 5 * 2 ** quietRounds) * MINUTE;
  const starts = scanWindow(ctx, repo.id);
  const earliest = starts.length >= DAILY_SCANS ? starts[0]! + DAY : 0;
  const nextAt = new Date(Math.max(ctx.now() + delay, earliest)).toISOString();
  ctx.store.note.set('parity_auto', status.taskId, null);
  // New public headings extend the tour without reshuffling already scheduled areas.
  const areas = cleanParityAreas([...(status.areas ?? []), ...suggested]);
  ctx.store.saveRepo({ ...repo, parityStatus: { ...status, quietRounds, nextAt, areas } });
}

/** Called in the same transaction that records the report and its sourced features. */
export function finishParityPlan(ctx: Ctx, task: Task, count: number, suggested?: string[]): void {
  const repo = ctx.store.repo(task.repoId);
  if (repo?.parityStatus?.taskId === task.id) scheduleNext(ctx, repo, count, suggested);
}

export function createRoadmaps(ctx: Ctx, engine: Pick<Engine, 'cancelRuns'>) {
  const { store } = ctx;
  const fullUntil = new Map<string, number>();
  const reading = (repoId: string) => store.openTasks({ repoId, kind: 'roadmap' }).some(t => !t.planRequest);

  function enqueue(repo: Repo, actor: Actor, { reference, round, planRequest }: { reference?: ReferenceApp; round?: number; planRequest?: string }): ActionResult {
    const seq = `roadmap_seq:${repo.id}`;
    const number = Number(store.meta.get(seq) ?? 0) + 1;
    store.meta.set(seq, String(number));
    const at = store.iso();
    const areas = repo.parityStatus?.areas;
    const focus = reference && round ? parityFocus(reference.product, round, reference.focus, areas) : null;
    const task = store.insertTask({
      ...FRESH_TASK, id: randomUUID(), repoId: repo.id, kind: 'roadmap', number,
      title: planRequest ? `Plan · ${planRequest.replace(/\s+/g, ' ').slice(0, 90)}`
        : reference ? `Compare with ${reference.product}${focus ? ` · ${focus}` : ''}` : 'Find features in the roadmap documents',
      brief: reference ? referenceBrief(reference) : null, planRequest: planRequest ?? null,
      url: `https://github.com/${repo.owner}/${repo.name}`, author: actor.id, startedAt: at,
      priority: round ? 2 : 1, policyVersion: ctx.policyVersion(), createdAt: at,
    });
    if (round) {
      if (mayBuild(repo)) store.note.set('parity_auto', task.id, '1');
      store.saveRepo({ ...repo, parityStatus: { round, taskId: task.id, nextAt: null, quietRounds: repo.parityStatus?.quietRounds ?? 0, areas } });
    }
    store.event({
      type: planRequest ? 'roadmap.planning' : 'roadmap.requested', repoId: repo.id, taskId: task.id, actor,
      message: planRequest ? `Requested a task breakdown for ${repoSlug(repo)}`
        : round ? `Scheduled comparison ${round} for ${repoSlug(repo)} · ${focus}`
        : reference ? `${actor.id} requested a reference comparison for ${repoSlug(repo)}` : `${actor.id} asked for the roadmap of ${repoSlug(repo)} to be read`,
      ...(round && { data: { round, focus, autoStart: mayBuild(repo) } }),
    });
    return { taskId: task.id, ok: true, error: null };
  }

  function readRoadmap(repoId: string, actor: Actor, reference?: ReferenceApp): ActionResult {
    const refuse = (error: string): ActionResult => ({ taskId: '', ok: false, error });
    const repo = store.repo(repoId);
    if (!repo) return refuse('Repository not found');
    if (!repo.enabled) return refuse('Enable this repository first.');
    if (reference && ctx.opts.mode === 'demo') return refuse('Reference comparisons require a live server. Demo agents cannot search the web.');
    if (reference && !ctx.policy(repo.id).web.access) return refuse('Web access is off for this repository. Check Rules → Web before comparing apps.');
    if (reading(repo.id)) return refuse('The roadmap of this repository is already being read.');
    return store.write(() => enqueue(repo, actor, { reference }));
  }

  // A private goal may run alongside automatic discovery. Reopening an in-flight
  // request returns its existing report, including when a phone retries the POST.
  function planTasks(repo: Repo, actor: Actor, planRequest: string): ActionResult {
    if (!planRequest) return { taskId: '', ok: false, error: 'Describe what you want to work on.' };
    return store.write(() => {
      const pending = store.openTasks({ repoId: repo.id, kind: 'roadmap' }).find(t => t.planRequest === planRequest);
      return pending ? { taskId: pending.id, ok: true, error: null } : enqueue(repo, actor, { planRequest });
    });
  }

  function cancelScan(id: string, reason: string) {
    const current = store.task(id);
    if (!current || isTerminal(current.state)) return;
    engine.cancelRuns(reason, (run) => run.taskId === id);
    store.transition(id, 'cancelled', { reason });
    store.note.set('parity_auto', id, null);
  }

  /** Stop stale research on a product change without touching manual scans or previous proposals. */
  function update(repo: Repo, next: Repo): Repo {
    fullUntil.delete(repo.id);
    const id = repo.parityStatus?.taskId;
    if (id && repo.parity && (!next.parity || referenceBrief(repo.parity) !== referenceBrief(next.parity))) {
      cancelScan(id, 'The reference comparison was switched off or its scope changed.');
      return { ...next, parityStatus: null };
    }
    if (id && !mayBuild(next)) store.note.set('parity_auto', id, null);
    return next;
  }

  function policyChanged() {
    for (const repo of store.parityRepos()) {
      if (repo.parityStatus && !ctx.policy(repo.id).web.access) cancelScan(repo.parityStatus.taskId, 'Web access was switched off.');
    }
  }

  function replenish() {
    if (ctx.paused() || ctx.opts.mode !== 'live') return;
    for (const repo of store.parityRepos()) {
      const { parity, parityStatus: status } = repo;
      if (!parity || repo.health !== 'ok' || !ctx.policy(repo.id).web.access) continue;
      if (status?.nextAt && Date.parse(status.nextAt) > ctx.now()) continue;
      if ((fullUntil.get(repo.id) ?? 0) > ctx.now()) continue;
      // Includes paused and blocked comparisons. A failed evidence check needs a retry,
      // not another paid request each tick. Never overlap manual document scans.
      if (reading(repo.id)) continue;
      if (status && !status.nextAt) {
        // A user deleted or cancelled the previous scan before an answer arrived.
        store.write(() => scheduleNext(ctx, repo, 0));
        continue;
      }
      const starts = scanWindow(ctx, repo.id);
      if (starts.length >= DAILY_SCANS || !remaining(ctx, repo.id, parity)) {
        fullUntil.set(repo.id, ctx.now() + MINUTE);
        continue;
      }
      store.write(() => {
        store.meta.set(windowKey(repo.id), JSON.stringify([...starts, ctx.now()]));
        enqueue(repo, SYSTEM, { reference: parity, round: (status?.round ?? 0) + 1 });
      });
    }
  }

  return { readRoadmap, planTasks, update, policyChanged, replenish };
}
