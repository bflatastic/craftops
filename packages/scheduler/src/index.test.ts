import { describe, expect, it } from 'vitest';
import { BUILD_WAIT, DEFAULT_POLICY, Policy, ZERO_USAGE, canRunNow, canTransition } from '@craftops/contracts';
import type { Repo, Run, SchedulerDecision, SchedulerInput, Task } from '@craftops/contracts';
import { backoffMs, planDispatch, scopesOverlap } from './index';

const NOW = Date.UTC(2026, 0, 15, 12);
const MIN = 60_000;

let seq = 0;
const task = (over: Partial<Task> = {}): Task => {
  const n = ++seq;
  return {
    id: `t${n}`, repoId: 'r1', kind: 'issue', number: n, title: `Task ${n}`, brief: null, closesIssue: null, url: '', author: 'alice', contributorOwned: false, labels: [],
    state: 'queued', stateReason: null, pausedFrom: null, startedAt: null, priority: 2, complexity: null, scope: [`area${n}/`], dependsOn: [], plan: null,
    baseRef: null, baseSha: null, branch: null, headSha: null, validatedSha: null, reviewedSha: null, reviewVerdict: null, prNumber: null, prUrl: null,
    revision: 0, attempts: 0, usage: ZERO_USAGE, policyVersion: 1, createdAt: new Date(NOW - 1e9 + n * 1000).toISOString(), updatedAt: '', openedAt: null, finishedAt: null, version: 1,
    ...over,
  };
};
const repo = (over: Partial<Repo> = {}): Repo => ({
  id: 'r1', owner: 'acme', name: 'app', defaultBranch: 'main', enabled: true, mode: 'draft_pr', autoStart: true, priority: 2, policyOverride: null, health: 'ok', healthDetail: null, lastSyncedAt: null,
  ...over,
});
const run = (over: Partial<Run> = {}): Run => ({
  id: `run${++seq}`, taskId: `other${seq}`, repoId: 'r1', role: 'implement', stage: 'implementing', provider: 'claude', model: 'm', status: 'running', failureClass: null, failureDetail: null,
  sha: null, fencingToken: 1, sessionRef: null, lastActivity: null, usage: ZERO_USAGE, startedAt: '', heartbeatAt: '', endedAt: null,
  ...over,
});
const policy = (over: unknown = {}) => Policy.parse(over);
const roomy = policy({ concurrency: { global: 8, perRepo: 8, validation: 4 } });
/** tasks wait for each other's files, as they did before they could work side by side */
const turns = policy({ concurrency: { global: 8, perRepo: 8, validation: 4, shareFiles: false } });
const plan = ({ conflictPaths, ...over }: Partial<SchedulerInput> & { conflictPaths?: Parameters<typeof planDispatch>[1] }) =>
  planDispatch({
    now: NOW, paused: false, tasks: [], repos: [repo()], activeRuns: [], locks: [], policies: {}, globalPolicy: DEFAULT_POLICY,
    spend: { todayUsd: 0, monthUsd: 0 }, providerBackoffUntil: {}, taskNotBefore: {},
    ...over,
  }, conflictPaths);
const of = (decisions: SchedulerDecision[], t: Task) => decisions.find((d) => d.taskId === t.id);
const starts = (decisions: SchedulerDecision[]) => decisions.filter((d) => d.type === 'start');

describe('writer throughput', () => {
  it('reserves a build slot for each Codex writer while keeping reviews independent', () => {
    const fixes = Array.from({ length: 4 }, () => task({ state: 'revising' }));
    const review = task({ state: 'reviewing' });
    const input = { globalPolicy: roomy, tasks: [...fixes, review], buildCapacity: 2 };
    const decisions = plan(input);
    expect(starts(decisions).map(d => d.taskId)).toEqual([review.id, fixes[0]!.id, fixes[1]!.id]);
    expect(of(decisions, fixes[2]!)).toMatchObject({ type: 'explain', reason: expect.stringContaining('build capacity') });
    expect(starts(plan({ ...input, activeRuns: [run({ provider: 'codex' })] }))).toHaveLength(2);
  });

  it('serializes only repeat-conflict paths and releases them after the write', () => {
    const conflictPaths = new Map([['r1', new Set(['src/main.rs'])]]);
    const a = task({ scope: ['src/main.rs'] });
    const b = task({ scope: ['./src/main.rs'] });
    const c = task({ scope: ['src/independent.rs'] });
    const input = { tasks: [a,b,c], globalPolicy: roomy, conflictPaths };
    const decisions = plan(input);
    expect(starts(decisions).map(d => d.taskId)).toEqual([a.id,c.id]);
    expect(of(decisions,b)).toMatchObject({ type: 'explain', reason: expect.stringContaining('src/main.rs') });
    const activeRuns = [run({ taskId: a.id })];
    expect(of(plan({ ...input, activeRuns }),b)?.type).toBe('explain');
    expect(of(plan({ ...input, activeRuns: [run({ taskId: a.id, role: 'review' })] }),b)?.type).toBe('start');
  });

  it('gives approved repairs a bounded lead over unpublished revisions', () => {
    const a = task({ state: 'revising' });
    const b = task({ state: 'revising', prNumber: 7, headSha: 'a', reviewedSha: 'a', reviewVerdict: 'approve' });
    const input = { tasks: [a,b], globalPolicy: roomy };
    expect(starts(plan(input))[0]?.taskId).toBe(b.id);
    expect(starts(plan({ ...input, waitingSince: new Map([[a.id, NOW - 46 * MIN]]) }))[0]?.taskId).toBe(a.id);
  });

  it('drains builds per repository without preventing a revision from starting', () => {
    const fresh = task();
    const fix = task({ state: 'revising' });
    const activeRuns = [run(), run()].map(r => ({ ...r, lastActivity: BUILD_WAIT }));
    const input = { tasks: [fresh,fix], globalPolicy: roomy, activeRuns, buildCapacity: 2 };
    expect(of(plan(input), fix)?.type).toBe('start');
    expect(of(plan({ ...input, tasks: [fresh] }), fresh)).toMatchObject({ type: 'explain', reason: expect.stringContaining('drain') });
    expect(of(plan({ ...input, activeRuns: [] }), fresh)?.type).toBe('start');
  });
});

