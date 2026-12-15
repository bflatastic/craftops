import { describe, expect, it } from 'vitest';
import { BUILD_WAIT, HELD_REASON } from '@craftops/contracts';
import type { AgentRunRequest, Change, TriageOutput } from '@craftops/contracts';
import { createFakeAccounts, defaultOutput, demoAccounts, workItemNumberOf } from '@craftops/test-fixtures';
import type { FakeStep } from '@craftops/test-fixtures';
import { REPO, USER, gate, harness, sleep } from './testing';
import type { Harness } from './testing';

/** worker exit grace + a little: after a run is stopped its task is not dispatched again before this */
const GRACE = 9_000;
const triage = (req: AgentRunRequest, over: Partial<TriageOutput>): FakeStep => ({ output: { ...defaultOutput(req), ...over } });
const running = (h: Harness) => h.core.snapshot().runs.filter((r) => r.status === 'running');

describe('concurrency limits', () => {
  it('shows a genuine build wait immediately and restores tool activity on grant', async () => {
    const h = harness();
    await h.enable();
    const original = h.claude.run.bind(h.claude);
    const observed: (string | null | undefined)[] = [];
    h.claude.run = async (req, ctx) => {
      if (req.role === 'implement') {
        ctx.clock!.enterQueue();
        ctx.onEvent({ type: 'tool', name: 'Bash', summary: 'cargo test' });
        observed.push(running(h)[0]?.lastActivity);
        ctx.clock!.leaveQueue();
        observed.push(running(h)[0]?.lastActivity);
      }
      return original(req, ctx);
    };
    h.issue('Build status');
    await h.settle();
    expect(observed).toEqual([BUILD_WAIT, 'Bash: cargo test']);
    await h.core.stop();
  });

  it('shares CPU across simultaneous Codex writers without changing the build queue limit', async () => {
    const h = harness();
    await h.enable();
    h.policy('concurrency: { global: 3, perRepo: 3, builds: 1 }\nmodels:\n  implement: { provider: codex, model: default }\n');
    for (let i = 0; i < 3; i++) h.issue('Parallel work ' + i);
    await h.settle();
    const writers = h.codex.calls.filter((c) => c.role === 'implement');
    expect(writers).toHaveLength(3);
    for (const writer of writers) expect(writer.builds).toMatchObject({ slots: 1, concurrentBuilds: 3 });
    expect(h.codex.calls.filter((c) => c.readOnly).every((c) => !c.builds)).toBe(true);
    await h.core.stop();
  });

  it('clears 100 mixed PRs with the same review and CI gates and leaves an unverified PR out', async () => {
    const h = harness();
    await h.enable();
    h.policy('concurrency: { global: 50, perRepo: 30, validation: 4 }\nbudgets: { dailyUsd: 5000, monthlyUsd: 30000 }\npublishing: { autoMerge: true, autoMergeReviewedPrs: true }\n');
    const record = h.workspace.onPush!;
    h.workspace.onPush = (push) => {
      record(push);
      h.github.setChecks(REPO, push.sha, [{ name: 'build' }]);
    };
    for (let i = 0; i < 50; i++) {
      h.pr(`Contributor change ${i}`);
      h.issue(`New feature ${i}`);
    }
    const pending = h.pr('CI still running');
    h.github.setChecks(REPO, pending.pr!.headSha, [{ name: 'build', status: 'pending' }]);
    await h.settle(200);
    const history = h.core.mergedPullRequests();
    expect(history).toHaveLength(100);
    expect(history.every((t) => t.headSha && t.validatedSha === t.headSha && t.reviewedSha === t.headSha && t.reviewVerdict === 'approve')).toBe(true);
    expect(h.task(pending.number, 'pr_review').state).toBe('waiting_ci');
    expect(h.core.events({ type: 'publication.merged', limit: 200 })).toHaveLength(100);
    await h.core.stop();
  }, 30_000);

  it('never runs more than two AI agents at once by default, counting triage and review', async () => {
    const h = harness();
    await h.enable();
    for (const adapter of [h.claude, h.codex]) adapter.script = { triage: { delayMs: 4 }, implement: { delayMs: 6 }, review: { delayMs: 5 } };
    let peak = 0;
    h.core.onChange(() => (peak = Math.max(peak, h.core.snapshot().server.slots.aiActive)));
    for (let i = 0; i < 6; i++) h.issue(`Task ${i + 1}`);
    h.pr('Community fix');
    await h.settle(200);

    expect(h.tasks().map((t) => t.state).sort()).toEqual(['ready_for_merge', ...Array<string>(6).fill('waiting_ci')]);
    expect(peak).toBe(2);
    // both providers were busy at the same time at some point, and never more than two agents in total
    expect(h.claude.maxActive).toBeLessThanOrEqual(2);
    expect(h.claude.maxActive + h.codex.maxActive).toBeGreaterThanOrEqual(2);
    expect(h.core.snapshot().server.slots).toMatchObject({ aiLimit: 2, aiActive: 0 });
    await h.core.stop();
  });

  it('applies a raised limit from the policy, and explains why the rest are waiting', async () => {
    const h = harness();
    await h.enable();
    const held = gate();
    h.claude.script.triage = { until: held.promise };
    for (let i = 0; i < 5; i++) h.issue(`Task ${i + 1}`);
    await h.pump();
    expect(running(h)).toHaveLength(2);
    expect(h.tasks().filter((t) => t.stateReason === 'Waiting for a free agent slot (2 of 2 in use)')).toHaveLength(3);

    h.policy('concurrency:\n  global: 4\n  perRepo: 4\n');
    await h.pump();
    expect(running(h)).toHaveLength(4);
    expect(h.core.snapshot().server.slots).toMatchObject({ aiLimit: 4, aiActive: 4 });
    held.open();
    await h.settle(200);
    expect(h.claude.maxActive).toBe(4);
    await h.core.stop();
  });

  it('runs a task now, ahead of the agent limit, and keeps it ahead for the rest of its work', async () => {
    const h = harness();
    await h.enable();
    const held = gate();
    h.claude.script.triage = { until: held.promise };
    for (let i = 0; i < 4; i++) h.issue(`Task ${i + 1}`);
    await h.pump();
    expect(running(h)).toHaveLength(2);
    const waiting = h.tasks().filter((t) => t.stateReason === 'Waiting for a free agent slot (2 of 2 in use)');
    expect(waiting).toHaveLength(2);
    const [now, other] = waiting;

    // a task that is being worked on has nothing to skip
    const busy = h.tasks().find((t) => !waiting.includes(t))!;
    expect(h.core.taskAction(busy.id, { action: 'run_now' }, USER)).toMatchObject({ ok: false, error: 'This task does not wait to be started, or for a free agent' });

    expect(h.core.taskAction(now!.id, { action: 'run_now' }, USER)).toMatchObject({ ok: true });
    await h.pump();
    expect(running(h).map((r) => r.taskId)).toContain(now!.id);
    expect(running(h)).toHaveLength(3);
    expect(h.core.snapshot().server.slots).toMatchObject({ aiLimit: 2, aiActive: 3 });
    // the others still wait for the limit
    expect(h.core.snapshot().tasks.find((t) => t.id === other!.id)?.stateReason).toMatch(/^Waiting for a free agent slot/);
    held.open();
    await h.settle(200);
    expect(h.tasks().map((t) => t.state)).toEqual(Array<string>(4).fill('waiting_ci'));
    await h.core.stop();
  });

  it('runs a task nobody started yet now, in a repository where the user picks the work', async () => {
    const h = harness();
    await h.enable('draft_pr', false);
    h.issue('Picked by hand');
    await h.pump();
    const [task] = h.tasks();
    expect(task).toMatchObject({ state: 'discovered', stateReason: HELD_REASON, startedAt: null });
    // nothing runs while automation is paused, so nothing can run now
    h.core.setPaused(true, null, USER);
    expect(h.core.taskAction(task!.id, { action: 'run_now' }, USER)).toMatchObject({ ok: false, error: 'Automation is paused. Resume it first.' });
    h.core.setPaused(false, null, USER);
    expect(h.core.taskAction(task!.id, { action: 'run_now' }, USER)).toMatchObject({ ok: true });
    await h.settle(200);
    expect(h.tasks()[0]).toMatchObject({ state: 'waiting_ci' });
    expect(h.tasks()[0]!.startedAt).not.toBeNull();
    await h.core.stop();
  });

  it('gives deterministic validation its own slot next to the two agents', async () => {
    const h = harness();
    await h.enable();
    h.policy('validation:\n  commands:\n    - { name: test, run: npm test }\n');
    const held = gate();
    // #1 gets through implementation; #2 and #3 then hold both agent slots
    h.claude.script.implement = (req) => (workItemNumberOf(req) === 1 ? {} : { until: held.promise });
    h.workspace.validationDelayMs = 400;
    h.issue('First');
    await h.pump(4);
    h.issue('Second');
    h.issue('Third');
    const slots = () => h.core.snapshot().server.slots;
    for (let i = 0; i < 60 && !(slots().validationActive === 1 && slots().aiActive === 2); i++) {
      await h.core.tick();
      await sleep(2);
    }

    expect(h.core.snapshot().server.slots).toEqual({ aiLimit: 2, aiActive: 2, validationLimit: 1, validationActive: 1 });
    expect(running(h).map((r) => r.role).sort()).toEqual(['implement', 'implement', 'validate']);
    held.open();
    await h.settle(200);
    await h.core.stop();
  });

  it('deletes the build output of a task when its work comes to rest, once, and not while it is worked on', async () => {
    const h = harness();
    await h.enable();
    const id = h.issue('Opens a pull request');
    await h.round();
    expect(h.task(id).state).not.toBe('waiting_ci');
    expect(h.workspace.reclaimed).toEqual([]);

    await h.settle();
    expect(h.task(id).state).toBe('waiting_ci');
    expect(h.workspace.reclaimed).toEqual([h.task(id).id]);
    await h.pump();
    await h.pump();
    expect(h.workspace.reclaimed).toHaveLength(1);
  });

  it.each(['expiry', 'pressure'] as const)('retains local build output for a quick first-party correction until %s', async (scenario) => {
    const h = harness();
    await h.enable();
    const gb = 1024 ** 3;
    h.workspace.diskFree = 500 * gb;
    let local = 200 * gb;
    h.workspace.worktreeFreeBytes = async () => local;
    const id = h.issue('Waiting for CI');
    await h.settle();
    expect(h.task(id).state).toBe('waiting_ci');
    expect(h.workspace.reclaimed).toEqual([]);
    if (scenario === 'pressure') local = 80 * gb;
    h.clock.advance(scenario === 'pressure' ? 60_000 : 45 * 60_000);
    await h.settle();
    expect(h.workspace.reclaimed).toEqual([h.task(id).id]);
    await h.core.stop();
  });

  it('holds new agents back while disk space is low, and wins space back from the worktrees nobody works in', async () => {
    const h = harness();
    await h.enable();
    const first = h.issue('Built earlier');
    await h.settle();
    expect(h.task(first).state).toBe('waiting_ci');

    const GB = 1024 ** 3;
    const atRest = h.workspace.reclaimed.length;
    h.workspace.diskFree = 2 * GB;
    const second = h.issue('Waits for room');
    await h.pump();
    expect(h.task(second)).toMatchObject({ state: 'discovered', stateReason: 'Waiting for disk space (2 GB free, 5 GB needed to start another run)' });
    expect(h.workspace.reclaimed.slice(atRest)).toContain(h.task(first).id);
    expect(h.eventTypes()).toContain('workspace.reclaimed');
    // not again on every pass
    const reclaims = h.workspace.reclaimed.length;
    await h.pump();
    expect(h.workspace.reclaimed).toHaveLength(reclaims);

    h.workspace.diskFree = 50 * GB;
    await h.settle();
    expect(h.task(second).state).toBe('waiting_ci');
    await h.core.stop();
  });

  it('refuses a claim that would exceed the limit even when asked directly (the claim is transactional)', async () => {
    const h = harness();
    await h.enable();
    const held = gate();
    h.claude.script.triage = { until: held.promise };
    for (let i = 0; i < 4; i++) h.issue(`Task ${i + 1}`);
    // overlapping passes must not double-book a slot
    await Promise.all([h.core.tick(), h.core.tick(), h.core.tick()]);
    await h.pump();
    expect(running(h)).toHaveLength(2);
    expect(new Set(running(h).map((r) => r.taskId)).size).toBe(2);
    held.open();
    await h.settle(200);
    await h.core.stop();
  });
});

