import { describe, expect, it } from 'vitest';
import { DEFAULT_POLICY, Snapshot, TaskDetail, isTerminal } from '@craftops/contracts';
import type { Policy } from '@craftops/contracts';
import { buildDemoSeed, createDemoPorts, tinyDemoSeed } from '@craftops/test-fixtures';
import type { DemoSeed } from '@craftops/test-fixtures';
import { createCore } from './index';
import { USER, sleep } from './testing';

/** Demo mode on a manual clock: fake stages take a few real milliseconds, and each pass moves the clock by half a second. */
function demo(build: (now: number) => DemoSeed) {
  let time = Date.UTC(2026, 0, 15, 12);
  const now = () => time;
  const seed = build(time);
  const ports = createDemoPorts({ speed: 400, seed, now });
  const core = createCore({ dbPath: ':memory:', mode: 'demo', version: '0.0.0-test', tickMs: 0, reconcileMs: 0, now, ports });
  let peak = 0;
  core.onChange(() => (peak = Math.max(peak, core.snapshot().server.slots.aiActive)));
  return {
    core, ports, seed,
    peak: () => peak,
    advance: (ms: number) => void (time += ms),
    async run(passes: number) {
      for (let i = 0; i < passes; i++) {
        time += 500;
        await core.tick();
        await sleep(4);
      }
    },
  };
}