describe('scopesOverlap', () => {
  it('uses path-prefix semantics in both directions', () => {
    expect(scopesOverlap(['src/canvas/'], ['src/canvas/tools/x.ts'])).toBe(true);
    expect(scopesOverlap(['src/canvas/tools/x.ts'], ['src/canvas/'])).toBe(true);
    expect(scopesOverlap(['src/canvas'], ['src/canvas/tools/'])).toBe(true);
    expect(scopesOverlap(['package.json'], ['docs/', 'package.json'])).toBe(true);
  });
  it('does not treat a shared name prefix as a shared directory', () => {
    expect(scopesOverlap(['src/can'], ['src/canvas/'])).toBe(false);
    expect(scopesOverlap(['src/api/'], ['src/canvas/'])).toBe(false);
    expect(scopesOverlap(['package.json'], ['package.json5'])).toBe(false);
  });
  it('normalises backslashes and a leading ./', () => {
    expect(scopesOverlap(['.\\src\\canvas\\'], ['./src/canvas/tools/x.ts'])).toBe(true);
    expect(scopesOverlap(['./'], ['anything/at/all.ts'])).toBe(true);
    expect(scopesOverlap(['.github/'], ['github/'])).toBe(false);
  });
  it('treats "*" as the whole repository and an empty scope as nothing', () => {
    expect(scopesOverlap(['*'], ['docs/readme.md'])).toBe(true);
    expect(scopesOverlap(['docs/readme.md'], ['*'])).toBe(true);
    expect(scopesOverlap([], ['*'])).toBe(false);
    expect(scopesOverlap(['*'], [])).toBe(false);
  });
});

describe('backoffMs', () => {
  it('doubles per attempt, is capped and deterministic', () => {
    expect([1, 2, 3, 4].map((a) => backoffMs(a, 30, 1800))).toEqual([30_000, 60_000, 120_000, 240_000]);
    expect(backoffMs(7, 30, 1800)).toBe(1_800_000);
    expect(backoffMs(5000, 30, 1800)).toBe(1_800_000);
    expect(backoffMs(0, 30, 1800)).toBe(30_000);
  });
});

describe('planDispatch: slots', () => {
  it('returns nothing while paused', () => {
    expect(plan({ paused: true, tasks: [task(), task({ state: 'triaged' })] })).toEqual([]);
  });

  it('holds new runs back while the drive has no room for one more', () => {
    const GB = 1024 ** 3;
    const [a, b] = [task(), task()];
    // 5 GB for each run: room for the first, not for a second next to it
    const decisions = plan({ tasks: [a, b], freeDiskBytes: 9 * GB });
    expect(of(decisions, a)?.type).toBe('start');
    expect(of(decisions, b)).toEqual({ type: 'explain', taskId: b.id, reason: 'Waiting for disk space (9 GB free, 10 GB needed to start another run)' });
    // free space that cannot be told holds nothing back
    expect(starts(plan({ tasks: [task(), task()], freeDiskBytes: null }))).toHaveLength(2);
  });

  it('starts at most 2 AI runs by default', () => {
    const tasks = [task({ state: 'discovered' }), task({ state: 'discovered' }), task({ state: 'discovered' })];
    const decisions = plan({ tasks });
    expect(starts(decisions)).toHaveLength(2);
    expect(of(decisions, tasks[2]!)).toEqual({ type: 'explain', taskId: tasks[2]!.id, reason: 'Waiting for a free agent slot (2 of 2 in use)' });
  });

  it('allows 50 concurrent agents and holds the 51st even with Run now, leaving validation independent', () => {
    const cap = policy({ concurrency: { global: 50, perRepo: 50 } });
    const tasks = Array.from({ length: 50 }, () => task());
    const urgent = task();
    const check = task({ state: 'validating' });
    const decisions = plan({ tasks: [...tasks, urgent, check], globalPolicy: cap, runNow: [urgent.id] });
    expect(starts(decisions).filter((d) => d.role !== 'validate')).toHaveLength(50);
    expect(of(decisions, check)).toMatchObject({ type: 'start', role: 'validate' });
    expect(of(decisions, urgent)).toMatchObject({ type: 'explain', reason: 'All 50 agent slots are in use' });
    const busy = plan({ tasks: [urgent], activeRuns: tasks.map(() => run()), runNow: [urgent.id] });
    expect(starts(busy)).toHaveLength(0);
  });

  it('starts a task someone asked to run now beyond the agent limits, and counts it against them for the others', () => {
    const [first, waits, now] = [task({ state: 'discovered' }), task({ state: 'discovered' }), task({ state: 'discovered' })];
    const tight = policy({ concurrency: { global: 1, perRepo: 1, perProvider: { claude: 1 } } });
    const decisions = plan({ tasks: [first, waits, now], globalPolicy: tight, policies: { r1: tight }, runNow: [now.id] });
    expect(starts(decisions).map((d) => d.taskId)).toEqual([first.id, now.id]);
    const waiting = of(decisions, waits);
    expect(waiting).toMatchObject({ type: 'explain', reason: 'Waiting for a free agent slot (1 of 1 in use)' });
    // the apps offer "Run now" by this reason, and not for a validation slot, which nothing skips
    const reasoned = (stateReason: string) => canRunNow({ ...waits, startedAt: new Date(NOW).toISOString(), stateReason }, repo());
    expect(reasoned(waiting?.type === 'explain' ? waiting.reason : '')).toBe(true);
    expect(reasoned('Waiting for a free agent slot in acme/app (1 of 1 in use)')).toBe(true);
    expect(reasoned('Waiting for a free claude slot (1 of 1 in use)')).toBe(true);
    expect(reasoned('Waiting for a free validation slot (1 of 1 in use)')).toBe(false);
    expect(reasoned('Daily budget reached ($5.00 of $5.00)')).toBe(false);
    expect(canRunNow({ ...waits, startedAt: null, stateReason: null }, repo({ autoStart: false }))).toBe(true);
    expect(canRunNow({ ...waits, startedAt: null, stateReason: null }, repo({ autoStart: false, enabled: false }))).toBe(false);

    // a budget that is spent holds it back like any other task
    const spent = plan({ tasks: [now], spend: { todayUsd: 1e9, monthUsd: 0 }, runNow: [now.id] });
    expect(starts(spent)).toHaveLength(0);
  });

  it('counts running triage and review against the AI limit', () => {
    const t = task();
    const activeRuns = [run({ role: 'triage', stage: 'discovered' }), run({ role: 'review', stage: 'reviewing', provider: 'codex' })];
    expect(plan({ tasks: [t], activeRuns })).toEqual([{ type: 'explain', taskId: t.id, reason: 'Waiting for a free agent slot (2 of 2 in use)' }]);
  });

  it('honours the per-repository limit of the repo policy', () => {
    const [a, b, c] = [task(), task(), task({ repoId: 'r2' })];
    const decisions = plan({
      tasks: [a, b, c],
      repos: [repo(), repo({ id: 'r2', name: 'site' })],
      globalPolicy: roomy,
      policies: { r1: policy({ concurrency: { perRepo: 1 } }), r2: roomy },
    });
    expect(of(decisions, a)?.type).toBe('start');
    expect(of(decisions, b)).toMatchObject({ type: 'explain', reason: 'Waiting for a free agent slot in acme/app (1 of 1 in use)' });
    expect(of(decisions, c)?.type).toBe('start');
  });

  it('honours a per-provider limit without holding back other providers', () => {
    const limited = policy({ concurrency: { global: 8, perRepo: 8, perProvider: { claude: 1 } } });
    const [a, b, review] = [task(), task(), task({ state: 'reviewing' })];
    const decisions = plan({ tasks: [a, b, review], globalPolicy: limited, policies: { r1: limited } });
    expect(of(decisions, review)).toMatchObject({ type: 'start', provider: 'codex' });
    expect(of(decisions, a)).toMatchObject({ type: 'start', provider: 'claude' });
    expect(of(decisions, b)).toMatchObject({ type: 'explain', reason: 'Waiting for a free claude slot (1 of 1 in use)' });
  });

  it('keeps the validation limit independent of AI slots', () => {
    const [pr1, pr2] = [task({ kind: 'pr_review' }), task({ kind: 'pr_review' })];
    const busy = [run(), run()];
    const decisions = plan({ tasks: [pr1, pr2], activeRuns: busy });
    expect(of(decisions, pr1)).toEqual({ type: 'start', taskId: pr1.id, stage: 'validating', role: 'validate', provider: 'none', model: null, lockPaths: [] });
    expect(of(decisions, pr2)).toMatchObject({ type: 'explain', reason: 'Waiting for a free validation slot (1 of 1 in use)' });

    const issues = [task(), task()];
    const validating = [run({ role: 'validate', stage: 'validating', provider: 'none', model: null })];
    expect(starts(plan({ tasks: issues, activeRuns: validating }))).toHaveLength(2);
  });
});