describe('scope locks', () => {
  it('by default lets tasks that touch the same files work at the same time', async () => {
    const h = harness();
    await h.enable();
    const held = gate();
    h.claude.script.triage = (req) => triage(req, { scope: ['src/canvas/'] });
    h.claude.script.implement = { until: held.promise };
    h.issue('Canvas zoom');
    h.issue('Canvas pan');
    await h.pump(10);
    expect(h.tasks().map((t) => t.state)).toEqual(['implementing', 'implementing']);

    held.open();
    await h.settle();
    expect(h.tasks().map((t) => t.state)).toEqual(['waiting_ci', 'waiting_ci']);
    await h.core.stop();
  });

  it('with concurrency.shareFiles off, runs disjoint issues together, makes an overlapping one wait and name the holder, and lets it go once the holder is gone', async () => {
    const h = harness();
    await h.enable();
    h.policy('concurrency:\n  shareFiles: false\n');
    const held = gate();
    h.claude.script.triage = (req) => triage(req, workItemNumberOf(req) === 3 ? { scope: ['src/issue-1/toolbar/'] } : {});
    h.claude.script.implement = (req) => (workItemNumberOf(req) === 3 ? {} : { until: held.promise });
    h.workspace.changes = ({ branch }) => (branch.includes('issue-3') ? ['src/issue-1/toolbar/button.ts'] : [`src/${/issue-\d+/.exec(branch)![0]}/index.ts`]);
    h.issue('Canvas zoom');
    h.issue('Export dialog');
    h.issue('Toolbar button');
    await h.pump(10);

    expect([h.task(1).state, h.task(2).state]).toEqual(['implementing', 'implementing']);
    expect(running(h).map((r) => r.role)).toEqual(['implement', 'implement']);
    const waiting = h.detail(3);
    expect(waiting.task.state).toBe('waiting_scope_lock');
    expect(waiting.task.stateReason).toBe('Waiting for #1 "Canvas zoom" to release overlapping files');
    expect(waiting.blockedByTaskIds).toEqual([h.task(1).id]);

    // the holder keeps its files while its draft PR waits for a human: an overlapping PR would conflict with it
    held.open();
    await h.settle();
    expect(h.task(1).state).toBe('waiting_ci');
    expect(h.task(3).state).toBe('waiting_scope_lock');
    expect(h.claude.calls.filter((c) => c.role === 'implement' && workItemNumberOf(c) === 3)).toHaveLength(0);

    expect(h.core.taskAction(h.task(1).id, { action: 'cancel' }, USER).ok).toBe(true);
    await h.settle();
    expect(h.task(3).state).toBe('waiting_ci');
    await h.core.stop();
  });

  it('with concurrency.shareFiles off, parks a task whose real changes reach into files another task holds, keeps its work, and continues without redoing it', async () => {
    const h = harness();
    await h.enable();
    h.policy('concurrency:\n  shareFiles: false\n');
    const held = gate();
    h.claude.script.implement = (req) => (workItemNumberOf(req) === 1 ? { until: held.promise } : {});
    // triage expected #2 to stay in its own directory; it also edited a file inside #1's
    h.workspace.changes = ({ branch }) => (branch.includes('issue-2') ? ['src/issue-2/index.ts', 'src/issue-1/shared.ts'] : ['src/issue-1/index.ts']);
    h.issue('Holder');
    h.issue('Wanderer');
    await h.pump(10);

    const parked = h.detail(2);
    expect(parked.task.state).toBe('waiting_scope_lock');
    expect(parked.task.stateReason).toBe('Waiting for #1 "Holder" to release src/issue-1/shared.ts');
    expect(parked.task.scope).toEqual(['src/issue-2/', 'src/issue-1/shared.ts']);
    expect(parked.blockedByTaskIds).toEqual([h.task(1).id]);
    expect(parked.task.headSha).not.toBeNull();
    expect(parked.changedFiles.map((f) => f.path)).toEqual(['src/issue-2/index.ts', 'src/issue-1/shared.ts']);

    h.core.taskAction(h.task(1).id, { action: 'cancel' }, USER);
    held.open();
    await h.settle();
    const done = h.task(2);
    expect(done).toMatchObject({ state: 'waiting_ci', headSha: parked.task.headSha });
    // the commit made before parking is the one that was validated, reviewed and published: the agent ran once
    expect(h.claude.calls.filter((c) => c.role === 'implement' && workItemNumberOf(c) === 2)).toHaveLength(1);
    await h.core.stop();
  });

  it('remembers a discovered lock under a wildcard scope and waits without restarting planning', async () => {
    const h = harness();
    await h.enable();
    const held = gate();
    h.claude.script.triage = (req) => triage(req, { scope: workItemNumberOf(req) === 1 ? ['package.json'] : ['*'] });
    h.claude.script.implement = (req) => workItemNumberOf(req) === 1 ? { until: held.promise } : {};
    h.workspace.changes = () => ['package.json'];
    h.issue('Holder');
    h.issue('Discovered shared file');
    await h.pump(12);
    const waiting = h.detail(2);
    expect(waiting.task).toMatchObject({ state: 'waiting_scope_lock', scope: ['*', 'package.json'] });
    expect(waiting.blockedByTaskIds).toEqual([h.task(1).id]);
    expect(waiting.runs.filter((r) => r.role === 'implement')).toHaveLength(1);
    h.core.taskAction(h.task(1).id, { action: 'cancel' }, USER);
    held.open();
    await h.settle();
    expect(h.task(2)).toMatchObject({ state: 'waiting_ci', headSha: waiting.task.headSha });
    expect(h.claude.calls.filter((c) => c.role === 'implement' && workItemNumberOf(c) === 2)).toHaveLength(1);
    await h.core.stop();
  });

  it('serialises tasks that touch a shared file from the coarse-lock list, also where they work side by side', async () => {
    const h = harness();
    await h.enable();
    const held = gate();
    h.claude.script.triage = (req) => triage(req, { scope: [`src/issue-${workItemNumberOf(req)}/`, 'package.json'] });
    h.claude.script.implement = { until: held.promise };
    h.issue('Bump a dependency');
    h.issue('Add a script');
    await h.pump(10);

    expect(h.tasks().map((t) => t.state).sort()).toEqual(['implementing', 'waiting_scope_lock']);
    held.open();
    await h.settle();
    expect(h.tasks().map((t) => t.state)).toEqual(['waiting_ci', 'waiting_ci']);
    // A failed check reopens both for writing. The first gets the lock back, then
    // the other goes as soon as it finishes writing, without waiting for a merge.
    const fixing = gate();
    h.codex.script.implement = { until: fixing.promise };
    for (const task of h.tasks()) h.github.setChecks(REPO, task.headSha!, [{ name: 'test', status: 'failed' }]);
    await h.pump(10);
    expect(running(h)).toHaveLength(1);
    expect(h.tasks().some((t) => t.stateReason?.includes('finish editing shared files'))).toBe(true);
    fixing.open();
    await h.settle();
    expect(h.tasks().map((t) => t.state)).toEqual(['waiting_ci', 'waiting_ci']);
    expect(h.tasks().every((t) => t.revision === 1)).toBe(true);
    await h.core.stop();
  });
});

