import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { hang } from '@craftops/test-fixtures';
import { REPO, gate, harness } from './testing';
import type { Harness } from './testing';

const dirs: string[] = [];
const open: Harness[] = [];
function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'craftops-core-'));
  dirs.push(dir);
  return join(dir, 'craftops.db');
}
/** a core whose process "dies": it is never stopped, only its file handle is closed when the test ends */
const track = (h: Harness) => (open.push(h), h);
afterEach(() => {
  for (const h of open.splice(0)) {
    try {
      h.core.db.close();
    } catch {
      // already closed by stop()
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const prs = (h: Harness) => h.github.items(REPO).filter((i) => i.pr);
const createCalls = (h: Harness) => h.github.calls.filter((c) => c.method === 'createDraftPr').length;

describe('crash recovery', () => {
  it('reclaims orphaned runs on restart, finishes the work once, and leaves queued work intact', async () => {
    const dbPath = tempDb();
    const a = track(harness({ dbPath }));
    await a.enable();
    // the agents of process A never come back
    a.claude.script.implement = { until: hang(), ignoreAbort: true };
    a.issue('One');
    a.issue('Two');
    a.issue('Three');
    await a.pump(10);
    expect(a.tasks().map((t) => t.state)).toEqual(['implementing', 'implementing', 'queued']);
    const orphaned = a.core.snapshot().runs.filter((r) => r.status === 'running');
    expect(orphaned).toHaveLength(2);

    // A is abandoned without stop(); B opens the same database
    const b = track(harness({ dbPath, world: a.world }));
    const recovered = b.core.snapshot();
    expect(recovered.runs.filter((r) => r.status === 'running')).toEqual([]);
    for (const run of orphaned) expect(recovered.runs.find((r) => r.id === run.id)).toMatchObject({ status: 'failed', failureClass: 'lease_lost' });
    // tasks stay in their stage, and a restart spends none of their attempts; queued work is untouched
    expect(b.tasks().map((t) => [t.state, t.attempts])).toEqual([['implementing', 0], ['implementing', 0], ['queued', 0]]);
    expect(b.eventTypes().filter((t) => t === 'run.lease_lost')).toHaveLength(2);

    await b.settle();
    expect(b.tasks().map((t) => t.state)).toEqual(['waiting_ci', 'waiting_ci', 'waiting_ci']);
    expect(prs(b)).toHaveLength(3);
    expect(new Set(prs(b).map((p) => p.pr!.headRef)).size).toBe(3);
    expect(createCalls(b)).toBe(3);
    expect(b.claude.calls.filter((c) => c.role === 'implement')).toHaveLength(3);
    // every run B started carries a token above everything A handed out
    const tokens = b.core.snapshot().runs.map((r) => r.fencingToken);
    expect(new Set(tokens).size).toBe(tokens.length);
    expect(Math.min(...b.detail(1).runs.filter((r) => r.status === 'succeeded' && r.role !== 'triage').map((r) => r.fencingToken))).toBeGreaterThan(Math.max(...orphaned.map((r) => r.fencingToken)));
    await b.core.stop();
  });

  it('creates exactly one draft PR when the crash came after the push but before the PR was opened', async () => {
    const dbPath = tempDb();
    const a = track(harness({ dbPath }));
    await a.enable();
    a.github.intercept.createDraftPr = (phase) => (phase === 'before' ? hang() : undefined);
    const number = a.issue('One');
    await a.pump(12);
    const stuck = a.task(number);
    expect(stuck).toMatchObject({ state: 'reviewing', reviewVerdict: 'approve', prNumber: null });
    expect(a.workspace.pushes).toHaveLength(1);
    expect(prs(a)).toEqual([]);

    a.github.intercept = {};
    const b = track(harness({ dbPath, world: a.world }));
    await b.settle();
    const done = b.task(number);
    expect(done).toMatchObject({ state: 'waiting_ci', headSha: stuck.headSha });
    expect(prs(b)).toHaveLength(1);
    expect(prs(b)[0]).toMatchObject({ number: done.prNumber, pr: { headSha: stuck.headSha } });
    // no second review was bought to get there
    expect(b.codex.calls).toEqual([]);
    expect(b.claude.calls).toEqual([]);
    await b.core.stop();
  });

  it('creates no second draft PR when the crash came right after the PR was opened', async () => {
    const dbPath = tempDb();
    const a = track(harness({ dbPath }));
    await a.enable();
    a.github.intercept.createDraftPr = (phase) => (phase === 'after' ? hang() : undefined);
    const number = a.issue('One');
    await a.pump(12);
    expect(a.task(number)).toMatchObject({ state: 'reviewing', prNumber: null });
    expect(prs(a)).toHaveLength(1);

    a.github.intercept = {};
    const b = track(harness({ dbPath, world: a.world }));
    await b.settle();
    expect(prs(b)).toHaveLength(1);
    expect(createCalls(b)).toBe(1);
    expect(b.workspace.pushes).toHaveLength(1);
    expect(b.task(number)).toMatchObject({ state: 'waiting_ci', prNumber: prs(b)[0]!.number });
    expect(b.eventTypes()).toContain('publication.updated');
    await b.core.stop();
  });
});

describe('leases and fencing', () => {
  it('takes the lease from a silent worker, re-dispatches the stage, and discards the late result of the superseded run', async () => {
    const h = harness();
    await h.enable();
    const held = gate();
    // the first triage hangs, ignores its abort, and answers much later
    h.claude.script.triage = [
      { until: held.promise, ignoreAbort: true, output: { eligible: true, askReporter: null, needsApproval: null, ineligibleReason: null, classification: 'bug', complexity: 'large', scope: ['late/'], duplicateOf: null, dependsOn: [], summary: 'late answer' } },
      { output: { eligible: true, askReporter: null, needsApproval: null, ineligibleReason: null, classification: 'bug', complexity: 'small', scope: ['fresh/'], duplicateOf: null, dependsOn: [], summary: 'fresh answer' } },
    ];
    h.claude.script.implement = { until: hang() };
    const number = h.issue('One');
    await h.pump(4);
    const first = h.detail(number).runs[0]!;
    expect(first).toMatchObject({ role: 'triage', status: 'running' });

    // no heartbeat for longer than retries.staleLeaseSeconds (120 s)
    h.clock.advance(119_000);
    await h.pump(2);
    expect(h.core.taskDetail(first.taskId)!.runs[0]).toMatchObject({ id: first.id, status: 'running' });
    h.clock.advance(2_000);
    await h.pump(2);
    expect(h.detail(number).runs.find((r) => r.id === first.id)).toMatchObject({ status: 'failed', failureClass: 'lease_lost' });
    expect(h.task(number)).toMatchObject({ state: 'discovered', attempts: 1 });

    // after the worker-exit grace the stage is dispatched again under a newer token and finishes
    h.clock.advance(9_000);
    await h.pump(6);
    const second = h.detail(number).runs.find((r) => r.role === 'triage' && r.id !== first.id)!;
    expect(second.fencingToken).toBeGreaterThan(first.fencingToken);
    expect(second.status).toBe('succeeded');
    expect(h.task(number)).toMatchObject({ scope: ['fresh/'], complexity: 'small', plan: 'fresh answer' });
    const versionBefore = h.task(number).version;

    // the superseded worker finally answers: nothing of it is applied, and that is on record
    held.open();
    await h.pump(3);
    const after = h.detail(number);
    expect(after.task).toMatchObject({ scope: ['fresh/'], complexity: 'small', plan: 'fresh answer' });
    expect(after.runs.find((r) => r.id === first.id)).toMatchObject({ status: 'failed', failureClass: 'lease_lost' });
    expect(after.timeline.filter((e) => e.type === 'run.discarded')).toEqual([expect.objectContaining({ runId: first.id, level: 'warn' })]);
    // only the late run's spend was added to the task
    expect(after.task.version).toBe(versionBefore + 1);
    expect(after.task.usage.costUsd).toBeCloseTo(0.02);
    await h.core.stop();
  });
});