describe('planDispatch: scope locks', () => {
  it('starts independent files first when slots are scarce, without delaying overlapping work in a free slot', () => {
    const a = task({ scope: ['docs/ui-parity.md'] });
    const b = task({ scope: ['./docs/ui-parity.md'] });
    const c = task({ scope: ['docs/playback.md'] });
    const tasks = [a, b, c];
    expect(starts(plan({ tasks })).map((d) => d.taskId)).toEqual([a.id, c.id]);
    expect(starts(plan({ tasks, globalPolicy: roomy })).map((d) => d.taskId)).toEqual([a.id, c.id, b.id]);
    expect(starts(plan({ tasks: [a, b] }))).toHaveLength(2);
    expect(starts(plan({ tasks, runNow: [b.id] })).map((d) => d.taskId)).toEqual([a.id, b.id]);
    expect(starts(plan({ tasks: [a, b, { ...c, priority: 3 }] })).map((d) => d.taskId)).toEqual([a.id, b.id]);
  });

  it('by default lets tasks work on the same files side by side, and holds only shared files alone', () => {
    const a = task({ scope: ['src/canvas/', 'package.json'] });
    const b = task({ scope: ['src/canvas/tools/x.ts'] });
    const c = task({ scope: ['*'] });
    const d = task({ scope: ['docs/', 'package.json'] });
    const waiting = task({ state: 'waiting_scope_lock', scope: ['src/canvas/'] });
    // a lock taken while tasks still waited for each other covers a whole scope: it holds nobody back now
    const locks = [{ taskId: 'earlier', repoId: 'r1', paths: ['src/'] }];
    const decisions = plan({ tasks: [a, b, c, d, waiting], locks, globalPolicy: roomy });
    expect(of(decisions, a)).toMatchObject({ type: 'start', stage: 'planning', lockPaths: ['package.json'] });
    expect(of(decisions, b)).toMatchObject({ type: 'start', lockPaths: [] });
    expect(of(decisions, c)).toMatchObject({ type: 'start', lockPaths: [] });
    expect(of(decisions, d)).toMatchObject({ type: 'move', to: 'waiting_scope_lock', blockedByTaskIds: [a.id] });
    expect(of(decisions, waiting)).toEqual({ type: 'move', taskId: waiting.id, to: 'queued', reason: 'Scope is free again' });
  });

  it('with concurrency.shareFiles off, starts disjoint issues together and parks an overlapping third behind the named blocker', () => {
    const a = task({ scope: ['src/canvas/'] });
    const b = task({ scope: ['src/api/'] });
    const c = task({ scope: ['src/canvas/tools/x.ts'] });
    const decisions = plan({ tasks: [a, b, c], globalPolicy: turns });
    expect(of(decisions, a)).toMatchObject({ type: 'start', stage: 'planning', role: 'implement', lockPaths: ['src/canvas/'] });
    expect(of(decisions, b)).toMatchObject({ type: 'start', lockPaths: ['src/api/'] });
    expect(of(decisions, c)).toEqual({
      type: 'move', taskId: c.id, to: 'waiting_scope_lock', blockedByTaskIds: [a.id],
      reason: `Waiting for #${a.number} "${a.title}" to release overlapping files`,
    });
  });

  it('waits on a held lock and is queued again once it is released', () => {
    const holder = task({ state: 'draft_pr', scope: ['src/canvas/'] });
    const queued = task({ scope: ['src/canvas/zoom.ts'] });
    const waiting = task({ state: 'waiting_scope_lock', scope: ['src/canvas/'] });
    const locks = [{ taskId: holder.id, repoId: 'r1', paths: holder.scope }];
    const held = plan({ tasks: [holder, queued, waiting], locks, globalPolicy: turns });
    expect(of(held, queued)).toMatchObject({ type: 'move', to: 'waiting_scope_lock', blockedByTaskIds: [holder.id] });
    expect(of(held, waiting)).toBeUndefined();
    expect(of(plan({ tasks: [holder, waiting] }), waiting)).toMatchObject({ type: 'move', to: 'queued' });
  });

  it.each([true, false])('keeps an older waiter ahead of new work while requeueing (shareFiles %s)', (shareFiles) => {
    const globalPolicy = shareFiles ? roomy : turns;
    const scope = ['package.json'];
    const older = task({ state: 'waiting_scope_lock', headSha: 'abc', scope });
    const newer = task({ scope });
    const independent = task();
    const tasks = [newer, older, independent];
    const released = plan({ tasks, globalPolicy });
    expect(of(released, older)).toMatchObject({ type: 'move', to: 'queued' });
    expect(of(released, newer)).toMatchObject({ type: 'move', to: 'waiting_scope_lock', blockedByTaskIds: [older.id] });
    expect(starts(released).map((d) => d.taskId)).toEqual([independent.id]);
    const next = plan({ tasks: [{ ...newer, state: 'waiting_scope_lock' }, { ...older, state: 'queued' }], globalPolicy });
    expect(starts(next)).toMatchObject([{ taskId: older.id, lockPaths: scope }]);

    // Backoff, unfinished dependencies and higher priority work all take precedence.
    expect(of(plan({ tasks, globalPolicy, taskNotBefore: { [older.id]: NOW + MIN } }), newer)?.type).toBe('start');
    expect(of(plan({ tasks: [{ ...older, dependsOn: [newer.id] }, newer], globalPolicy }), newer)?.type).toBe('start');
    expect(of(plan({ tasks: [older, { ...newer, priority: 1 }], globalPolicy }), newer)?.type).toBe('start');
  });

  it('keeps a requeued writer first for an exclusive file even when another file overlaps', () => {
    const unrelated = task({ scope: ['src/app.ts'] });
    const older = task({ scope: ['src/app.ts', 'package.json'] });
    const newer = task({ state: 'waiting_scope_lock', scope: ['package.json'] });
    const decisions = plan({ tasks: [newer, older, unrelated], globalPolicy: roomy });
    expect(starts(decisions).map((d) => d.taskId)).toEqual([unrelated.id, older.id]);
    expect(of(decisions, newer)).toBeUndefined();
  });

  it('reacquires only missing strict locks when sharing was switched off during validation', () => {
    const scope = ['src/', 'docs/guide.md'];
    const revision = task({ state: 'revising', headSha: 'abc', scope });
    const other = task({ scope: ['src/app.ts'] });
    const input = { tasks: [other, revision], globalPolicy: turns };
    const initial = plan(input);
    expect(of(initial, revision)).toMatchObject({ type: 'start', stage: 'revising', lockPaths: scope });
    expect(of(initial, other)).toMatchObject({ type: 'move', to: 'waiting_scope_lock', blockedByTaskIds: [revision.id] });

    const own = { taskId: revision.id, repoId: 'r1', paths: ['./docs/', 'src/other.ts'] };
    expect(of(plan({ ...input, locks: [own] }), revision)).toMatchObject({ type: 'start', lockPaths: ['src/'] });
    expect(of(plan({ ...input, locks: [{ ...own, paths: scope }] }), revision)).toMatchObject({ type: 'start', lockPaths: [] });
    const held = { taskId: 'another', repoId: 'r1', paths: other.scope };
    expect(of(plan({ ...input, locks: [own, held] }), revision)).toMatchObject({ type: 'explain', reason: expect.stringContaining(held.taskId) });
  });

  it('respects a writer already running without an exclusive lock when sharing is disabled', () => {
    const writer = task({ state: 'implementing', scope: ['src/'] });
    const next = task({ scope: ['src/app.ts'] });
    const input = { tasks: [writer, next], activeRuns: [run({ taskId: writer.id })] };
    expect(of(plan({ ...input, globalPolicy: turns }), next)).toMatchObject({ type: 'move', to: 'waiting_scope_lock', blockedByTaskIds: [writer.id] });
    expect(of(plan({ ...input, globalPolicy: roomy }), next)).toMatchObject({ type: 'start', lockPaths: [] });
  });

  it('treats "*" as a lock on the whole repository, but only that repository', () => {
    const wide = task({ scope: ['*'] });
    const narrow = task({ scope: ['docs/readme.md'] });
    const elsewhere = task({ repoId: 'r2', scope: ['docs/readme.md'] });
    const decisions = plan({ tasks: [wide, narrow, elsewhere], repos: [repo(), repo({ id: 'r2', name: 'site' })], globalPolicy: turns });
    expect(of(decisions, wide)).toMatchObject({ type: 'start', lockPaths: ['*'] });
    expect(of(decisions, narrow)).toMatchObject({ type: 'move', to: 'waiting_scope_lock', blockedByTaskIds: [wide.id] });
    expect(of(decisions, elsewhere)?.type).toBe('start');

    const late = task({ scope: ['*'] });
    const lock = [{ taskId: 'someone', repoId: 'r1', paths: ['src/tiny.ts'] }];
    expect(of(plan({ tasks: [late], locks: lock, globalPolicy: turns }), late)).toMatchObject({ type: 'move', to: 'waiting_scope_lock', blockedByTaskIds: ['someone'] });
  });

  it('never locks for a read-only pull request review', () => {
    const pr = task({ kind: 'pr_review', scope: ['src/canvas/'] });
    const locks = [{ taskId: 'someone', repoId: 'r1', paths: ['*'] }];
    expect(of(plan({ tasks: [pr], locks }), pr)).toMatchObject({ type: 'start', role: 'validate', lockPaths: [] });
  });
});