describe('dependencies', () => {
  it('waits for explicitly required PRs without spending an implementer slot on them or delaying unrelated issues', async () => {
    const h = harness();
    await h.enable();
    const first = h.pr('Add a shared event loop');
    const second = h.pr('Add a file watcher');
    const dependent = h.issue('Connect the editor', { body: `This waits for #${first.number}.\nDepends on: PR #${second.number}, #9999` });
    const independent = h.issue('Editor shortcut', { body: `See #${first.number}.\n> Blocked by #${first.number}\n~~~\nDepends on #${second.number}\n~~~\nRequires: other/project#${first.number}` });
    await h.settle();
    expect(h.task(dependent).state).toBe('waiting_dependency');
    expect(h.task(dependent).dependsOn.sort()).toEqual([first, second].map((p) => h.task(p.number, 'pr_review').id).sort());
    expect(h.task(independent).state).toBe('waiting_ci');
    expect(h.claude.calls.filter((c) => c.role === 'implement').map(workItemNumberOf)).toEqual([independent]);
    h.github.merge(REPO, first.number);
    h.clock.advance(1000);
    await h.settle();
    expect(h.task(dependent).state).toBe('waiting_dependency');
    h.github.merge(REPO, second.number);
    h.clock.advance(1000);
    await h.settle();
    expect(h.task(dependent).state).toBe('waiting_ci');
    await h.core.stop();
  });

  it('waits for a dependency to be merged, then starts', async () => {
    const h = harness();
    await h.enable();
    h.claude.script.triage = (req) => triage(req, workItemNumberOf(req) === 2 ? { dependsOn: [1, 99] } : {});
    h.issue('Extract geometry module');
    h.issue('Lasso tool');
    await h.settle();

    const waiting = h.detail(2);
    // #99 is not tracked, so it is not a dependency
    expect(waiting.task).toMatchObject({ state: 'waiting_dependency', dependsOn: [h.task(1).id], stateReason: 'Waiting for #1 "Extract geometry module" to complete' });
    expect(waiting.blockedByTaskIds).toEqual([h.task(1).id]);
    expect(h.claude.calls.filter((c) => c.role === 'implement').map(workItemNumberOf)).toEqual([1]);

    // merge-ready is not enough: the dependency has to be merged
    const dep = h.task(1);
    h.github.setChecks(REPO, dep.headSha!, [{ name: 'build' }]);
    await h.settle();
    expect(h.task(1).state).toBe('ready_for_merge');
    expect(h.task(2).state).toBe('waiting_dependency');

    h.github.merge(REPO, dep.prNumber!);
    h.clock.advance(1000);
    await h.settle();
    expect(h.task(1).state).toBe('completed');
    expect(h.task(2).state).toBe('waiting_ci');
    await h.core.stop();
  });

  it('blocks a task whose dependency was cancelled, and never lets two tasks wait on each other', async () => {
    const h = harness();
    await h.enable();
    const held = gate();
    h.claude.script.triage = (req) => triage(req, { dependsOn: workItemNumberOf(req) === 1 ? [2] : [1] });
    h.claude.script.implement = { until: held.promise };
    h.issue('One');
    h.issue('Two');
    await h.pump(10);

    // each named the other; only one of the two edges was kept
    const [one, two] = [h.task(1), h.task(2)];
    expect(one.dependsOn.length + two.dependsOn.length).toBe(1);
    const [free, dependent] = one.dependsOn.length ? [two, one] : [one, two];
    expect(h.task(dependent.number).state).toBe('waiting_dependency');

    h.core.taskAction(free.id, { action: 'cancel' }, USER);
    held.open();
    await h.settle();
    expect(h.task(dependent.number)).toMatchObject({ state: 'blocked', stateReason: `Dependency did not complete: #${free.number} "${free.title}" (cancelled)` });
    await h.core.stop();
  });
});

