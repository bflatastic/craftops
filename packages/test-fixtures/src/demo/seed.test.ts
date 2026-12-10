import { describe, expect, it } from 'vitest';
import { ACTIVE_STATES, AI_ROLES, ActivityEvent, Check, DEFAULT_POLICY, Finding, Repo, Run, TASK_STATES, Task, ZERO_USAGE, addUsage, awaitsStart, canTransition, isActive, isParked, isTerminal } from '@craftops/contracts';
import type { ChangedFile, TaskState } from '@craftops/contracts';
import { buildDemoSeed } from './seed';
import type { DemoWorkItem } from './types';

const NOW = Date.UTC(2026, 11, 5, 15, 30);
const seed = buildDemoSeed(NOW);
const { tasks, runs, events, checks, findings, repos, locks, workItems, artifacts, incoming } = seed;

const taskById = new Map(tasks.map((t) => [t.id, t]));
const runById = new Map(runs.map((r) => [r.id, r]));
const inState = (state: TaskState) => tasks.filter((t) => t.state === state);
const transitionsOf = (taskId: string) => events.filter((e) => e.taskId === taskId && e.type === 'task.transition');
const pathOf = (taskId: string) => ['discovered', ...transitionsOf(taskId).map((e) => e.data.to)] as TaskState[];
const isAi = (run: Run) => (AI_ROLES as readonly string[]).includes(run.role);
const STAGE_ROLE: Partial<Record<TaskState, Run['role']>> = { planning: 'implement', implementing: 'implement', revising: 'implement', validating: 'validate', reviewing: 'review' };
const utcDay = (iso: string) => iso.slice(0, 10);

/** Parses one unified diff into per-file line counts, failing on anything `git apply` would reject. */
function readDiff(diff: string): ChangedFile[] {
  return diff.split(/^(?=diff --git )/m).map((file) => {
    const lines = file.replace(/\n$/, '').split('\n');
    const path = /^diff --git a\/(\S+) b\/\1$/.exec(lines[0] ?? '')?.[1];
    const at = lines.findIndex((l) => l.startsWith('@@'));
    const hunk = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@/.exec(lines[at] ?? '');
    expect(path, lines[0]).toBeDefined();
    expect(hunk, `${path}: hunk header`).not.toBeNull();
    const added = lines[at - 2] === '--- /dev/null';
    expect(lines.slice(at - 2, at), path).toEqual([added ? '--- /dev/null' : `--- a/${path}`, `+++ b/${path}`]);
    const body = lines.slice(at + 1);
    expect(body.every((l) => /^[ +-]/.test(l)), `${path}: body lines`).toBe(true);
    const additions = body.filter((l) => l.startsWith('+')).length;
    const deletions = body.filter((l) => l.startsWith('-')).length;
    expect([body.length - additions, body.length - deletions], `${path}: hunk counts`).toEqual([Number(hunk![2]), Number(hunk![4])]);
    return { path: path!, status: added ? 'added' : 'modified', additions, deletions };
  });
}
const expectValidCode = (label: string, diff: string, changedFiles: ChangedFile[]) => {
  expect(readDiff(diff), label).toEqual(changedFiles);
  const length = diff.trimEnd().split('\n').length;
  expect(length, `${label}: diff length`).toBeGreaterThanOrEqual(10);
  expect(length, `${label}: diff length`).toBeLessThanOrEqual(60);
};

