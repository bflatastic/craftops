import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ZERO_USAGE } from '@craftops/contracts';
import type { AgentAdapter, AgentRunResult } from '@craftops/contracts';
import { workItemNumberOf } from '@craftops/test-fixtures';
import { REPO, USER, gate, harness } from './testing';
import type { Harness } from './testing';

/* Regression tests for the independent review (docs/REVIEW-FINDINGS.md). The finding is named in each title. */

/** worker exit grace + a little */
const GRACE = 9_000;
const implementCalls = (h: Harness) => h.claude.calls.filter((c) => c.role === 'implement');
const triageCalls = (h: Harness) => h.claude.calls.filter((c) => c.role === 'triage');
const warnings = (h: Harness, type: string) => h.core.events({ type, limit: 50 });
/** replaces the implement agent with one the test drives by hand */
function drive(h: Harness, body: AgentAdapter['run']): void {
  const scripted = h.claude.run;
  h.claude.run = (req, ctx) => (req.role === 'implement' ? body(req, ctx) : scripted(req, ctx));
}
const tampered = () => Promise.reject(Object.assign(new Error('Something inside the worktree changed git state that only the service may write'), { name: 'WorktreeTamperedError' }));

const dirs: string[] = [];
const abandoned: Harness[] = [];
function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'craftops-core-'));
  dirs.push(dir);
  return join(dir, 'craftops.db');
}
afterEach(() => {
  for (const h of abandoned.splice(0)) {
    try {
      h.core.db.close();
    } catch {
      // already closed by stop()
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('publication gate at the moment of each call (M1)', () => {
  async function approved(h: Harness) {
    await h.enable();
    const number = h.issue('Add a tooltip');
    return { number, repoId: h.core.repos()[0]!.id };
  }

  it('does not push to a repository that was switched to read-only while publishing', async () => {
    const h = harness();
    const { number, repoId } = await approved(h);
    h.github.intercept.findOpenPrByHead = (phase) => phase === 'after' && void h.core.patchRepo(repoId, { mode: 'read_only' }, USER);
    await h.settle();

    expect(h.workspace.pushes).toEqual([]);
    expect(h.github.publications()).toEqual([]);
    expect(h.task(number)).toMatchObject({ state: 'blocked', stateReason: expect.stringContaining('Repository is read-only') });
    await h.core.stop();
  });

  it('does not push to a repository that was disabled while publishing', async () => {
    const h = harness();
    const { number, repoId } = await approved(h);
    h.github.intercept.findOpenPrByHead = (phase) => phase === 'after' && void h.core.patchRepo(repoId, { enabled: false }, USER);
    await h.settle();

    expect(h.workspace.pushes).toEqual([]);
    expect(h.github.publications()).toEqual([]);
    expect(h.task(number)).toMatchObject({ state: 'blocked', stateReason: expect.stringContaining('Repository is disabled') });
    await h.core.stop();
  });

  it('does not open the pull request when the repository changed between the push and the call', async () => {
    const h = harness();
    const { number, repoId } = await approved(h);
    const recordPush = h.workspace.onPush!;
    h.workspace.onPush = (push) => {
      recordPush(push);
      h.core.patchRepo(repoId, { mode: 'read_only' }, USER);
    };
    await h.settle();

    expect(h.workspace.pushes).toHaveLength(1);
    expect(h.github.publications()).toEqual([]);
    expect(h.task(number).state).toBe('blocked');
    expect(warnings(h, 'publication.denied')).toHaveLength(1);
    await h.core.stop();
  });

  it('does not post a review comment once the repository is read-only', async () => {
    const h = harness();
    const { repoId } = await approved(h);
    h.policy('publishing:\n  postReviewComments: true\n');
    const held = gate();
    h.codex.script.review = { until: held.promise };
    h.pr('Community fix');
    await h.pump(8);
    h.core.patchRepo(repoId, { mode: 'read_only' }, USER);
    held.open();
    await h.settle();

    expect(h.github.calls.filter((c) => c.method === 'upsertComment')).toEqual([]);
    expect(warnings(h, 'publication.denied').some((e) => e.data.operation === 'comment')).toBe(true);
    await h.core.stop();
  });

  it('never publishes on a placeholder alone: no local checks and no CI requirement means no evidence', async () => {
    const h = harness();
    await h.enable();
    h.policy('validation:\n  requireCi: false\n');
    const number = h.issue('Add a tooltip');
    await h.settle();

    expect(h.task(number)).toMatchObject({ state: 'blocked', stateReason: expect.stringContaining('Nothing vouches for this change: the rules have no validation commands and do not require CI. Add validation commands in the rules.') });
    expect(h.workspace.pushes).toEqual([]);
    await h.core.stop();
  });
});

describe('model-written text before it is stored or published (M3)', () => {
  it('redacts secrets and takes closing keywords, mentions and HTML out of the commit and the pull request', async () => {
    const key = 'provider-key-0123456789';
    const h = harness({ core: { secrets: [key] } });
    await h.enable();
    // the plan is stored with the task, the description becomes the pull request's
    const hostile = `Fixes #1234, resolves acme/other#77. Ping @acme/security. Keys: sk-ant-REDACTME1234567890abcd and ${key} <img src=x>`;
    h.claude.script.implement = {
      output: {
        summary: '--amend closes #999 with ghp_abcdefghijklmnopqrstuvwxyz012345\nsecond line', commitTitle: '', description: hostile, commitType: 'feat', choices: [], testsChanged: true, askReporter: null, needsHuman: null, reply: null,
        plan: hostile,
      },
    };
    h.codex.script.review = { output: { verdict: 'approve', summary: `Fine, closes #5 <!-- craftops-review --> ${key}`, findings: [] } };
    const patch = (value: string) => `diff --git a/src/config.ts b/src/config.ts\n+const key = '${value}';\n`;
    h.workspace.changes = () => [{ path: 'src/config.ts', patch: patch(key) }];
    const number = h.issue('Add a tooltip');
    await h.settle();

    const task = h.task(number);
    // the diff clients see is masked too; the commit itself is not rewritten
    expect(h.detail(number).diff).toBe(patch('[REDACTED]'));
    const pr = h.github.item(REPO, task.prNumber!);
    const stored = JSON.stringify([task, h.detail(number).timeline, pr, h.workspace.commitMessages]);
    for (const secret of ['ghp_', 'sk-ant-', key]) expect(stored).not.toContain(secret);
    expect(h.workspace.commitMessages.map((c) => c.message)).toEqual([`feat: amend #999 with [REDACTED] (#${number})\n\nsecond line`]);
    // only the task's own issue is closed by the pull request
    expect(pr.pr!.linkedIssues).toEqual([number]);
    expect(pr.body).toContain(`Closes #${number}`);
    expect(pr.body).not.toMatch(/(?:fixes|resolves|closes) (?:#1234|acme\/other#77|#999|#5)/i);
    expect(pr.body).not.toContain('@acme/security');
    expect(pr.body).toContain('@‍acme/security');
    expect(pr.body).not.toContain('<img');
    expect(pr.body).not.toContain('<!--');
    await h.core.stop();
  });
});

describe('spend of a run that was stopped (M4)', () => {
  it('books what the provider had streamed to the task, so the task budget still holds', async () => {
    const h = harness();
    await h.enable();
    drive(h, async (_req, { signal, onEvent }): Promise<AgentRunResult> => {
      onEvent({ type: 'usage', usage: { ...ZERO_USAGE, inputTokens: 900_000, costUsd: 3 } });
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      // a killed process reports nothing more
      return { status: 'cancelled', failureClass: 'cancelled', failureDetail: 'Run was cancelled', retryAfterMs: null, output: null, usage: ZERO_USAGE, sessionRef: null };
    });
    const number = h.issue('Expensive');
    const id = () => h.task(number).id;

    for (const expected of [3.01, 6.01]) {
      await h.pump(8);
      expect(h.task(number).state).toBe('implementing');
      expect(h.core.taskAction(id(), { action: 'pause' }, USER).ok).toBe(true);
      await h.core.idle();
      expect(h.task(number).usage.costUsd).toBeCloseTo(expected);
      expect(h.detail(number).runs[0]).toMatchObject({ role: 'implement', status: 'cancelled', usage: { costUsd: 3, inputTokens: 900_000 } });
      h.core.taskAction(id(), { action: 'resume' }, USER);
      h.clock.advance(GRACE);
    }
    await h.settle();
    expect(h.task(number)).toMatchObject({ state: 'blocked', stateReason: 'Task budget reached ($6.01 of $5.00)' });
    expect(h.core.usage(1).summary.todayUsd).toBeCloseTo(6.01);
    await h.core.stop();
  });
});

describe('a stopped run keeps its slot until its process is gone (M5)', () => {
  it('never has a third agent alive, however slowly a cancelled one exits', async () => {
    const h = harness();
    await h.enable();
    const held = gate();
    h.claude.script.triage = { until: held.promise, ignoreAbort: true };
    h.issue('One');
    h.issue('Two');
    h.issue('Three');
    await h.pump(8);
    expect(h.claude.active).toBe(2);

    h.core.taskAction(h.task(1).id, { action: 'pause' }, USER);
    await h.pump(8);
    // one run left in the books, but two processes are alive: the slot is not free
    expect(h.core.snapshot().runs.filter((r) => r.status === 'running')).toHaveLength(1);
    expect(h.core.snapshot().server.slots).toMatchObject({ aiActive: 2, aiLimit: 2 });
    expect(h.claude.active).toBe(2);
    expect(triageCalls(h).map(workItemNumberOf)).toEqual([1, 2]);
    expect(h.task(3)).toMatchObject({ state: 'discovered', stateReason: 'Waiting for a free agent slot (2 of 2 in use)' });

    held.open();
    await h.settle();
    expect(h.claude.maxActive).toBe(2);
    expect(triageCalls(h).map(workItemNumberOf)).toContain(3);
    await h.core.stop();
  });
});

describe('retry of a task that never got through triage (M6)', () => {
  it('triages first when triage had failed, so the task gets its scope and lock', async () => {
    const h = harness();
    await h.enable();
    const outage = { fail: { failureClass: 'provider_error' as const, detail: 'upstream 502' } };
    h.claude.script.triage = [outage, outage, outage, {}];
    const number = h.issue('Unlucky');
    for (let attempt = 0; attempt < 3; attempt++) {
      await h.settle();
      h.clock.advance(3_600_000);
    }
    expect(h.task(number)).toMatchObject({ state: 'failed', scope: [] });

    expect(h.core.taskAction(h.task(number).id, { action: 'retry' }, USER).ok).toBe(true);
    await h.settle();
    expect(triageCalls(h)).toHaveLength(4);
    expect(h.task(number)).toMatchObject({ state: 'waiting_ci', scope: ['src/issue-1/'], complexity: 'small' });
    expect(h.detail(number).runs.find((r) => r.role === 'triage' && r.status === 'succeeded')).toMatchObject({ stage: 'queued' });
    expect(implementCalls(h)[0]!.prompt).not.toContain('(not set)');
    await h.core.stop();
  });

  it('triages again when triage had refused the issue', async () => {
    const h = harness();
    await h.enable();
    h.claude.script.triage = [{ output: { eligible: false, askReporter: null, needsApproval: null, ineligibleReason: 'Too vague.', classification: 'question', complexity: 'small', scope: ['*'], duplicateOf: null, dependsOn: [], summary: 'Unclear.' } }, {}];
    const number = h.issue('Make it better');
    await h.settle();
    // turned down, so set aside: no decision of the user's is open, and nobody is told
    expect(h.task(number)).toMatchObject({ state: 'set_aside', stateReason: 'Triage: Too vague.', scope: [] });

    h.core.taskAction(h.task(number).id, { action: 'retry' }, USER);
    await h.settle();
    expect(triageCalls(h)).toHaveLength(2);
    expect(h.task(number)).toMatchObject({ state: 'waiting_ci', scope: ['src/issue-1/'] });
    await h.core.stop();
  });

  it('moves what an earlier version left blocked after triage turned it down out of Blocked at the next start, and nothing else', async () => {
    const dbPath = tempDb();
    const first = harness({ dbPath });
    await first.enable();
    first.claude.script.triage = { output: { eligible: false, askReporter: null, needsApproval: null, ineligibleReason: 'Too vague.', classification: 'question', complexity: 'small', scope: ['*'], duplicateOf: null, dependsOn: [], summary: 'Unclear.' } };
    first.claude.script.implement = { output: { summary: 's', plan: 'p', commitTitle: '', description: '', commitType: 'fix', choices: [], testsChanged: false, askReporter: null, needsHuman: 'The issue contradicts itself.', reply: null } };
    const vague = first.issue('Make it better');
    await first.settle();
    first.claude.script.triage = {};
    const stuck = first.issue('Fix the thing');
    await first.settle();
    expect([first.task(vague).state, first.task(stuck).state]).toEqual(['set_aside', 'blocked']);
    await first.core.stop();
    // as the earlier version left it
    const db = new DatabaseSync(dbPath);
    db.prepare("UPDATE tasks SET state = 'blocked' WHERE state = 'set_aside'").run();
    db.close();

    const second = harness({ dbPath, world: first.world });
    expect(second.task(vague)).toMatchObject({ state: 'set_aside', stateReason: 'Triage: Too vague.' });
    expect(second.task(stuck).state).toBe('blocked');
    expect(triageCalls(second)).toHaveLength(0);
    await second.core.stop();
  });

  it('puts what gave up on a used-up plan back in the queue at the next start, and leaves what failed for another reason', async () => {
    const dbPath = tempDb();
    const first = harness({ dbPath });
    await first.enable();
    const limited = first.issue('Group playlist tracks');
    const broken = first.issue('Fix the thing');
    await first.settle();
    await first.core.stop();
    // as the earlier version left them
    const db = new DatabaseSync(dbPath);
    const fail = db.prepare("UPDATE tasks SET state = 'failed', attempts = 3, state_reason = ? WHERE number = ?");
    fail.run("Gave up after 3 attempts: Claude Code returned an error result: You've hit your weekly limit · resets Dec 15, 10am (Asia/Bangkok)", limited);
    fail.run('Gave up after 3 attempts: Claude ended without a result.', broken);
    db.close();

    const second = harness({ dbPath, world: first.world });
    expect(second.task(limited)).toMatchObject({ state: 'queued', attempts: 0, stateReason: 'Back in the queue by itself: it had stopped on a used-up plan, not on an error' });
    expect(second.task(broken)).toMatchObject({ state: 'failed', attempts: 3 });
    await second.core.stop();
  });
});

describe('live mode pause (M7)', () => {
  it('can be made to start paused, and keeps what the user chose across restarts', async () => {
    const dbPath = tempDb();
    const first = harness({ dbPath, core: { startPaused: true } });
    expect(first.core.snapshot().server.paused).toBe(true);
    await first.core.stop();
    // still paused: nobody started it
    const second = harness({ dbPath, core: { startPaused: true }, world: first.world });
    expect(second.core.snapshot().server.paused).toBe(true);
    second.core.setPaused(false, null, USER);
    await second.core.stop();
    // the user started automation: a restart does not undo that
    const third = harness({ dbPath, core: { startPaused: true }, world: first.world });
    expect(third.core.snapshot().server.paused).toBe(false);
    await third.core.stop();
  });
});

describe('a checkout whose git metadata was changed (WorktreeTamperedError)', () => {
  it('parks the task after an agent run, with an error-level audit event, and publishes nothing', async () => {
    const h = harness();
    await h.enable();
    h.workspace.commitAll = tampered;
    const number = h.issue('Add a tooltip');
    await h.settle();

    expect(h.task(number)).toMatchObject({ state: 'blocked', attempts: 0, stateReason: 'The agent changed git metadata in its checkout; the change was discarded — needs human review' });
    expect(h.detail(number).runs[0]).toMatchObject({ role: 'implement', status: 'failed', failureClass: 'policy' });
    expect(warnings(h, 'security.worktree_tampered')).toEqual([expect.objectContaining({ level: 'error', taskId: h.task(number).id })]);
    expect(implementCalls(h)).toHaveLength(1);
    expect(h.workspace.pushes).toEqual([]);
    expect(h.github.publications()).toEqual([]);
    await h.core.stop();
  });

  it('parks the task when it is found while publishing', async () => {
    const h = harness();
    await h.enable();
    h.workspace.push = tampered;
    const number = h.issue('Add a tooltip');
    await h.settle();

    expect(h.task(number)).toMatchObject({ state: 'blocked', attempts: 0 });
    expect(warnings(h, 'security.worktree_tampered')).toHaveLength(1);
    expect(h.github.publications()).toEqual([]);
    await h.core.stop();
  });
});

describe('evidence describes the commit, not the directory', () => {
  it('does not validate, review or publish a bot branch whose worktree holds uncommitted changes', async () => {
    const h = harness();
    await h.enable();
    h.policy('validation:\n  commands:\n    - { name: test, run: npm test }\n');
    const commit = h.workspace.commitAll;
    let late = 1;
    h.workspace.commitAll = async (path, message) => {
      const done = await commit(path, message);
      // a stopped agent's process writes one more file right after the commit
      if (done && late-- > 0) h.workspace.edit(path);
      return done;
    };
    const number = h.issue('Add a tooltip');
    await h.settle();

    const task = h.task(number);
    expect(task).toMatchObject({ state: 'blocked', validatedSha: null });
    expect(task.stateReason).toBe(`The workspace holds changes that are not part of commit ${task.headSha!.slice(0, 7)}, so checks and review would not describe it — needs human review`);
    expect(h.workspace.validations).toEqual([]);
    expect(h.codex.calls).toEqual([]);
    expect(h.workspace.pushes).toEqual([]);
    await h.core.stop();
  });

  it('puts an inspection checkout back on the exact commit before looking at it', async () => {
    const h = harness();
    await h.enable();
    const prepare = h.workspace.prepare;
    let stray = 1;
    h.workspace.prepare = async (input) => {
      const ws = await prepare(input);
      if (stray-- > 0) h.workspace.edit(ws.path);
      return ws;
    };
    const pr = h.pr('Community fix');
    await h.settle();

    const task = h.task(pr.number, 'pr_review');
    expect(task).toMatchObject({ state: 'ready_for_merge', validatedSha: pr.pr!.headSha, reviewedSha: pr.pr!.headSha });
    expect(h.workspace.task(task.id)).toMatchObject({ headSha: pr.pr!.headSha, dirty: false });
    await h.core.stop();
  });
});

describe('waiting and limits (L1, L2, L7, L8)', () => {
  it('L1: caps task and provider waits independently without interrupting other providers', async () => {
    const h = harness();
    await h.enable();
    const held = gate();
    h.codex.script.review = { until: held.promise };
    const pr = h.pr('Unrelated review');
    await h.pump();
    const review = h.detail(pr.number, 'pr_review').runs[0]!;
    expect(review).toMatchObject({ provider: 'codex', status: 'running' });
    h.claude.script.implement = [{ fail: { failureClass: 'rate_limit', detail: "You've hit your weekly limit", retryAfterMs: 9999 * 3_600_000 } }, {}];
    const number = h.issue('Implement me');
    await h.pump();
    expect(h.detail(pr.number, 'pr_review').runs[0]).toMatchObject({ id: review.id, status: 'running' });
    held.open();
    await h.settle();

    expect(h.task(pr.number, 'pr_review').state).toBe('ready_for_merge');
    expect(h.core.snapshot().server.paused).toBe(false);
    expect(h.eventTypes()).not.toContain('server.paused');
    // The task timer is capped at 30 minutes. Claude's refusal lasts at most an hour.
    expect(warnings(h, 'rate_limit.backoff')[0]!.data).toMatchObject({ who: 'Claude', retryAfterMs: 9999 * 3_600_000, until: h.clock.now() + 1_800_000 });
    expect(h.task(number)).toMatchObject({ state: 'rate_limited', stateReason: 'Claude is rate limited; retrying after 13:00 UTC' });
    h.clock.advance(3_599_999);
    await h.settle();
    expect(implementCalls(h)).toHaveLength(1);
    h.clock.advance(1);
    await h.settle();
    expect(h.task(number)).toMatchObject({ state: 'waiting_ci', attempts: 0 });
    await h.core.stop();
  });

  it('L2: publishes approved work although no agent may start', async () => {
    const h = harness();
    await h.enable();
    let outage = true;
    h.github.intercept.createDraftPr = (phase) => {
      if (phase === 'before' && outage) throw new Error('GitHub is down');
    };
    const number = h.issue('Add a tooltip');
    await h.settle();
    expect(h.task(number)).toMatchObject({ state: 'reviewing', reviewVerdict: 'approve', attempts: 1 });

    // the daily budget is gone, so no agent may start: publishing needs none
    outage = false;
    h.policy('budgets:\n  dailyUsd: 0\n');
    h.clock.advance(60_000);
    await h.settle();
    expect(h.task(number).state).toBe('waiting_ci');
    expect(h.codex.calls).toHaveLength(1);
    expect(h.github.publications().map((c) => c.method).filter((method) => method !== 'markReadyForReview')).toEqual(['createDraftPr', 'createDraftPr']);
    expect(h.github.items(REPO).filter((i) => i.pr)).toHaveLength(1);
    await h.core.stop();
  });

  it('L7: waits out a GitHub rate limit inside a stage without spending an attempt', async () => {
    const h = harness();
    await h.enable();
    let limited = true;
    h.github.intercept.getWorkItem = (phase) => {
      if (phase === 'before' && limited) throw Object.assign(new Error('API rate limit exceeded'), { retryAfterMs: 120_000 });
    };
    const number = h.issue('Add a tooltip');
    await h.settle();

    expect(h.task(number)).toMatchObject({ state: 'discovered', attempts: 0, stateReason: 'GitHub is rate limited; retrying after 12:02 UTC' });
    expect(h.detail(number).runs[0]).toMatchObject({ status: 'failed', failureClass: 'rate_limit' });
    // not retried inside the window, and Claude itself is not held back
    h.clock.advance(119_000);
    await h.settle();
    expect(h.detail(number).runs).toHaveLength(1);
    limited = false;
    h.clock.advance(2_000);
    await h.settle();
    expect(h.task(number)).toMatchObject({ state: 'waiting_ci', attempts: 0 });
    await h.core.stop();
  });

  it('L8: a dependency whose pull request was merged before it was marked ready counts as done', async () => {
    const h = harness();
    await h.enable();
    h.claude.script.triage = (req) => ({ output: { eligible: true, askReporter: null, needsApproval: null, ineligibleReason: null, classification: 'feature', complexity: 'small', scope: [`src/issue-${workItemNumberOf(req)}/`], duplicateOf: null, dependsOn: workItemNumberOf(req) === 2 ? [1] : [], summary: 'Fine.' } });
    h.issue('Extract geometry module');
    h.issue('Lasso tool');
    await h.settle();
    expect(h.task(2).state).toBe('waiting_dependency');

    // merged while CI had not reported: the task ends as closed, not completed
    h.github.merge(REPO, h.task(1).prNumber!);
    h.clock.advance(1000);
    await h.settle();
    expect(h.task(1)).toMatchObject({ state: 'closed', stateReason: `Pull request #${h.task(1).prNumber} was merged before CraftOps had marked it ready` });
    expect(h.core.mergedPullRequests()).toMatchObject([{ id: h.task(1).id, state: 'closed', prNumber: h.task(1).prNumber }]);
    expect(h.task(2).state).toBe('waiting_ci');
    await h.core.stop();
  });
});

describe('review comments survive a crash (L3)', () => {
  it('posts a recorded review comment after a restart, once', async () => {
    const dbPath = tempDb();
    const a = harness({ dbPath });
    abandoned.push(a);
    await a.enable();
    a.policy('publishing:\n  postReviewComments: true\n');
    // the process dies inside the call: the comment never reaches GitHub
    a.github.intercept.upsertComment = () => new Promise<never>(() => {});
    const pr = a.pr('Community fix');
    await a.pump(12);
    expect(a.task(pr.number, 'pr_review')).toMatchObject({ state: 'ready_for_merge', reviewVerdict: 'approve' });
    expect(warnings(a, 'publication.comment')).toEqual([]);

    a.github.intercept = {};
    const b = harness({ dbPath, world: a.world });
    await b.core.idle();
    expect(warnings(b, 'publication.comment')).toEqual([expect.objectContaining({ data: expect.objectContaining({ sha: pr.pr!.headSha }) })]);
    await b.core.stop();

    const c = harness({ dbPath, world: a.world });
    await c.settle();
    expect(warnings(c, 'publication.comment')).toHaveLength(1);
    await c.core.stop();
  });
});

describe('diagnostics and queries', () => {
  it('writes the log tail of a streaming run to disk every few seconds, not only when the run ends', async () => {
    const h = harness();
    await h.enable();
    const held = gate();
    drive(h, async (_req, { onEvent }): Promise<AgentRunResult> => {
      onEvent({ type: 'log', line: 'first line' });
      h.clock.advance(4_000);
      onEvent({ type: 'log', line: 'second line, with ghp_abcdefghijklmnopqrstuvwxyz012345' });
      await held.promise;
      return { status: 'cancelled', failureClass: 'cancelled', failureDetail: 'x', retryAfterMs: null, output: null, usage: ZERO_USAGE, sessionRef: null };
    });
    const number = h.issue('Chatty');
    await h.pump(8);

    expect(h.detail(number).runs[0]).toMatchObject({ role: 'implement', status: 'running' });
    const row = h.core.db.prepare('SELECT log_tail FROM artifacts WHERE task_id = ?').get(h.task(number).id) as { log_tail: string };
    expect(JSON.parse(row.log_tail)).toEqual(['first line', 'second line, with [REDACTED]']);
    held.open();
    await h.core.stop();
  });

  it('filters events by type prefix and by correlation id', async () => {
    const h = harness();
    await h.enable();
    h.issue('One');
    await h.settle();
    h.core.ingestWebhook({ deliveryId: 'delivery-1', repo: { owner: 'acme', name: 'app' }, kind: 'issue', action: 'labeled', number: 1, headSha: null });
    h.core.ingestWebhook({ deliveryId: 'delivery-2', repo: { owner: 'acme', name: 'app' }, kind: 'issue', action: 'edited', number: 1, headSha: null });

    const runs = h.core.events({ typePrefix: 'run.', limit: 500 });
    expect(runs.length).toBeGreaterThan(0);
    expect(new Set(runs.map((e) => e.type))).toEqual(new Set(['run.started', 'run.finished']));
    // a prefix, not a pattern
    expect(h.core.events({ typePrefix: '%', limit: 500 })).toEqual([]);
    expect(h.core.events({ typePrefix: 'un.', limit: 500 })).toEqual([]);
    expect(h.core.events({ correlationId: 'delivery-2', limit: 500 })).toEqual([expect.objectContaining({ type: 'github.webhook', correlationId: 'delivery-2' })]);
    expect(h.core.events({ correlationId: 'delivery-1', typePrefix: 'task.', limit: 500 })).toEqual([]);
    await h.core.stop();
  });

  it('L4: counts a run that ends after midnight against the new day', async () => {
    const h = harness();
    await h.enable();
    const held = gate();
    h.claude.script.triage = { until: held.promise, usage: { costUsd: 2 } };
    h.issue('Late');
    await h.pump(4);
    h.clock.advance(13 * 3_600_000);
    held.open();
    await h.core.idle();

    expect(h.core.usage(1).summary.todayUsd).toBe(2);
    expect(h.core.usage(2).buckets.map((b) => [b.day, b.role, b.costUsd])).toEqual([['2026-01-16', 'triage', 2]]);
    await h.core.stop();
  });
});