describe('duplicates', () => {
  it('sets a duplicate aside also when triage turned it down, and frees the original that waited for it', async () => {
    const h = harness();
    await h.enable();
    const held = gate();
    // the original names its duplicate as something to wait for; the duplicate is turned down as one
    h.claude.script.triage = (req) =>
      workItemNumberOf(req) === 1 ? triage(req, { dependsOn: [2] }) : { until: held.promise, output: { ...defaultOutput(req), eligible: false, askReporter: null, needsApproval: null, ineligibleReason: 'This is a duplicate of #1.', duplicateOf: 1 } };
    h.issue('Korean input replaces text');
    h.issue('Hangul typing broken');
    await h.pump(10);
    expect(h.task(1)).toMatchObject({ state: 'waiting_dependency', dependsOn: [h.task(2).id] });

    held.open();
    await h.settle();
    expect(h.task(2)).toMatchObject({ state: 'superseded', stateReason: 'Duplicate of #1' });
    expect(h.task(1)).toMatchObject({ state: 'waiting_ci', dependsOn: [] });
    await h.core.stop();
  });

  it('takes on one of two issues that each call the other the original', async () => {
    const h = harness();
    await h.enable();
    const held = gate();
    // both are read at the same time, so each still sees the other as open
    h.claude.script.triage = (req) => ({ until: held.promise, output: { ...defaultOutput(req), eligible: false, askReporter: null, needsApproval: null, ineligibleReason: 'Already tracked.', duplicateOf: workItemNumberOf(req) === 1 ? 2 : 1 } });
    h.issue('Add video to files');
    h.issue('Video in files');
    await h.pump(10);
    held.open();
    await h.settle();

    const states = [h.task(1).state, h.task(2).state].sort();
    expect(states).toEqual(['superseded', 'waiting_ci']);
    await h.core.stop();
  });
});