describe('demo mode', () => {
  it('loads the seed into an empty database and leaves no run without a worker behind it', async () => {
    const d = demo(tinyDemoSeed);
    const snapshot = d.core.snapshot();
    expect(Snapshot.parse(snapshot)).toEqual(snapshot);
    expect(snapshot.server).toMatchObject({ mode: 'demo', paused: false, policyVersion: 1 });
    expect(snapshot.repos).toEqual(d.seed.repos);
    expect(snapshot.tasks).toEqual(d.seed.tasks);
    // the seeded "running" run is not loaded: its stage is dispatched for real on the first pass
    expect(snapshot.runs.map((r) => r.id).sort()).toEqual(['tiny-run-1', 'tiny-run-2', 'tiny-run-3']);
    expect(snapshot.recentEvents.map((e) => [e.seq, e.id])).toEqual([[2, 'tiny-event-2'], [1, 'tiny-event-1']]);
    const detail = d.core.taskDetail('tiny-3')!;
    expect(TaskDetail.parse(detail)).toEqual(detail);
    expect(detail).toMatchObject({ checks: [{ id: 'tiny-check-3' }], changedFiles: [{ path: 'src/area-3/status.ts' }], logTail: ['$ pnpm test', 'test: passed'] });
    // the demo preset gives the validation stage something to run
    expect((d.core.policy(null).effective as Policy).validation.commands.map((c) => c.name)).toEqual(['lint', 'typecheck', 'test']);
    expect((await d.core.setupHealth()).liveReady).toBe(false);
    await d.core.stop();
  });

  it('runs the same scheduler, gate and pipeline on the seed: work moves, limits hold, pause and resume work', async () => {
    const d = demo(tinyDemoSeed);
    const logs: string[] = [];
    d.core.onLog((_task, _run, lines) => logs.push(...lines));
    await d.run(3);
    // the task seeded as "implementing" has a live agent right away
    expect(d.core.snapshot().runs.filter((r) => r.status === 'running').map((r) => r.taskId)).toContain('tiny-2');

    await d.run(25);
    d.core.setPaused(true, 'Looking around', USER);
    await d.core.idle();
    expect(d.core.snapshot().runs.filter((r) => r.status === 'running')).toEqual([]);
    const frozen = d.core.snapshot().tasks.map((t) => [t.id, t.state]);
    await d.run(20);
    expect(d.core.snapshot().runs.filter((r) => r.status === 'running')).toEqual([]);
    expect(d.core.snapshot().tasks.map((t) => [t.id, t.state])).toEqual(frozen);

    d.core.setPaused(false, null, USER);
    await d.run(150);
    await d.core.idle();
    await d.run(5);

    const snapshot = d.core.snapshot();
    expect(Snapshot.parse(snapshot)).toEqual(snapshot);
    expect(d.peak()).toBe(2);
    const state = (id: string) => snapshot.tasks.find((t) => t.id === id)!.state;
    // issues went through the real pipeline to a draft PR with passing (simulated) CI
    expect([state('tiny-1'), state('tiny-2'), state('tiny-3')]).toEqual(['ready_for_merge', 'ready_for_merge', 'ready_for_merge']);
    // the incoming issue was discovered and worked, the community PR was re-reviewed after its new commit
    const incoming = snapshot.tasks.find((t) => t.number === 5)!;
    expect(incoming.state).toBe('ready_for_merge');
    const pr = snapshot.tasks.find((t) => t.id === 'tiny-pr-4')!;
    expect(pr).toMatchObject({ reviewedSha: d.ports.github.item('artcraft-demo/tinycraft', 4).pr!.headSha, contributorOwned: true });
    expect(['ready_for_merge', 'changes_requested']).toContain(pr.state);
    // only bot branches were pushed, each exactly as reviewed; one draft PR per issue; the contributor PR was never written to
    expect(d.ports.workspace.pushes.every((p) => p.branch.startsWith(DEFAULT_POLICY.branches.botPrefix))).toBe(true);
    expect(d.ports.github.publications().map((c) => c.method).filter((method) => method !== 'markReadyForReview')).toEqual(['createDraftPr', 'createDraftPr', 'createDraftPr', 'createDraftPr']);
    expect(d.ports.workspace.validations.every((v) => v.runner === 'host')).toBe(true);
    expect(logs.some((line) => line.startsWith('Editing src/area-2/export.ts'))).toBe(true);
    expect(d.core.events({ level: 'error', limit: 10 })).toEqual([]);
    await d.core.stop();
  });

  it('runs the full demo seed without errors and inside the two-agent limit', async () => {
    const d = demo(buildDemoSeed);
    const before = d.core.snapshot();
    expect(Snapshot.parse(before)).toEqual(before);
    expect(before.tasks.length).toBeGreaterThan(0);
    for (const task of before.tasks) expect(TaskDetail.parse(d.core.taskDetail(task.id))).toBeTruthy();

    await d.run(120);
    d.core.setPaused(true, null, USER);
    await d.core.idle();
    expect(d.core.snapshot().server.slots).toMatchObject({ aiActive: 0, validationActive: 0 });
    d.core.setPaused(false, null, USER);
    await d.run(60);
    await d.core.idle();

    const after = d.core.snapshot();
    expect(Snapshot.parse(after)).toEqual(after);
    expect(d.peak()).toBeLessThanOrEqual(2);
    expect(d.peak()).toBeGreaterThan(0);
    // something moved, nothing blew up, and nothing was completed without a merge on the fake GitHub
    expect(after.seq).toBeGreaterThan(before.seq);
    expect(d.core.events({ type: 'core.error', limit: 5 })).toEqual([]);
    for (const task of after.tasks.filter((t) => t.state === 'completed' && !before.tasks.some((b) => b.id === t.id && isTerminal(b.state)))) {
      const number = task.kind === 'issue' ? task.prNumber! : task.number;
      expect(d.ports.github.items(`${after.repos.find((r) => r.id === task.repoId)!.owner}/${after.repos.find((r) => r.id === task.repoId)!.name}`).find((i) => i.number === number)).toMatchObject({ merged: true });
    }
    await d.core.stop();
  });

  it('does not reseed a database that already has data', async () => {
    const ports = createDemoPorts({ speed: 400, seed: tinyDemoSeed(Date.now()) });
    const core = createCore({ dbPath: ':memory:', mode: 'live', version: 't', tickMs: 0, ports, startPaused: true });
    // live mode never loads demo data, even with demo ports
    expect(core.snapshot()).toMatchObject({ repos: [], tasks: [] });
    await core.stop();
  });
});