describe('planDispatch: dependencies', () => {
  it('parks a triaged task behind an unfinished dependency and queues one without', () => {
    const dep = task({ state: 'implementing' });
    const blocked = task({ state: 'triaged', dependsOn: [dep.id] });
    const free = task({ state: 'triaged' });
    const decisions = plan({ tasks: [dep, blocked, free], activeRuns: [run({ taskId: dep.id })] });
    expect(of(decisions, blocked)).toEqual({
      type: 'move', taskId: blocked.id, to: 'waiting_dependency', blockedByTaskIds: [dep.id],
      reason: `Waiting for #${dep.number} "${dep.title}" to complete`,
    });
    expect(of(decisions, free)).toMatchObject({ type: 'move', to: 'queued' });
  });

  it('unblocks when the dependency completes or no longer exists', () => {
    const done = task({ state: 'completed' });
    const pending = task({ state: 'ready_for_merge' });
    const a = task({ state: 'waiting_dependency', dependsOn: [done.id] });
    const b = task({ state: 'waiting_dependency', dependsOn: ['deleted'] });
    const c = task({ state: 'waiting_dependency', dependsOn: [done.id, pending.id], stateReason: `Waiting for #${pending.number} "${pending.title}" to complete` });
    const decisions = plan({ tasks: [done, pending, a, b, c] });
    expect(of(decisions, a)).toMatchObject({ type: 'move', to: 'queued' });
    expect(of(decisions, b)).toMatchObject({ type: 'move', to: 'queued' });
    expect(of(decisions, c)).toBeUndefined();
  });

  it('says so when what it waits for is blocked, also once it is already waiting', () => {
    const dep = task({ state: 'blocked' });
    const fresh = task({ state: 'triaged', dependsOn: [dep.id] });
    const waiting = task({ state: 'waiting_dependency', dependsOn: [dep.id], stateReason: `Waiting for #${dep.number} "${dep.title}" to complete` });
    const reason = `Waiting for #${dep.number} "${dep.title}" to complete — #${dep.number} is blocked and needs you first`;
    const decisions = plan({ tasks: [dep, fresh, waiting] });
    expect(of(decisions, fresh)).toEqual({ type: 'move', taskId: fresh.id, to: 'waiting_dependency', blockedByTaskIds: [dep.id], reason });
    expect(of(decisions, waiting)).toEqual({ type: 'explain', taskId: waiting.id, reason });
  });

  it('says so when what it waits for was set aside or waits for its reporter, and starts nothing for those', () => {
    const aside = task({ state: 'set_aside' });
    const asked = task({ state: 'waiting_reporter' });
    const fresh = task({ state: 'triaged', dependsOn: [aside.id, asked.id] });
    const decisions = plan({ tasks: [aside, asked, fresh] });
    expect(of(decisions, fresh)).toMatchObject({ type: 'move', to: 'waiting_dependency', reason: expect.stringMatching(new RegExp(`— #${aside.number}, #${asked.number} wait for an answer on the issue or a retry$`)) });
    expect(of(decisions, aside)).toBeUndefined();
    expect(of(decisions, asked)).toBeUndefined();
  });

  it.each(['cancelled', 'closed', 'superseded', 'failed'] as const)('blocks when a dependency ended %s', (state) => {
    const dep = task({ state });
    const t = task({ state: 'waiting_dependency', dependsOn: [dep.id] });
    expect(of(plan({ tasks: [dep, t] }), t)).toEqual({
      type: 'move', taskId: t.id, to: 'blocked', blockedByTaskIds: [dep.id],
      reason: `Dependency did not complete: #${dep.number} "${dep.title}" (${state})`,
    });
  });
});