describe('buildDemoSeed', () => {
  it('is pure and deterministic, at any time of day', () => {
    expect(buildDemoSeed(NOW)).toEqual(seed);
    for (const now of [Date.UTC(2026, 0, 1, 0, 3), Date.UTC(2027, 2, 31, 23, 58)]) {
      const other = buildDemoSeed(now);
      expect(other.tasks.map((t) => [t.id, t.state])).toEqual(tasks.map((t) => [t.id, t.state]));
      const stamps = [...other.events.map((e) => e.ts), ...other.runs.flatMap((r) => [r.startedAt, r.heartbeatAt, r.endedAt ?? r.startedAt]), ...other.tasks.flatMap((t) => [t.createdAt, t.updatedAt])];
      expect(stamps.every((ts) => Date.parse(ts) <= now && new Date(Date.parse(ts)).toISOString() === ts)).toBe(true);
    }
  });

  it('contains only rows that satisfy the contract schemas', () => {
    const exact = <T>(schema: { parse(value: unknown): T }, rows: T[]) => rows.forEach((row) => expect(schema.parse(row)).toEqual(row));
    exact(Repo, repos);
    exact(Task, tasks);
    exact(Run, runs);
    exact(Check, checks);
    exact(Finding, findings);
    exact(ActivityEvent.omit({ seq: true }), events);
  });

  it('has the four repositories in their documented modes', () => {
    expect(repos.map((r) => [`${r.owner}/${r.name}`, r.enabled, r.mode, r.priority, r.health])).toEqual([
      ['artcraft-demo/figcraft', true, 'draft_pr', 1, 'ok'],
      ['artcraft-demo/photocraft', true, 'read_only', 2, 'ok'],
      ['artcraft-demo/vectorcraft', false, 'read_only', 2, 'unknown'],
      ['artcraft-demo/materialcraft', false, 'read_only', 3, 'unknown'],
    ]);
  });

  it('only references rows that exist, under unique ids', () => {
    const repoIds = new Set(repos.map((r) => r.id));
    for (const ids of [tasks, runs, checks, findings, events].map((rows) => rows.map((row) => row.id))) expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(tasks.map((t) => `${t.repoId}:${t.kind}:${t.number}`)).size).toBe(tasks.length);
    // issues and pull requests share one number sequence per repository on GitHub
    expect(new Set(workItems.map((w) => `${w.repoId}#${w.item.number}`)).size).toBe(workItems.length);

    const taskRefs = [...runs, ...checks, ...findings, ...locks].map((row) => row.taskId).concat(Object.keys(artifacts), tasks.flatMap((t) => t.dependsOn), events.flatMap((e) => e.taskId ?? []));
    expect(taskRefs.filter((id) => !taskById.has(id))).toEqual([]);
    const repoRefs = [...tasks, ...runs, ...locks, ...workItems].map((row) => row.repoId).concat(events.flatMap((e) => e.repoId ?? []), incoming.flatMap((step) => ('repoId' in step ? step.repoId : 'work' in step ? step.work.repoId : [])));
    expect(repoRefs.filter((id) => !repoIds.has(id))).toEqual([]);
    expect([...findings.map((f) => f.runId), ...events.flatMap((e) => e.runId ?? [])].filter((id) => !runById.has(id))).toEqual([]);
    for (const run of runs) expect(run.repoId).toBe(taskById.get(run.taskId)!.repoId);
    for (const e of events) if (e.taskId) expect(e.repoId).toBe(taskById.get(e.taskId)!.repoId);
  });

  it('shows every situation the board can be in', () => {
    const count = Object.fromEntries(TASK_STATES.map((s) => [s, inState(s).length]));
    expect(tasks.length).toBeGreaterThanOrEqual(22);
    expect(tasks.length).toBeLessThanOrEqual(33);
    expect(count).toMatchObject({ discovered: 4, implementing: 1, reviewing: 1, revising: 1, waiting_ci: 1, ready_for_merge: 3, changes_requested: 1, waiting_scope_lock: 1, waiting_dependency: 1, rate_limited: 1, blocked: 3, waiting_reporter: 1, set_aside: 1, failed: 1, paused: 1, completed: 4, superseded: 1, closed: 1, cancelled: 1 });
    expect(new Set(inState('queued').map((t) => t.priority)).size).toBeGreaterThanOrEqual(3);
    // one repository works by itself; in the other the found work waits to be picked, issues and a pull request alike
    const waiting = tasks.filter((t) => awaitsStart(t, repos.find((r) => r.id === t.repoId)));
    expect(waiting.map((t) => [t.repoId, t.kind, t.state])).toEqual([['repo_photocraft', 'issue', 'discovered'], ['repo_photocraft', 'issue', 'discovered'], ['repo_photocraft', 'pr_review', 'discovered']]);
    expect(new Set(tasks.map((t) => t.kind))).toEqual(new Set(['issue', 'pr_review']));

    // waiting, blocked, failed and paused tasks always say why, in plain language
    const needsReason: TaskState[] = ['queued', 'waiting_ci', 'waiting_scope_lock', 'waiting_dependency', 'rate_limited', 'blocked', 'waiting_reporter', 'set_aside', 'failed', 'paused', 'changes_requested', 'ready_for_merge', 'revising'];
    for (const t of tasks.filter((t) => needsReason.includes(t.state))) expect(t.stateReason, t.id).toMatch(/\w{3,} \w+/);
    expect(inState('blocked').map((t) => t.stateReason).sort()).toEqual([
      expect.stringMatching(/restricted path \.github\/workflows\/.+needs human review/),
      expect.stringMatching(/^Needs your approval: .+outside the scope/),
      expect.stringMatching(new RegExp(`^Revision limit reached.+after ${DEFAULT_POLICY.review.maxRevisions} revisions`)),
    ]);
    // what only the reporter can answer waits for them, and what is no work for an agent is set aside: neither asks for the user
    expect(inState('waiting_reporter')[0]!.stateReason).toMatch(/^Asked @mossfield on the issue/);
    expect(inState('set_aside')[0]).toMatchObject({ stateReason: expect.stringMatching(/^Triage: /), scope: [] });
    expect(inState('blocked').find((t) => t.stateReason?.startsWith('Revision limit'))?.revision).toBe(DEFAULT_POLICY.review.maxRevisions);
    expect(inState('failed')[0]).toMatchObject({ attempts: DEFAULT_POLICY.retries.maxAttempts, stateReason: expect.stringContaining('Gave up after 3 attempts') });
    expect(inState('paused')[0]).toMatchObject({ pausedFrom: 'queued' });
    expect(tasks.filter((t) => t.state !== 'paused').every((t) => t.pausedFrom === null)).toBe(true);
    expect(inState('rate_limited')[0]!.stateReason).toBe('Claude asked us to slow down — retrying in ~3 min');
    expect(inState('waiting_ci')[0]!.stateReason).toContain(checks.find((c) => c.status === 'pending' && c.required)!.name);

    const [holder] = inState('implementing');
    const [waiter] = inState('waiting_scope_lock');
    expect(waiter!.stateReason).toContain(`#${holder!.number} "${holder!.title}"`);
    expect(locks.find((l) => l.taskId === holder!.id)?.paths).toEqual(['src/canvas/']);
    expect(waiter!.scope).toEqual(['src/canvas/']);

    const [dependent] = inState('waiting_dependency');
    const dependency = taskById.get(dependent!.dependsOn[0]!)!;
    expect(dependent!.stateReason).toContain(`#${dependency.number} "${dependency.title}"`);
    expect(isTerminal(dependency.state)).toBe(false);

    const [revising] = inState('revising');
    expect(revising!.revision).toBe(1);
    expect(findings.filter((f) => f.taskId === revising!.id && f.status === 'open').map((f) => f.severity)).toContain('blocking');
    const [changes] = inState('changes_requested');
    expect(findings.filter((f) => f.taskId === changes!.id && f.status === 'open').map((f) => f.severity)).toEqual(['blocking', 'blocking', 'minor', 'nit']);

    const stale = tasks.filter((t) => t.kind === 'pr_review' && t.reviewedSha !== null && t.reviewedSha !== t.headSha);
    expect(stale.map((t) => [t.state, t.stateReason])).toEqual([['queued', 'New commits pushed — re-reviewing']]);
  });

  it('has exactly two running AI runs, each on a task in the matching active state', () => {
    const running = runs.filter((r) => r.status === 'running');
    expect(running.map((r) => [r.role, r.provider]).sort()).toEqual([['implement', 'claude'], ['review', 'codex']]);
    for (const run of running) {
      const task = taskById.get(run.taskId)!;
      expect(isAi(run) && STAGE_ROLE[task.state]).toBe(run.role);
      expect(run).toMatchObject({ endedAt: null, failureClass: null, usage: ZERO_USAGE });
      expect(run.lastActivity).toBeTruthy();
      expect(NOW - Date.parse(run.heartbeatAt)).toBeLessThan(DEFAULT_POLICY.retries.staleLeaseSeconds * 1000);
    }
    expect(runs.filter((r) => r.status !== 'running').every((r) => r.endedAt !== null && r.endedAt >= r.startedAt)).toBe(true);
    // the one active task without a run is deliberate: its revision waits for a free agent slot
    const idle = tasks.filter((t) => isActive(t.state) && !running.some((r) => r.taskId === t.id));
    expect(idle.map((t) => t.state)).toEqual(['revising']);
    expect(runs.map((r) => r.fencingToken)).toEqual(runs.map((_, i) => i + 1));
  });

  it('binds merge-ready bot PRs to evidence for exactly their head commit', () => {
    const botPrs = inState('ready_for_merge').filter((t) => t.kind === 'issue');
    expect(botPrs.length).toBeGreaterThanOrEqual(1);
    for (const t of [...botPrs, ...inState('waiting_ci'), ...inState('completed').filter((c) => c.kind === 'issue')]) {
      expect(t.headSha).toMatch(/^[0-9a-f]{40}$/);
      expect(t).toMatchObject({ validatedSha: t.headSha, reviewedSha: t.headSha, reviewVerdict: 'approve', prNumber: expect.any(Number), prUrl: expect.stringContaining(`/pull/${t.prNumber}`) });
      const pr = workItems.find((w) => w.repoId === t.repoId && w.item.number === t.prNumber)!;
      expect(pr.item.pr).toMatchObject({ headRef: t.branch, headSha: t.headSha, linkedIssues: [t.number], isFork: false });
    }
    for (const t of botPrs) {
      const required = checks.filter((c) => c.taskId === t.id && c.sha === t.headSha && c.required);
      expect(new Set(required.map((c) => c.source))).toEqual(new Set(['local', 'ci']));
      expect(required.every((c) => c.status === 'passed')).toBe(true);
      expect(findings.filter((f) => f.taskId === t.id && f.status === 'open' && (f.severity === 'blocking' || f.severity === 'major'))).toEqual([]);
    }
    const communityReady = inState('ready_for_merge').filter((t) => t.kind === 'pr_review');
    expect(communityReady.length).toBeGreaterThanOrEqual(1);
    for (const t of communityReady) expect(t).toMatchObject({ reviewVerdict: 'approve', reviewedSha: t.headSha, prNumber: null });
  });

  it('scopes, branches and locks follow the kind and progress of each task', () => {
    for (const t of tasks) {
      const path = pathOf(t.id);
      if (t.kind === 'pr_review') {
        expect(t).toMatchObject({ contributorOwned: true, scope: [] });
        continue;
      }
      expect(t.contributorOwned).toBe(false);
      expect(t.scope.length > 0, `${t.id}: scope`).toBe(path.includes('triaged'));
      expect(t.branch?.startsWith('agent/') ?? false, `${t.id}: branch`).toBe(path.includes('implementing'));
      // claimed at planning; released when the task leaves the pipeline (same rule as the store)
      const claimed = path.reduce((held, state) => state === 'planning' || (held && !(isTerminal(state) || isParked(state))), false);
      expect(locks.filter((l) => l.taskId === t.id), t.id).toEqual(claimed ? [{ taskId: t.id, repoId: t.repoId, paths: t.scope }] : []);
    }
    expect(locks.length).toBeGreaterThanOrEqual(5);
    // two holders can never reserve overlapping files
    const held = locks.flatMap((l) => l.paths.map((p) => `${l.repoId}:${p}`));
    expect(held.filter((a) => held.some((b) => a !== b && (a.startsWith(b) || b.startsWith(a))))).toEqual([]);
  });

  it('gives every task a legal, chronological transition path ending in its state', () => {
    for (const t of tasks) {
      const steps = transitionsOf(t.id);
      const path = pathOf(t.id);
      path.slice(1).forEach((to, i) => {
        const step = steps[i]!;
        expect(canTransition(path[i]!, to), `${t.id}: ${path[i]} → ${to}`).toBe(true);
        expect(step.data).toMatchObject({ from: path[i], to });
        expect(step.message).toBe(`#${t.number} ${path[i]} → ${to}${step.data.reason ? `: ${step.data.reason}` : ''}`);
        expect(step.level).toBe(to === 'failed' ? 'error' : to === 'blocked' ? 'warn' : 'info');
        expect(step.actor.kind).toBe(to === 'paused' || to === 'cancelled' ? 'user' : to === 'completed' || to === 'closed' ? 'github' : step.actor.kind);
      });
      expect(path.at(-1), t.id).toBe(t.state);
      expect(steps.at(-1)?.data.reason ?? null, t.id).toBe(steps.length && t.stateReason !== 'Waiting for a free agent slot (2 of 2 in use)' ? t.stateReason : (steps.at(-1)?.data.reason ?? null));
      const stamps = events.filter((e) => e.taskId === t.id).map((e) => e.ts);
      expect(stamps).toEqual([...new Set(stamps)].sort());
      expect(t.createdAt <= stamps[0]! && stamps.at(-1) === t.updatedAt, t.id).toBe(true);
    }
    expect(events.map((e) => e.ts)).toEqual(events.map((e) => e.ts).sort());
  });

  it('accounts usage per task and keeps daily spend under the cap, with one day near it', () => {
    for (const t of tasks) {
      const sum = runs.filter((r) => r.taskId === t.id).reduce((total, r) => addUsage(total, r.usage), ZERO_USAGE);
      expect(t.usage, t.id).toEqual(sum);
      expect(sum.costUsd, t.id).toBeLessThan(DEFAULT_POLICY.budgets.perTaskUsd);
    }
    for (const run of runs) {
      const cost = run.usage.costUsd;
      if (run.role === 'validate') expect(run).toMatchObject({ provider: 'none', model: null, usage: ZERO_USAGE });
      if (run.role === 'triage') expect(cost > 0 && cost < 0.1 && run.model === 'claude-haiku-5-5').toBe(true);
      if (run.role === 'review') expect(run).toMatchObject({ provider: 'codex', model: 'default' });
      if (run.role === 'review' && run.status === 'succeeded') expect(cost >= 0.1 && cost <= 0.8 && run.usage.estimated).toBe(true);
      if (run.role === 'implement' && run.status === 'succeeded') expect(cost >= 0.2 && cost <= 2.5 && run.provider === 'claude').toBe(true);
      if (run.usage.costUsd > 0) expect(run.usage.inputTokens > 0 && run.usage.outputTokens > 0).toBe(true);
    }
    expect(runs.filter((r) => r.model === 'claude-opus-5-5')).toHaveLength(1);
    expect(new Set(runs.map((r) => r.failureClass))).toEqual(new Set([null, 'rate_limit', 'timeout', 'provider_error', 'cancelled']));

    const { dailyUsd, alertAtFraction } = DEFAULT_POLICY.budgets;
    const byDay = new Map<string, number>();
    for (const run of runs) if (run.endedAt) byDay.set(utcDay(run.endedAt), (byDay.get(utcDay(run.endedAt)) ?? 0) + run.usage.costUsd);
    const totals = [...byDay.values()];
    expect(Math.max(...totals)).toBeLessThan(dailyUsd);
    expect(totals.filter((usd) => usd >= dailyUsd * alertAtFraction)).toHaveLength(1);
    const today = byDay.get(utcDay(new Date(NOW).toISOString())) ?? 0;
    expect(today).toBeGreaterThan(2);
    expect(today).toBeLessThan(8);
    expect(Date.parse(runs[0]!.startedAt)).toBeLessThan(NOW - 12 * 86_400_000);

    const alerts = events.filter((e) => e.type === 'budget.alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.data.spentUsd).toBeGreaterThanOrEqual(dailyUsd * alertAtFraction);
    expect(byDay.get(utcDay(alerts[0]!.ts))).toBeGreaterThanOrEqual(alerts[0]!.data.spentUsd as number);
  });

  it('ties findings and checks to the run and commit they apply to', () => {
    for (const f of findings) {
      const run = runById.get(f.runId)!;
      expect(run).toMatchObject({ taskId: f.taskId, role: 'review', status: 'succeeded', sha: f.sha });
      expect(f.file && f.line && f.rationale.length > 30, f.id).toBeTruthy();
      // only the latest review's findings stay open
      const latest = runs.filter((r) => r.taskId === f.taskId && r.role === 'review' && r.status === 'succeeded').at(-1)!;
      expect(f.status, f.id).toBe(run.id === latest.id ? 'open' : 'addressed');
    }
    for (const c of checks) {
      const task = taskById.get(c.taskId)!;
      expect(runs.some((r) => r.taskId === c.taskId && r.sha === c.sha), c.id).toBe(true);
      expect(c.finishedAt === null, c.id).toBe(c.status === 'pending');
      if (c.sha === task.headSha && c.source === 'local') expect(task.validatedSha).toBe(c.sha);
    }
    for (const t of tasks) {
      if (t.validatedSha) expect(checks.some((c) => c.taskId === t.id && c.sha === t.validatedSha), t.id).toBe(true);
      if (t.reviewVerdict === 'request_changes') expect(findings.some((f) => f.taskId === t.id && f.sha === t.reviewedSha), t.id).toBe(true);
    }
  });

  it('mirrors every task on the GitHub side, with a real diff wherever there is code', () => {
    const itemOf = (repoId: string, number: number) => workItems.find((w) => w.repoId === repoId && w.item.number === number);
    for (const t of tasks) {
      const work = itemOf(t.repoId, t.number)!;
      expect(work.item, t.id).toMatchObject({ kind: t.kind === 'issue' ? 'issue' : 'pull_request', number: t.number, title: t.title, labels: t.labels, author: t.author, url: t.url });
      expect(work.item.state, t.id).toBe(t.state === 'completed' || t.state === 'closed' ? 'closed' : 'open');
      expect(work.item.body.length).toBeGreaterThan(30);
      if (t.kind === 'pr_review') expect(work.item.pr).toMatchObject({ headSha: t.headSha, headRef: t.branch, baseSha: t.baseSha, isFork: true });
      else expect(work.item.pr).toBeNull();

      const artifact = artifacts[t.id];
      if (t.headSha) {
        expect(artifact?.diff, t.id).toBe(work.diff);
        expect(artifact?.changedFiles, t.id).toEqual(work.changedFiles);
      } else expect(artifact?.diff ?? null, t.id).toBeNull();
      if (t.kind === 'issue' && t.scope.length && work.diff) {
        const inScope = (path: string) => t.scope.some((prefix) => path.startsWith(prefix)) || DEFAULT_POLICY.paths.restricted.some((p) => path.startsWith(p));
        expect(work.changedFiles.filter((f) => !inScope(f.path)), t.id).toEqual([]);
      }
    }
    const withCode: Array<Pick<DemoWorkItem, 'diff' | 'changedFiles'> & { label: string }> = [
      ...workItems.map((w) => ({ ...w, label: `#${w.item.number}` })),
      ...incoming.flatMap((step) => (step.kind === 'new_item' ? { ...step.work, label: `incoming #${step.work.item.number}` } : step.kind === 'push' ? { ...step, label: `push #${step.number}` } : [])),
    ];
    for (const { label, diff, changedFiles } of withCode) {
      if (diff === null) expect(changedFiles, label).toEqual([]);
      else expectValidCode(label, diff, changedFiles);
    }
    expect(withCode.filter((w) => w.diff !== null).length).toBeGreaterThan(25);
    expect(tasks.filter((t) => t.headSha && !itemOf(t.repoId, t.number)!.diff)).toEqual([]);
  });

  it('keeps a plausible, sanitized log tail for every task an agent worked on', () => {
    for (const t of tasks) {
      const worked = runs.some((r) => r.taskId === t.id && (r.role === 'implement' || r.role === 'review') && (r.status === 'running' || Date.parse(r.endedAt!) - Date.parse(r.startedAt) >= 120_000));
      const tail = artifacts[t.id]?.logTail ?? [];
      expect(tail.length > 0, t.id).toBe(worked);
      if (!worked) continue;
      expect(tail.length, t.id).toBeGreaterThanOrEqual(15);
      expect(tail.length, t.id).toBeLessThanOrEqual(40);
      expect(tail.join('\n'), t.id).not.toMatch(/[A-Za-z]:\\|\/home\/|\/Users\/|secret|password|bearer |api[_-]?key|undefined|\n\n/i);
    }
  });

  it('records a believable spread of activity', () => {
    const types = new Set(events.map((e) => e.type));
    for (const type of ['task.transition', 'run.started', 'run.finished', 'run.failed', 'review.recorded', 'publication.created', 'admission.skipped', 'github.webhook', 'policy.updated', 'server.paused', 'server.resumed', 'device.paired', 'budget.alert']) {
      expect(types, type).toContain(type);
    }
    const level = (name: string) => events.filter((e) => e.level === name).length;
    expect(level('error')).toBeGreaterThanOrEqual(2);
    expect(level('warn')).toBeGreaterThan(level('error'));
    expect(level('info')).toBeGreaterThan(level('warn') * 4);
    expect(events.find((e) => e.type === 'policy.updated')!.actor).toEqual({ kind: 'user', id: 'you' });
    for (const run of runs) {
      const mine = events.filter((e) => e.runId === run.id).map((e) => e.type);
      expect(mine.filter((type) => type === 'run.started'), run.id).toHaveLength(1);
      expect(mine.filter((type) => type === 'run.finished' || type === 'run.failed'), run.id).toHaveLength(run.status === 'running' ? 0 : 1);
    }
    expect(events.filter((e) => e.type === 'publication.created').length).toBe(tasks.filter((t) => t.prNumber !== null).length);
  });

  it('scripts about eight minutes of incoming GitHub activity', () => {
    expect(incoming.length).toBeGreaterThanOrEqual(10);
    expect(incoming.length).toBeLessThanOrEqual(15);
    expect(incoming.map((s) => s.afterSeconds)).toEqual(incoming.map((s) => s.afterSeconds).sort((a, b) => a - b));
    expect(incoming.at(-1)!.afterSeconds).toBeLessThanOrEqual(8 * 60);
    expect(new Set(incoming.map((s) => s.kind))).toEqual(new Set(['new_item', 'push', 'ci', 'rate_limit', 'merge', 'close']));

    const fresh = incoming.flatMap((s) => (s.kind === 'new_item' ? s.work : []));
    const known = new Set(workItems.map((w) => `${w.repoId}#${w.item.number}`));
    expect(fresh.filter((w) => known.has(`${w.repoId}#${w.item.number}`))).toEqual([]);
    const dirOf = (w: DemoWorkItem) => w.changedFiles[0]!.path.split('/').slice(0, 2).join('/');
    // the first two do not overlap each other or any held scope; the third lands on src/canvas/, which is locked
    const held = locks.flatMap((l) => l.paths);
    expect(dirOf(fresh[0]!)).not.toBe(dirOf(fresh[1]!));
    expect(fresh.slice(0, 2).filter((w) => held.some((p) => w.changedFiles.some((f) => f.path.startsWith(p))))).toEqual([]);
    expect(fresh[2]!.changedFiles.every((f) => f.path.startsWith('src/canvas/'))).toBe(true);
    expect(fresh.filter((w) => w.item.kind === 'issue').every((w) => w.item.labels.includes('agent'))).toBe(true);

    const target = (kind: string) => incoming.flatMap((s) => (s.kind === kind && 'number' in s ? itemsAt(s.repoId, s.number) : []));
    const itemsAt = (repoId: string, number: number) => [...workItems, ...fresh].filter((w) => w.repoId === repoId && w.item.number === number);
    const stateOfIssue = (w: DemoWorkItem) => tasks.find((t) => t.repoId === w.repoId && (t.number === w.item.number || t.prNumber === w.item.number))?.state;
    expect(target('merge').map(stateOfIssue)).toEqual(['ready_for_merge']);
    expect(target('ci').map(stateOfIssue)).toEqual(['waiting_ci']);
    expect(target('close').map(stateOfIssue)).toEqual(['queued']);
    expect(target('push').map((w) => w.item.kind)).toEqual(['pull_request']);
    expect(incoming.find((s) => s.kind === 'rate_limit')).toMatchObject({ provider: 'codex', forSeconds: 45 });
    const push = incoming.find((s) => s.kind === 'push')!;
    expect(push.kind === 'push' && push.headSha).not.toBe(target('push')[0]!.item.pr!.headSha);
  });

  it('stays inside the fictional organisation', () => {
    const text = JSON.stringify(seed);
    expect(text).not.toMatch(/github\.com|ghp_|sk-[A-Za-z0-9]|@[a-z0-9-]+\.(com|io|dev)/);
    expect([...text.matchAll(/https?:\/\/[^/"\\ ]+/g)].map((m) => m[0]).filter((url) => url !== 'https://github.invalid')).toEqual([]);
    expect(ACTIVE_STATES.every((s) => TASK_STATES.includes(s))).toBe(true);
  });
});