describe('budgets and rate limits', () => {
  it('starts no new AI run once the daily budget is spent, and says so on the waiting tasks', async () => {
    const h = harness();
    await h.enable();
    h.policy('budgets:\n  dailyUsd: 0.015\n');
    h.issue('One');
    h.issue('Two');
    await h.settle();

    // two triage runs at $0.01 each crossed the cap
    expect(h.core.snapshot().usage).toMatchObject({ todayUsd: 0.02, dailyLimitUsd: 0.015 });
    expect(h.claude.calls.map((c) => c.role)).toEqual(['triage', 'triage']);
    for (const task of h.tasks()) expect(task).toMatchObject({ state: 'queued', stateReason: 'Daily budget reached ($0.02 of $0.01)' });

    // a new day: the budget is available again, until it is spent again
    h.clock.advance(24 * 3600_000);
    await h.settle();
    expect(h.claude.calls.filter((c) => c.role === 'implement')).toHaveLength(2);
    expect(h.codex.calls).toEqual([]);
    for (const task of h.tasks()) expect(task).toMatchObject({ state: 'reviewing', stateReason: 'Daily budget reached ($0.02 of $0.01)' });
    await h.core.stop();
  });

  it('shows a changed budget at once, without waiting for the next run', async () => {
    const h = harness();
    await h.enable();
    const changes: Change[] = [];
    h.core.onChange((batch) => changes.push(...batch.changes));
    h.policy('budgets:\n  dailyUsd: 2000\n');
    expect(changes.find((c) => c.entity === 'usage')?.data).toMatchObject({ dailyLimitUsd: 2000 });
    await h.core.stop();
  });

  it('parks a task that reaches its own budget', async () => {
    const h = harness();
    await h.enable();
    h.policy('budgets:\n  perTaskUsd: 0.015\n');
    const number = h.issue('Expensive');
    await h.settle();

    expect(h.task(number)).toMatchObject({ state: 'blocked', stateReason: 'Task budget reached ($0.02 of $0.01)', usage: { costUsd: 0.02 } });
    expect(h.codex.calls).toEqual([]);
    // the remaining budget was passed down as the run's cost limit
    const { limits } = h.claude.calls.find((c) => c.role === 'implement')!;
    expect(limits).toMatchObject({ maxTurns: 60, timeoutMs: 30 * 60_000 });
    expect(limits.maxCostUsd).toBeCloseTo(0.005);
    await h.core.stop();
  });

  it('backs a rate-limited provider off while the other keeps working, without consuming attempts', async () => {
    const h = harness();
    await h.enable();
    h.claude.script.implement = [{ fail: { failureClass: 'rate_limit', retryAfterMs: 300_000 }, sessionRef: 'kept-session' }, {}];
    const issue = h.issue('Implement me');
    await h.settle();
    const other = h.issue('Me too');
    const pr = h.pr('Community fix');
    await h.settle();

    // fresh implementation: nothing to lose, so it goes back through the queue; the reason is visible
    const limited = h.task(issue);
    expect(limited).toMatchObject({ state: 'rate_limited', attempts: 0 });
    expect(limited.stateReason).toMatch(/^Claude is rate limited; retrying after \d\d:\d\d UTC$/);
    expect(h.detail(issue).runs[0]).toMatchObject({ status: 'failed', failureClass: 'rate_limit' });
    // the other claude task is held back too, with the scheduler's explanation; codex kept working
    expect(h.task(other)).toMatchObject({ state: 'discovered', stateReason: 'claude is rate limited for another 5 min' });
    expect(h.claude.calls.filter((c) => c.role === 'triage')).toHaveLength(1);
    expect(h.task(pr.number, 'pr_review').state).toBe('ready_for_merge');
    expect(h.claude.calls.filter((c) => c.role === 'implement')).toHaveLength(1);

    // nothing is retried inside the window
    h.clock.advance(299_000);
    await h.settle();
    expect(h.claude.calls.filter((c) => c.role === 'implement')).toHaveLength(1);

    h.clock.advance(2_000);
    await h.settle();
    expect(h.task(issue).state).toBe('waiting_ci');
    expect(h.task(other).state).toBe('waiting_ci');
    expect(h.claude.calls.filter((c) => c.role === 'implement' && workItemNumberOf(c) === issue)[1]!.resumeSession).toBe('kept-session');
    await h.core.stop();
  });

  it('keeps a task in its stage when the limit hits after work exists, and re-dispatches that stage later', async () => {
    const h = harness();
    await h.enable();
    h.codex.script.review = [{ fail: { failureClass: 'quota' } }, {}];
    const number = h.issue('Review me');
    await h.settle();

    const waiting = h.task(number);
    expect(waiting).toMatchObject({ state: 'reviewing', attempts: 0 });
    expect(waiting.stateReason).toMatch(/^Codex quota is used up; retrying after/);
    // no hint from the provider: the first backoff is the configured base (30 s)
    h.clock.advance(29_000);
    await h.settle();
    expect(h.codex.calls).toHaveLength(1);
    h.clock.advance(2_000);
    await h.settle();
    expect(h.task(number)).toMatchObject({ state: 'waiting_ci', headSha: waiting.headSha });
    expect(h.claude.calls.filter((c) => c.role === 'implement')).toHaveLength(1);
    await h.core.stop();
  });

  it('waits for the earliest ready account while unrelated providers run, even across a long reset window', async () => {
    const accounts = createFakeAccounts([]);
    const h = harness({ accounts });
    const start = h.clock.now();
    const [first, second, codex] = demoAccounts(start);
    accounts.list = () => [
      { ...first!, outUntil: new Date(start + 3 * 3_600_000).toISOString() },
      { ...second!, outUntil: new Date(start + 2 * 3_600_000).toISOString() },
      { ...second!, id: 'signed-out', state: 'signed_out' },
      codex!,
    ];
    await h.enable();
    h.policy('models: { adaptive: false }');
    const issue = h.issue('Starts once any account returns');
    const pr = h.pr('Review now');
    await h.settle();
    expect(h.task(issue)).toMatchObject({ state: 'discovered', stateReason: 'claude is rate limited for another 120 min', attempts: 0 });
    expect(h.task(pr.number, 'pr_review').state).toBe('ready_for_merge');
    h.clock.advance(2 * 3_600_000 - 1);
    await h.settle();
    expect(h.claude.calls).toHaveLength(0);
    h.clock.advance(1);
    await h.settle();
    expect(h.task(issue).state).toBe('waiting_ci');
    await h.core.stop();
  });

  it('reviews a large contributor change at high effort, then reassesses a smaller replacement', async () => {
    const h = harness();
    await h.enable();
    const pr = h.pr('Large change', { pr: { changedFiles: 20, changedLines: 100 } });
    await h.settle();
    expect(h.codex.calls[0]).toMatchObject({ role: 'review', model: 'gpt-6.3-astra', reasoningEffort: 'high', readOnly: true, resumeSession: null });
    pr.pr!.changedFiles = 3;
    h.github.movePrHead(REPO, pr.number);
    await h.settle();
    expect(h.codex.calls[1]).toMatchObject({ role: 'review', model: 'gpt-6.2-sol', reasoningEffort: 'medium', readOnly: true, resumeSession: null });
    await h.core.stop();
  });

  it('uses a configured secondary only while all primary accounts are unavailable', async () => {
    const accounts = createFakeAccounts([]);
    const h = harness({ accounts });
    const seed = demoAccounts(h.clock.now());
    const outUntil = new Date(h.clock.now() + 600_000).toISOString();
    accounts.list = () => seed.map((a) => ({ ...a, outUntil }));
    await h.enable();
    h.policy('models:\n  adaptive: false\n  secondary:\n    provider: codex\n');
    const first = h.issue('Wait for a provider');
    await h.settle();
    expect(h.claude.calls).toHaveLength(0);
    expect(h.codex.calls).toHaveLength(0);
    accounts.list = () => seed.map((a) => a.provider === 'claude' ? { ...a, outUntil } : a);
    await h.settle();
    expect(h.task(first).state).toBe('waiting_ci');
    expect(h.claude.calls).toHaveLength(0);
    expect(h.codex.calls.map((c) => c.role)).toEqual(['triage', 'implement', 'review']);
    accounts.list = () => seed.map((a) => a.provider === 'claude' && a.active ? { ...a, outUntil } : a);
    const second = h.issue('Use the other primary account');
    await h.settle();
    expect(h.task(second).state).toBe('waiting_ci');
    expect(h.claude.calls.map((c) => c.role)).toEqual(['triage', 'implement']);
    await h.core.stop();
  });

  function withQuotaReset() {
    const accounts = createFakeAccounts([]);
    let announce = () => {};
    accounts.onChange = (listener) => { announce = listener; };
    const h = harness({ accounts });
    const account = demoAccounts(h.clock.now()).find((a) => a.provider === 'codex')!;
    const window = account.limits[0]!;
    // The provider can refuse work before the account snapshot reflects the exhaustion.
    accounts.list = () => [account];
    const reset = () => {
      accounts.list = () => [{ ...account, outUntil: window.resetsAt, limits: [{ ...window, percent: 100 }] }];
      announce();
      accounts.list = () => [account];
      announce();
    };
    return { h, reset };
  }

  it.each(['quota', 'rate_limit'] as const)('a confirmed early reset only releases quota waits (%s)', async (failureClass) => {
    const { h, reset } = withQuotaReset();
    await h.enable();
    h.codex.script.review = [{ fail: { failureClass, retryAfterMs: 300_000 } }, {}];
    const issue = h.issue('Review after quota reset');
    await h.settle();
    expect(h.task(issue).state).toBe('reviewing');
    expect(h.codex.calls).toHaveLength(1);
    reset();
    await h.settle();
    expect(h.task(issue).state).toBe(failureClass === 'quota' ? 'waiting_ci' : 'reviewing');
    expect(h.eventTypes().includes('provider.quota_restored')).toBe(failureClass === 'quota');
    h.clock.advance(300_000);
    await h.settle();
    expect(h.task(issue).state).toBe('waiting_ci');
    expect(h.codex.calls).toHaveLength(2);
    await h.core.stop();
  });

  it('keeps a simultaneous transient rate limit after subscription quota recovers', async () => {
    const { h, reset } = withQuotaReset();
    await h.enable();
    h.policy('concurrency:\n  validation: 2\n');
    h.codex.script.review = [
      { fail: { failureClass: 'rate_limit', retryAfterMs: 300_000 } },
      { fail: { failureClass: 'quota', retryAfterMs: 3_600_000 } },
      {},
    ];
    h.pr('First');
    h.pr('Second');
    await h.settle();
    expect(h.codex.calls).toHaveLength(2);
    reset();
    h.clock.advance(299_999);
    await h.settle();
    expect(h.codex.calls).toHaveLength(2);
    h.clock.advance(1);
    await h.settle();
    expect(h.tasks().map((t) => t.state)).toEqual(['ready_for_merge', 'ready_for_merge']);
    await h.core.stop();
  });

  it('goes on with the secondary at once when a subscription runs out', async () => {
    const h = harness();
    await h.enable();
    h.policy('models:\n  secondary:\n    provider: codex\n');
    h.claude.script.implement = [{ fail: { failureClass: 'quota', retryAfterMs: 3_600_000 }, sessionRef: 'claude-only' }, {}];
    const number = h.issue('Keep going');
    await h.settle();

    // no waiting and no attempt spent: the run Claude refused was done by Codex
    expect(h.task(number)).toMatchObject({ state: 'waiting_ci', attempts: 0 });
    expect(h.claude.calls.filter((c) => c.role === 'implement')).toHaveLength(1);
    expect(h.codex.calls.filter((c) => c.role === 'implement')).toHaveLength(1);
    expect(h.codex.calls.find((c) => c.role === 'implement')?.resumeSession).toBeNull();
    expect(h.core.events({ type: 'task.transition', limit: 50 }).map((e) => e.data.reason)).not.toContain('Rate limit window has passed');
    // Claude is out for longer than a task may wait, but the work has somewhere to go: nothing is paused
    expect(h.core.snapshot().server.paused).toBe(false);
    await h.core.stop();
  });

  it('retries a failing provider with growing backoff and gives up after the attempt budget: no retry storm', async () => {
    const h = harness();
    await h.enable();
    h.claude.script.implement = { fail: { failureClass: 'provider_error', detail: 'upstream 502' } };
    const number = h.issue('Unlucky');
    const implementCalls = () => h.claude.calls.filter((c) => c.role === 'implement').length;
    await h.settle();

    expect(h.task(number)).toMatchObject({ state: 'implementing', attempts: 1, stateReason: 'Attempt 1 of 3 failed: upstream 502. It will be retried.' });
    for (let i = 0; i < 5; i++) await h.round();
    expect(implementCalls()).toBe(1);

    h.clock.advance(30_000);
    await h.settle();
    expect(h.task(number).attempts).toBe(2);
    expect(implementCalls()).toBe(2);
    // the second wait is longer than the first
    h.clock.advance(30_000);
    await h.settle();
    expect(implementCalls()).toBe(2);
    h.clock.advance(30_000);
    await h.settle();

    expect(implementCalls()).toBe(3);
    expect(h.task(number)).toMatchObject({ state: 'failed', attempts: 3, stateReason: 'Gave up after 3 attempts: upstream 502' });
    h.clock.advance(3600_000);
    await h.settle();
    expect(implementCalls()).toBe(3);
    await h.core.stop();
  });

  it('parks the task when the provider rejects the credentials or a run hits its turn limit', async () => {
    const h = harness();
    await h.enable();
    h.claude.script.triage = (req) => ({ fail: workItemNumberOf(req) === 1 ? { failureClass: 'auth' } : { failureClass: 'budget', detail: 'turn limit of 60 reached' } });
    h.issue('One');
    h.issue('Two');
    await h.settle();

    expect(h.task(1)).toMatchObject({ state: 'blocked', stateReason: 'Claude credentials rejected — check provider settings', attempts: 0 });
    expect(h.task(2)).toMatchObject({ state: 'blocked', stateReason: 'The triage run stopped at its limit (turn limit of 60 reached) — needs human review' });
    await h.core.stop();
  });
});