describe('planDispatch: ordering', () => {
  const order = (decisions: SchedulerDecision[]) => decisions.map((d) => d.taskId);

  it('reviews community pull requests before issue work of the same priority', () => {
    const issue = task();
    const pr = task({ kind: 'pr_review' });
    const urgent = task({ priority: 0 });
    expect(order(plan({ tasks: [issue, pr, urgent], globalPolicy: roomy }))).toEqual([urgent.id, pr.id, issue.id]);
    const fifo = policy({ concurrency: { global: 8, perRepo: 8 }, eligibility: { prioritizeCommunityPrs: false } });
    expect(order(plan({ tasks: [issue, pr, urgent], globalPolicy: fifo }))).toEqual([urgent.id, issue.id, pr.id]);
  });

  it('breaks ties by repository priority, then age', () => {
    const old = task({ repoId: 'r2' });
    const young = task({ repoId: 'r2' });
    const preferred = task();
    const repos = [repo({ priority: 1 }), repo({ id: 'r2', name: 'site', priority: 2 })];
    expect(order(plan({ tasks: [young, old, preferred], repos, globalPolicy: roomy }))).toEqual([preferred.id, old.id, young.id]);
  });

  it('finishes started work before queued work when slots are scarce', () => {
    const queued = task({ priority: 0 });
    const crashed = task({ state: 'implementing', priority: 3 });
    const one = policy({ concurrency: { global: 1 } });
    const decisions = plan({ tasks: [queued, crashed], globalPolicy: one, locks: [{ taskId: crashed.id, repoId: 'r1', paths: crashed.scope }] });
    expect(of(decisions, crashed)).toMatchObject({ type: 'start', stage: 'implementing', role: 'implement', lockPaths: [] });
    expect(of(decisions, queued)?.type).toBe('explain');
  });

  it('skips a queued task until its retry time', () => {
    const t = task();
    expect(plan({ tasks: [t], taskNotBefore: { [t.id]: NOW + 1 } })).toEqual([]);
    expect(starts(plan({ tasks: [t], taskNotBefore: { [t.id]: NOW } }))).toHaveLength(1);
  });
});

describe('writer fairness', () => {
  const repos = [repo({ priority: 1 }), repo({ id: 'r2' })];
  const pool = { repos, globalPolicy: policy({ concurrency: { global: 16, perRepo: 12 } }), buildCapacity: 6 };
  const batch = (repoId: string, state: Task['state'] = 'implementing', size = 12) => Array.from({ length: size }, () => task({ repoId, state }));
  const granted = (input: Partial<SchedulerInput>) => starts(plan({ ...pool, ...input })).map(d => d.taskId);

  it('shares nine slots 6:3 even with a constant revision backlog in the higher priority repo', () => {
    const a = batch('r1', 'revising');
    const b = batch('r2');
    const ids = granted({ tasks: [...a, ...b] });
    expect(ids).toHaveLength(9);
    expect(b.filter(t => ids.includes(t.id))).toHaveLength(3);
    const activeRuns = Array.from({ length: 8 }, () => run({ stage: 'revising' }));
    expect(granted({ tasks: [...a, ...b], activeRuns })).toEqual([b[0]!.id]);
  });

  it('adapts automatically to a new repo and lends spare slots without waiting on locks or retries', () => {
    const next = repo({ id: 'new' });
    const a = batch('r1');
    const b = batch('r2');
    const c = batch(next.id);
    const all = { repos: [...repos, next], tasks: [...a, ...b, ...c] };
    const ids = granted(all);
    expect([a, b, c].map(q => q.filter(t => ids.includes(t.id)).length)).toEqual([5, 2, 2]);
    const blocked = b.map(t => ({ ...t, scope: ['package.json'] }));
    const spare = granted({
      ...all, tasks: [...a, ...blocked, ...c],
      locks: [{ taskId: 'busy', repoId: 'r2', paths: ['package.json'] }],
      taskNotBefore: Object.fromEntries(c.map(t => [t.id, NOW + MIN])),
    });
    expect(spare).toEqual(a.slice(0, 9).map(t => t.id));
  });

  it('rotates empty pools across passes when there are more repositories than slots', () => {
    const a = task();
    const b = task({ repoId: 'r2' });
    const input = { tasks: [a, b], globalPolicy: policy({ concurrency: { global: 1 } }) };
    expect(granted(input)).toEqual([a.id]);
    expect(granted({ ...input, writerHistory: new Map([['r1', { lastStart: NOW, streak: 0 }]]) })).toEqual([b.id]);
  });

  it('leaves room for changes, gives unused turns back, and counts existing revisions', () => {
    const fixes = batch('r1', 'revising');
    const fresh = batch('r1', 'queued');
    const tasks = [...fixes, ...fresh];
    const ids = granted({ tasks });
    expect(fresh.filter(t => ids.includes(t.id))).toHaveLength(3);
    expect(granted({ tasks: fixes })).toHaveLength(pool.buildCapacity);
    const activeRuns = Array.from({ length: 8 }, () => run({ stage: 'revising' }));
    expect(granted({ tasks, activeRuns })).toEqual([fresh[0]!.id]);
    const writerHistory = new Map([['r1', { lastStart: NOW, streak: 2 }]]);
    expect(granted({ tasks, writerHistory })[0]).toBe(fresh[0]!.id);
  });

  it('ages a long wait past higher priority resumes without bypassing dependencies', () => {
    const old = task({ priority: 3 });
    const urgent = task({ state: 'implementing', priority: 0 });
    const tasks = [old, urgent];
    const waitingSince = new Map([[old.id, NOW - 125 * MIN]]);
    expect(granted({ tasks })[0]).toBe(urgent.id);
    expect(granted({ tasks, waitingSince })[0]).toBe(old.id);
    expect(granted({ tasks: [{ ...old, dependsOn: [urgent.id] }, urgent], waitingSince })).toEqual([urgent.id]);
  });

  it('allows two extra gated writers under low load while preserving review and provider limits', () => {
    const tasks = batch('r1');
    expect(granted({ tasks, extraWriters: 2 })).toHaveLength(11);
    const globalPolicy = policy({ concurrency: { global: 16, perRepo: 12 }, models: { implement: { provider: 'codex', model: 'default' } } });
    expect(granted({ tasks, globalPolicy, extraWriters: 2 })).toHaveLength(pool.buildCapacity);
    expect(granted({ tasks, extraWriters: 2, globalPolicy: policy({ concurrency: { global: 16, perRepo: 12, perProvider: { claude: 4 } } }) })).toHaveLength(4);
  });
});

describe('planDispatch: stages and models', () => {
  it('triages discovered issues and takes pull request scope from the diff', () => {
    const issue = task({ state: 'discovered' });
    const pr = task({ state: 'discovered', kind: 'pr_review' });
    const decisions = plan({ tasks: [issue, pr] });
    expect(of(decisions, issue)).toEqual({ type: 'start', taskId: issue.id, stage: 'discovered', role: 'triage', ...DEFAULT_POLICY.models.triage, lockPaths: [] });
    expect(of(decisions, pr)).toEqual({ type: 'move', taskId: pr.id, to: 'triaged', reason: "Scope taken from the pull request's changed files" });
  });

  it('re-dispatches every active stage that has no run after a crash', () => {
    const stages = (['planning', 'implementing', 'revising', 'validating', 'reviewing'] as const).map((state) => task({ state }));
    const decisions = plan({ tasks: stages, globalPolicy: roomy });
    expect(decisions.map((d) => d.type === 'start' && [d.stage, d.role, d.provider, d.lockPaths.length])).toEqual([
      ['reviewing', 'review', 'codex', 0],
      ['revising', 'implement', 'codex', 0],
      ['planning', 'implement', 'claude', 0],
      ['implementing', 'implement', 'claude', 0],
      ['validating', 'validate', 'none', 0],
    ]);
    expect(decisions[0]).toMatchObject({ model: 'gpt-6.2-sol', reasoningEffort: 'medium' });
    expect(decisions[1]).toMatchObject({ model: 'gpt-6.2-astra', reasoningEffort: 'medium' });
  });

  it('limits writers to available build capacity and starts queued reviews and revisions first', () => {
    const cap = policy({ concurrency: { global: 16, perRepo: 12, builds: 6 } });
    const writers = Array.from({ length: 16 }, () => task({ state: 'implementing' }));
    const revision = task({ state: 'revising' });
    const decisions = plan({ globalPolicy: cap, buildCapacity: 4, tasks: [...writers, revision] });
    expect(starts(decisions)).toHaveLength(6);
    expect(starts(decisions)[0]?.taskId).toBe(revision.id);
    expect(of(decisions, writers[5]!)).toMatchObject({ type: 'explain', reason: expect.stringContaining('build capacity') });
    expect(starts(plan({ globalPolicy: cap, buildCapacity: 6, tasks: writers }))).toHaveLength(9);
  });

  it('keeps two global slots and one repository slot available for reviews in large live pools', () => {
    const cap = policy({ concurrency: { global: 16, perRepo: 12 } });
    const activeRuns = Array.from({ length: 14 }, (_, i) => run({ repoId: i < 11 ? 'r1' : 'r2', role: 'triage' }));
    const waiting = task({ state: 'discovered' });
    const input = { globalPolicy: cap, buildCapacity: 4, activeRuns };
    expect(of(plan({ ...input, tasks: [waiting] }), waiting)).toMatchObject({ type: 'explain', reason: expect.stringContaining('two review slots') });
    expect(starts(plan({ ...input, tasks: [task({ state: 'reviewing' })] }))).toHaveLength(1);
    expect(of(plan({ ...input, activeRuns: activeRuns.slice(0, 11), tasks: [waiting] }), waiting)).toMatchObject({ type: 'explain', reason: expect.stringContaining('repository review slot') });
    expect(starts(plan({ ...input, tasks: [waiting], runNow: [waiting.id] }))).toHaveLength(1);
  });

  it('leaves a task with a run in flight alone', () => {
    const t = task({ state: 'implementing', attempts: 99, usage: { ...ZERO_USAGE, costUsd: 99 } });
    expect(plan({ tasks: [t], activeRuns: [run({ taskId: t.id })] })).toEqual([]);
  });

  it('escalates models for large tasks only when the policy allows it', () => {
    const impl = task({ complexity: 'large' });
    const review = task({ state: 'reviewing', complexity: 'large' });
    const base = plan({ tasks: [impl, review], globalPolicy: policy({ models: { allowComplexEscalation: false }, review: { escalateComplexReview: false } }) });
    expect(of(base, impl)).toMatchObject({ model: DEFAULT_POLICY.models.implement.model });
    expect(of(base, review)).toMatchObject({ reasoningEffort: 'medium' });
    const escalating = policy({ models: { allowComplexEscalation: true }, review: { escalateComplexReview: true } });
    const escalated = plan({ tasks: [impl, review], policies: { r1: escalating } });
    expect(of(escalated, impl)).toMatchObject({ model: DEFAULT_POLICY.models.implementComplex.model });
    expect(of(escalated, review)).toMatchObject({ reasoningEffort: 'high' });
  });
});