describe('operator controls', () => {
  it('global pause stops running agents and all dispatch, keeps tasks in place, and resume continues', async () => {
    const h = harness();
    await h.enable();
    const held = gate();
    h.claude.script.implement = [{ until: held.promise }, { until: held.promise }, {}];
    h.issue('One');
    h.issue('Two');
    h.issue('Three');
    await h.pump(10);
    expect(running(h)).toHaveLength(2);
    const before = h.tasks().map((t) => [t.number, t.state, t.attempts]);

    const status = h.core.setPaused(true, 'Investigating', USER);
    // the runs are over in the books at once, but their slots stay taken until the agent processes have really stopped
    expect(status).toMatchObject({ paused: true, pausedReason: 'Investigating', slots: { aiActive: 2 } });
    expect(running(h)).toEqual([]);
    await h.core.idle();
    expect(h.core.snapshot().server.slots.aiActive).toBe(0);
    expect(h.core.snapshot().runs.filter((r) => r.role === 'implement').map((r) => [r.status, r.failureClass])).toEqual([['cancelled', 'cancelled'], ['cancelled', 'cancelled']]);
    // tasks stay where they were and no attempt was spent
    expect(h.tasks().map((t) => [t.number, t.state, t.attempts])).toEqual(before);

    h.clock.advance(GRACE);
    for (let i = 0; i < 5; i++) await h.round();
    expect(running(h)).toEqual([]);
    expect(h.claude.calls.filter((c) => c.role === 'implement')).toHaveLength(2);

    expect(h.core.setPaused(false, null, USER)).toMatchObject({ paused: false, pausedReason: null });
    held.open();
    await h.settle();
    expect(h.tasks().map((t) => t.state)).toEqual(['waiting_ci', 'waiting_ci', 'waiting_ci']);
    expect(h.eventTypes()).toEqual(expect.arrayContaining(['server.paused', 'server.resumed']));
    const paused = h.core.events({ type: 'server.paused', limit: 1 })[0]!;
    expect(paused).toMatchObject({ actor: USER, level: 'warn' });
    await h.core.stop();
  });

  it('remembers the pause across a restart', async () => {
    const h = harness({ core: { startPaused: true } });
    expect(h.core.snapshot().server.paused).toBe(true);
    await h.enable();
    h.issue('One');
    await h.settle();
    // discovery still happens; nothing is dispatched
    expect(h.tasks().map((t) => t.state)).toEqual(['discovered']);
    expect(h.claude.calls).toEqual([]);
    await h.core.stop();
  });

  it('pauses, resumes, cancels, retries and reprioritises tasks, and refuses what is not legal in plain language', async () => {
    const h = harness();
    await h.enable();
    const held = gate();
    h.claude.script.implement = [{ until: held.promise }, {}];
    const number = h.issue('Work');
    await h.pump(8);
    const id = h.task(number).id;
    const act = (action: Parameters<typeof h.core.taskAction>[1]) => h.core.taskAction(id, action, USER);
    expect(h.task(number).state).toBe('implementing');

    // pause aborts the run; the task remembers where it was
    expect(act({ action: 'pause' })).toEqual({ taskId: id, ok: true, error: null });
    await h.core.idle();
    expect(h.task(number)).toMatchObject({ state: 'paused', pausedFrom: 'implementing', attempts: 0 });
    expect(h.detail(number).runs[0]).toMatchObject({ role: 'implement', status: 'cancelled' });
    expect(act({ action: 'pause' })).toEqual({ taskId: id, ok: false, error: 'Task is already paused' });
    expect(act({ action: 'retry' })).toEqual({ taskId: id, ok: false, error: 'Only a task that stopped can be retried; this task is paused' });
    h.clock.advance(GRACE);
    await h.settle();
    expect(h.task(number).state).toBe('paused');

    // resume goes back through the queue (the run is gone), then the work continues
    expect(act({ action: 'resume' }).ok).toBe(true);
    expect(h.task(number)).toMatchObject({ state: 'queued', pausedFrom: null });
    expect(act({ action: 'resume' })).toEqual({ taskId: id, ok: false, error: 'Task is not paused' });
    expect(act({ action: 'reprioritize', priority: 0 }).ok).toBe(true);
    expect(h.task(number).priority).toBe(0);
    held.open();
    await h.settle();
    expect(h.task(number).state).toBe('waiting_ci');

    // cancel releases the files and removes the worktree
    expect(act({ action: 'cancel' }).ok).toBe(true);
    await h.core.idle();
    expect(h.task(number).state).toBe('cancelled');
    expect(h.workspace.removed).toEqual([id]);
    for (const action of ['cancel', 'pause', 'resume', 'retry'] as const) expect(act({ action }).ok).toBe(false);
    expect(act({ action: 'cancel' }).error).toBe('Task is already cancelled');
    expect(act({ action: 'reprioritize', priority: 1 }).error).toBe('Task is already cancelled');
    expect(h.core.taskAction('missing', { action: 'pause' }, USER)).toEqual({ taskId: 'missing', ok: false, error: 'Task not found' });
    // every action is on the audit trail with its actor
    expect(h.detail(number).timeline.filter((e) => e.actor.kind === 'user').map((e) => (e.type === 'task.transition' ? e.data.to : e.type))).toEqual(['paused', 'queued', 'task.reprioritized', 'cancelled']);
    await h.core.stop();
  });

  it('deletes a task with its history, refuses while an agent may still report, and takes the item on again only when it changes', async () => {
    const h = harness();
    await h.enable();
    h.claude.script.implement = [{ until: gate().promise }];
    const number = h.issue('Work');
    await h.pump(8);
    const id = h.task(number).id;
    const remove = () => h.core.taskAction(id, { action: 'delete' }, USER);
    const refused = { taskId: id, ok: false, error: 'An agent is working on this task or was just stopped. Cancel it, wait a moment, then delete it.' };
    expect(remove()).toEqual(refused);
    h.core.taskAction(id, { action: 'cancel' }, USER);
    expect(remove()).toEqual(refused);
    await h.core.idle();
    // past the overlap in which a sync lists the item again
    h.clock.advance(3 * 60_000);
    await h.settle();
    expect(h.core.snapshot().runs.some((run) => run.taskId === id)).toBe(true);

    const changes: Change[] = [];
    h.core.onChange((batch) => changes.push(...batch.changes));
    expect(remove()).toEqual({ taskId: id, ok: true, error: null });
    expect(changes).toContainEqual({ entity: 'task_deleted', data: { id } });
    expect(h.tasks()).toEqual([]);
    expect(h.core.taskDetail(id)).toBeNull();
    expect(h.core.snapshot().runs).toEqual([]);
    expect(h.core.events({ taskId: id, limit: 50 })).toEqual([]);
    expect(h.core.events({ type: 'task.deleted', limit: 5 })).toMatchObject([{ actor: USER, level: 'warn', taskId: null }]);
    expect(remove()).toEqual({ taskId: id, ok: false, error: 'Task not found' });

    await h.settle();
    expect(h.tasks()).toEqual([]);
    h.github.update(REPO, number, { title: 'Work, again' });
    await h.pump(4);
    expect(h.tasks().map((task) => [task.number, task.id === id])).toEqual([[number, false]]);
    await h.core.stop();
  });

  it('where the user picks the work, lists what it finds and starts nothing until a task is started', async () => {
    const h = harness();
    const [repo] = await h.core.syncRepos(USER);
    const [one, two, three] = [h.issue('One'), h.issue('Two'), h.issue('Three')];
    // a repository is on "you pick" unless it is set otherwise, and enabling it does not pause anything
    expect(h.core.patchRepo(repo!.id, { enabled: true, mode: 'draft_pr' }, USER)).toMatchObject({ enabled: true, autoStart: false, lastSyncedAt: null });
    expect(h.core.snapshot().server.paused).toBe(false);
    await h.settle();
    expect(h.tasks().map((task) => [task.state, task.stateReason, task.startedAt])).toEqual(Array(3).fill(['discovered', HELD_REASON, null]));
    expect(h.claude.calls).toEqual([]);

    // starting one works on that one only, and it cannot be started twice
    expect(h.core.taskAction(h.task(one).id, { action: 'start' }, USER)).toMatchObject({ ok: true });
    await h.settle();
    expect(h.task(one)).toMatchObject({ state: 'waiting_ci', startedAt: expect.any(String) });
    expect(h.core.events({ type: 'task.started', limit: 5 })).toMatchObject([{ taskId: h.task(one).id, actor: USER }]);
    expect(h.task(two)).toMatchObject({ state: 'discovered', startedAt: null });
    expect(h.core.taskAction(h.task(one).id, { action: 'start' }, USER)).toMatchObject({ ok: false, error: 'This task does not wait to be started' });

    // resuming a task that was paused before it began is a go-ahead too
    h.core.taskAction(h.task(two).id, { action: 'pause' }, USER);
    h.core.taskAction(h.task(two).id, { action: 'resume' }, USER);
    await h.settle();
    expect(h.task(two)).toMatchObject({ state: 'waiting_ci', startedAt: expect.any(String) });
    expect(h.task(three)).toMatchObject({ state: 'discovered', startedAt: null });

    // set to work by itself, the repository takes on the rest; back on "you pick", what has begun goes on
    h.core.patchRepo(repo!.id, { autoStart: true }, USER);
    await h.settle();
    expect(h.task(three)).toMatchObject({ state: 'waiting_ci', startedAt: expect.any(String) });
    expect(h.core.taskAction(h.task(three).id, { action: 'start' }, USER)).toMatchObject({ ok: false });
    await h.core.stop();
  });

  it('retry gives a failed task a fresh attempt budget and clears its backoff', async () => {
    const h = harness();
    await h.enable();
    h.policy('retries:\n  maxAttempts: 1\n');
    h.claude.script.implement = [{ fail: { failureClass: 'timeout' } }, {}];
    const number = h.issue('Flaky');
    await h.settle();
    expect(h.task(number)).toMatchObject({ state: 'failed', attempts: 1 });
    expect(h.detail(number).runs[0]).toMatchObject({ status: 'timeout', failureClass: 'timeout' });

    expect(h.core.taskAction(h.task(number).id, { action: 'retry' }, USER).ok).toBe(true);
    expect(h.task(number)).toMatchObject({ state: 'queued', attempts: 0 });
    await h.settle();
    expect(h.task(number).state).toBe('waiting_ci');
    expect(h.claude.calls.filter((call) => call.role === 'implement').at(-1)?.prompt).toContain('The last run was interrupted');
    await h.core.stop();
  });
});