describe('planDispatch: budgets, retries and backoff', () => {
  it('stops AI starts at the daily budget but still runs validation', () => {
    const issue = task();
    const pr = task({ kind: 'pr_review' });
    const decisions = plan({ tasks: [issue, pr], spend: { todayUsd: 25, monthUsd: 25 } });
    expect(of(decisions, issue)).toEqual({ type: 'explain', taskId: issue.id, reason: 'Daily budget reached ($25.00 of $25.00)' });
    expect(of(decisions, pr)).toMatchObject({ type: 'start', role: 'validate' });
  });

  it('stops AI starts at the monthly budget', () => {
    const t = task({ state: 'reviewing' });
    expect(plan({ tasks: [t], spend: { todayUsd: 1, monthUsd: 300.5 } })).toEqual([{ type: 'explain', taskId: t.id, reason: 'Monthly budget reached ($300.50 of $300.00)' }]);
  });

  it('parks a task that reached its own budget', () => {
    const t = task({ usage: { ...ZERO_USAGE, costUsd: 5 } });
    const cheap = task({ repoId: 'r2', usage: { ...ZERO_USAGE, costUsd: 1 } });
    const decisions = plan({ tasks: [t, cheap], repos: [repo(), repo({ id: 'r2' })], policies: { r2: policy({ budgets: { perTaskUsd: 1 } }) } });
    expect(of(decisions, t)).toEqual({ type: 'move', taskId: t.id, to: 'blocked', reason: 'Task budget reached ($5.00 of $5.00)' });
    expect(of(decisions, cheap)).toMatchObject({ type: 'move', to: 'blocked' });
  });

  it('fails a task that used up its attempts', () => {
    const t = task({ state: 'implementing', attempts: 3 });
    expect(plan({ tasks: [t] })).toEqual([{ type: 'move', taskId: t.id, to: 'failed', reason: 'Gave up after 3 of 3 dispatch attempts' }]);
  });

  it('holds back only the rate-limited provider', () => {
    const review = task({ state: 'reviewing' });
    const issue = task();
    const decisions = plan({ tasks: [review, issue], providerBackoffUntil: { codex: NOW + 4 * MIN - 5 } });
    expect(of(decisions, review)).toEqual({ type: 'explain', taskId: review.id, reason: 'codex is rate limited for another 4 min' });
    expect(of(decisions, issue)).toMatchObject({ type: 'start', provider: 'claude' });
  });

  it('sends work to the secondary while its own provider is out, and nowhere when both are', () => {
    const backup = policy({ models: { secondary: { provider: 'codex', model: 'gpt-x' } } });
    const issue = task();
    const out = { claude: NOW + 4 * MIN };
    expect(of(plan({ tasks: [issue], globalPolicy: backup, providerBackoffUntil: out }), issue)).toMatchObject({ type: 'start', provider: 'codex', model: 'gpt-x' });
    expect(of(plan({ tasks: [issue], globalPolicy: backup, providerBackoffUntil: { ...out, codex: NOW + MIN } }), issue)).toMatchObject({ type: 'explain', reason: 'claude is rate limited for another 4 min' });
    expect(of(plan({ tasks: [issue], globalPolicy: backup }), issue)).toMatchObject({ type: 'start', provider: 'claude' });
    expect(of(plan({ tasks: [issue], providerBackoffUntil: out }), issue)).toMatchObject({ type: 'explain' });
    const limited = task({ state: 'rate_limited' });
    expect(plan({ tasks: [limited], globalPolicy: backup, providerBackoffUntil: out })).toEqual([{ type: 'move', taskId: limited.id, to: 'queued', reason: 'Continuing on codex' }]);
  });

  it('re-queues a rate-limited task once provider and task backoff have passed', () => {
    const t = task({ state: 'rate_limited' });
    expect(plan({ tasks: [t], providerBackoffUntil: { claude: NOW + 1 } })).toEqual([]);
    expect(plan({ tasks: [t], taskNotBefore: { [t.id]: NOW + 1 } })).toEqual([]);
    expect(plan({ tasks: [t], providerBackoffUntil: { claude: NOW, codex: NOW + MIN }, taskNotBefore: { [t.id]: NOW } })).toEqual([
      { type: 'move', taskId: t.id, to: 'queued', reason: 'Rate limit window has passed' },
    ]);
  });
});

describe('planDispatch: invariants', () => {
  it('never starts work in a disabled or unknown repository', () => {
    const [a, b, c] = [task({ repoId: 'off' }), task({ repoId: 'ghost', state: 'triaged' }), task({ repoId: 'off', stateReason: 'Repository is disabled' })];
    const decisions = plan({ tasks: [a, b, c], repos: [repo({ id: 'off', enabled: false })] });
    expect(decisions).toEqual([
      { type: 'explain', taskId: a.id, reason: 'Repository is disabled' },
      { type: 'explain', taskId: b.id, reason: 'Repository is disabled' },
    ]);
  });

  it('starts nothing for a task nobody started, where the user picks the work', () => {
    const [found, pr, started, elsewhere] = [task({ state: 'discovered' }), task({ kind: 'pr_review', state: 'discovered' }), task({ startedAt: '2026-01-01T00:00:00Z' }), task({ repoId: 'auto', state: 'discovered' })];
    const decisions = plan({ tasks: [found, pr, started, elsewhere], repos: [repo({ autoStart: false }), repo({ id: 'auto' })], globalPolicy: roomy });
    // not even triage, or the free step that takes a pull request's scope from its files
    expect([of(decisions, found), of(decisions, pr)]).toEqual([found, pr].map((t) => ({ type: 'explain', taskId: t.id, reason: 'Waiting for you to start it' })));
    expect(starts(decisions).map((d) => d.taskId).sort()).toEqual([started.id, elsewhere.id].sort());
  });

  it('does not repeat an explanation the task already carries', () => {
    const t = task({ stateReason: 'Waiting for a free agent slot (2 of 2 in use)' });
    expect(plan({ tasks: [t], activeRuns: [run(), run()] })).toEqual([]);
  });

  it('ignores states owned by humans, GitHub or a finished lifecycle', () => {
    const states = ['draft_pr', 'waiting_ci', 'ready_for_merge', 'changes_requested', 'paused', 'blocked', 'failed', 'completed', 'cancelled', 'superseded', 'closed'] as const;
    expect(plan({ tasks: states.map((state) => task({ state, attempts: 99, usage: { ...ZERO_USAGE, costUsd: 99 } })) })).toEqual([]);
  });

  it('emits at most one decision per task, only legal moves, and never over-commits slots', () => {
    const done = task({ state: 'completed' });
    const dead = task({ state: 'cancelled' });
    const running = task({ state: 'implementing', scope: ['src/'] });
    const tasks = [
      done, dead, running,
      task({ state: 'discovered' }), task({ state: 'discovered', kind: 'pr_review' }),
      task({ state: 'triaged', dependsOn: [running.id] }), task({ state: 'triaged', dependsOn: [dead.id] }),
      task({ state: 'waiting_dependency', dependsOn: [done.id] }), task({ state: 'waiting_scope_lock', scope: ['src/a.ts'] }),
      task({ state: 'rate_limited' }), task({ state: 'reviewing' }), task({ state: 'validating' }), task({ state: 'revising', attempts: 3 }),
      task({ scope: ['src/b.ts'] }), task({ scope: ['lib/'] }), task({ scope: ['lib/x.ts'] }), task({ kind: 'pr_review' }), task({ kind: 'pr_review' }),
      task({ usage: { ...ZERO_USAGE, costUsd: 9 } }), task({ state: 'paused' }), task({ state: 'blocked' }),
    ];
    const byId = new Map(tasks.map((t) => [t.id, t]));
    const decisions = plan({
      tasks,
      activeRuns: [run({ taskId: running.id })],
      locks: [{ taskId: running.id, repoId: 'r1', paths: running.scope }],
      globalPolicy: policy({ concurrency: { global: 3, perRepo: 3 } }),
    });
    expect(new Set(decisions.map((d) => d.taskId)).size).toBe(decisions.length);
    expect(decisions.some((d) => d.taskId === running.id)).toBe(false);
    for (const d of decisions) if (d.type === 'move') expect(canTransition(byId.get(d.taskId)!.state, d.to)).toBe(true);
    const started = starts(decisions);
    expect(started.filter((d) => d.role !== 'validate')).toHaveLength(2);
    expect(started.filter((d) => d.role === 'validate')).toHaveLength(1);
  });
});

describe('planDispatch: review findings', () => {
  it('M6: triages a queued issue that has no scope before anything else, where it stands', () => {
    const untriaged = task({ scope: [] });
    const locks = [{ taskId: 'someone', repoId: 'r1', paths: ['*'] }];
    expect(of(plan({ tasks: [untriaged], locks }), untriaged)).toEqual({ type: 'start', taskId: untriaged.id, stage: 'queued', role: 'triage', ...DEFAULT_POLICY.models.triage, lockPaths: [] });
    // a pull request review has no scope by design
    const pr = task({ kind: 'pr_review', scope: [] });
    expect(of(plan({ tasks: [pr] }), pr)).toMatchObject({ type: 'start', role: 'validate' });
  });

  it('M6: checks the dependencies of a queued task, which a task triaged in the queue only has from then on', () => {
    const dep = task({ state: 'implementing' });
    const dead = task({ state: 'cancelled' });
    const waits = task({ dependsOn: [dep.id] });
    const stuck = task({ dependsOn: [dead.id] });
    const decisions = plan({ tasks: [dep, dead, waits, stuck], activeRuns: [run({ taskId: dep.id })] });
    expect(of(decisions, waits)).toMatchObject({ type: 'move', to: 'waiting_dependency', blockedByTaskIds: [dep.id] });
    expect(of(decisions, stuck)).toMatchObject({ type: 'move', to: 'blocked', blockedByTaskIds: [dead.id] });
  });

  it('breaks a mutual scope wait: the lower-priority, then newer, task is set aside and names both', () => {
    const waiting = (over: Partial<Task>) => task({ state: 'waiting_scope_lock', headSha: 'abc', ...over });
    const cases: Array<[Task, Task]> = [
      // [loser, winner]
      [waiting({ scope: ['src/a/', 'src/b/'], priority: 3 }), waiting({ scope: ['src/b/', 'src/a/'], priority: 1 })],
      [waiting({ scope: ['src/a/', 'src/b/'], createdAt: '2026-01-02T00:00:00.000Z' }), waiting({ scope: ['src/b/', 'src/a/'], createdAt: '2026-01-01T00:00:00.000Z' })],
    ];
    for (const [loser, winner] of cases) {
      // each holds the files it started with and waits for the other's
      const locks = [{ taskId: loser.id, repoId: 'r1', paths: ['src/a/'] }, { taskId: winner.id, repoId: 'r1', paths: ['src/b/'] }];
      for (const tasks of [[loser, winner], [winner, loser]]) {
        const decisions = plan({ tasks, locks, globalPolicy: turns });
        expect(decisions).toEqual([{
          type: 'move', taskId: loser.id, to: 'blocked', blockedByTaskIds: [winner.id],
          reason: `#${loser.number} "${loser.title}" and #${winner.number} "${winner.title}" each wait for files the other holds. This one was set aside so the other can finish: retry it afterwards`,
        }]);
      }
      // parked tasks hold no locks: the other one is free on the next pass
      expect(of(plan({ tasks: [{ ...loser, state: 'blocked' }, winner], locks: [locks[1]!] }), winner)).toMatchObject({ type: 'move', to: 'queued' });
    }
  });

  it('leaves a one-sided scope wait alone', () => {
    const holder = task({ state: 'waiting_scope_lock', scope: ['src/a/', 'src/c/'] });
    const waits = task({ state: 'waiting_scope_lock', scope: ['src/a/'] });
    const locks = [{ taskId: holder.id, repoId: 'r1', paths: ['src/a/'] }, { taskId: 'someone', repoId: 'r1', paths: ['src/c/'] }];
    expect(plan({ tasks: [holder, waits], locks, globalPolicy: turns })).toEqual([]);
  });
});
