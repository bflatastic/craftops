import { describe, expect, it } from 'vitest';
import type { TaskState } from '@craftops/contracts';
import { REPO, USER, gate, harness } from './testing';
import type { Harness } from './testing';

const short = (sha: string) => sha.slice(0, 7);
const transitions = (h: Harness, number: number, kind: 'issue' | 'pr_review' = 'issue') =>
  h.detail(number, kind).timeline.filter((e) => e.type === 'task.transition').map((e) => e.data.to as TaskState);
const reviews = (h: Harness) => h.codex.calls.filter((c) => c.role === 'review').length;
const NOT_READY: TaskState[] = ['ready_for_merge', 'completed'];

describe('independent CI reads', () => {
  async function ready(count: number) {
    const h = harness();
    await h.enable();
    const prs = Array.from({ length: count }, (_, i) => h.pr(`Change ${i + 1}`));
    await h.settle();
    h.policy('publishing:\n  autoMergeReviewedPrs: true\n');
    const merged = () => h.github.publications().filter((call) => call.method === 'mergePullRequest').map((call) => call.args[1]);
    return { h, prs, merged };
  }

  it('overlaps only two reads, applies results in order and merges serially', async () => {
    const { h, prs, merged } = await ready(5);
    const getChecks = h.github.getChecks;
    const merge = h.github.mergePullRequest;
    let reads = 0, active = 0, peak = 0, merging = 0, peakMerges = 0;
    const second = gate();
    h.github.getChecks = async (...args) => {
      const index = ++reads;
      peak = Math.max(peak, ++active);
      const checks = await getChecks(...args);
      if (index === 1) await second.promise;
      if (index === 2) second.open();
      active--;
      return checks;
    };
    h.github.mergePullRequest = async (...args) => {
      peakMerges = Math.max(peakMerges, ++merging);
      const result = await merge(...args);
      merging--;
      return result;
    };
    await h.round();
    expect({ reads, peak, peakMerges }).toEqual({ reads: 5, peak: 2, peakMerges: 1 });
    expect(merged()).toEqual(prs.map((pr) => pr.number));
    await h.core.stop();
  });

  it.each(['CI', 'mergeability'])('holds a PR with unreadable %s without starving later PRs or trusting stale checks', async (read) => {
    const { h, prs, merged } = await ready(3);
    const first = prs[0]!;
    const { getChecks, getWorkItem } = h.github;
    h.clock.advance(5 * 60_000);
    if (read === 'CI') {
      h.github.getChecks = async (...args) => {
        if (args[1] === first.pr!.headSha) throw new Error('502 Gateway error');
        return getChecks(...args);
      };
    } else {
      h.github.getWorkItem = async (...args) => {
        if (args[1] === first.number) throw new Error('502 Gateway error');
        return getWorkItem(...args);
      };
    }
    await h.round();
    expect(merged()).toEqual(prs.slice(1).map((pr) => pr.number));
    expect(h.task(first.number, 'pr_review')).toMatchObject({ state: 'waiting_ci', stateReason: expect.stringContaining('502 Gateway error') });
    expect(h.core.repos()[0]?.health).toBe('ok');
    Object.assign(h.github, { getChecks, getWorkItem });
    await h.round();
    expect(merged().at(-1)).toBe(first.number);
    await h.core.stop();
  });

  it('discards an in-flight result when the operator pauses and resumes the same commit', async () => {
    const { h, prs, merged } = await ready(2);
    const task = h.task(prs[0]!.number, 'pr_review');
    const reading = gate(), release = gate();
    h.github.intercept.getChecks = async () => {
      reading.open();
      await release.promise;
    };
    const pass = h.round();
    await reading.promise;
    h.core.taskAction(task.id, { action: 'pause' }, USER);
    h.core.taskAction(task.id, { action: 'resume' }, USER);
    release.open();
    await pass;
    expect(merged()).toEqual([prs[1]!.number]);
    expect(h.task(task.number, 'pr_review').state).toBe('ready_for_merge');
    await h.round();
    expect(merged().at(-1)).toBe(task.number);
    await h.core.stop();
  });

  it('stops after a rate-limited batch and respects GitHub’s retry deadline', async () => {
    const { h, prs, merged } = await ready(4);
    const getChecks = h.github.getChecks;
    let reads = 0;
    h.github.getChecks = async (...args) => {
      if (++reads === 1) throw Object.assign(new Error('GitHub rate limit'), { retryAfterMs: 90_000 });
      return getChecks(...args);
    };
    await h.round();
    h.clock.advance(89_999);
    await h.round();
    expect(reads).toBe(2);
    expect(merged()).toEqual([]);
    h.clock.advance(1);
    await h.round();
    expect(merged()).toEqual(prs.map((pr) => pr.number));
    await h.core.stop();
  });

  it('stops reading and discards the batch if the repository is disabled mid-read', async () => {
    const { h, prs, merged } = await ready(3);
    const repo = h.core.repos()[0]!;
    const getChecks = h.github.getChecks;
    let reads = 0;
    h.github.getChecks = async (...args) => {
      if (++reads === 2) h.core.patchRepo(repo.id, { enabled: false }, USER);
      return getChecks(...args);
    };
    h.github.setChecks(REPO, prs[0]!.pr!.headSha, [{ name: 'ci/test', status: 'failed' }]);
    await h.round();
    expect(reads).toBe(2);
    expect(merged()).toEqual([]);
    expect(h.task(prs[0]!.number, 'pr_review').state).toBe('ready_for_merge');
    await h.core.stop();
  });
});

describe('CI decides "ready" (H1, H2)', () => {
  it('never marks a community PR ready while a required check is missing, pending or failed', async () => {
    const h = harness();
    await h.enable();
    const pr = h.github.addPr(REPO, { title: 'Fix ruler labels', author: 'mika' });
    const sha = pr.pr!.headSha;
    const task = () => h.task(pr.number, 'pr_review');

    // approved, but CI has said nothing yet
    await h.settle();
    expect(task()).toMatchObject({ state: 'waiting_ci', reviewVerdict: 'approve', reviewedSha: sha, stateReason: `Waiting for CI: no checks reported yet for ${short(sha)}. If this repository has no CI, turn off validation.requireCi in its rules and add validation commands there` });

    h.github.setChecks(REPO, sha, [{ name: 'ci/test', status: 'failed' }, { name: 'ci/build', status: 'pending' }]);
    await h.settle();
    expect(task()).toMatchObject({ state: 'waiting_ci', stateReason: `CI failed on ${short(sha)}: ci/test — waiting for a new commit` });
    // nothing here may fix it (the rules are the defaults): once the other check has finished, the reason says so
    h.github.setChecks(REPO, sha, [{ name: 'ci/test', status: 'failed' }, { name: 'ci/build' }]);
    await h.settle();
    await h.settle();
    expect(task()).toMatchObject({ state: 'waiting_ci', stateReason: `CI failed on ${short(sha)}: ci/test — not fixed by CraftOps, waiting for a new commit` });
    expect(h.claude.calls).toEqual([]);

    h.github.setChecks(REPO, sha, [{ name: 'ci/test' }, { name: 'ci/build', status: 'pending' }]);
    await h.settle();
    expect(task()).toMatchObject({ state: 'waiting_ci', stateReason: 'Waiting for CI: ci/build still running' });
    expect(transitions(h, pr.number, 'pr_review')).not.toContain('ready_for_merge');

    // a failed optional check does not hold it back; the review is not repeated
    h.github.setChecks(REPO, sha, [{ name: 'ci/test' }, { name: 'ci/build' }, { name: 'lint', status: 'failed', required: false }]);
    await h.settle();
    expect(task()).toMatchObject({ state: 'ready_for_merge', stateReason: `Review and CI passed on ${short(sha)} — ready for a maintainer`, reviewedSha: sha });
    expect(reviews(h)).toBe(1);
    await h.core.stop();
  });

  it('does not wait for CI when the rules do not require it', async () => {
    const h = harness();
    await h.enable();
    h.policy('validation:\n  requireCi: false\n');
    const pr = h.github.addPr(REPO, { title: 'Fix ruler labels', author: 'mika' });
    await h.settle();
    expect(h.task(pr.number, 'pr_review')).toMatchObject({ state: 'ready_for_merge', stateReason: `Review passed on ${short(pr.pr!.headSha)} — ready for a maintainer` });
    await h.core.stop();
  });

  it('takes "ready" back when a required check of the same commit turns pending or fails later', async () => {
    const h = harness();
    await h.enable();
    const pr = h.pr('Community fix');
    const issue = h.issue('Add a tooltip');
    await h.settle();
    const first = h.task(issue).headSha!;
    // one required check passed, the other has not reported: the GitHub port lists it as pending
    h.github.setChecks(REPO, first, [{ name: 'build' }, { name: 'test', status: 'pending' }]);
    await h.settle();
    expect(h.task(issue)).toMatchObject({ state: 'waiting_ci', stateReason: 'Waiting for CI: test still running' });
    h.github.setChecks(REPO, first, [{ name: 'build' }, { name: 'test' }]);
    await h.settle();
    expect(h.task(issue).state).toBe('ready_for_merge');
    expect(h.task(pr.number, 'pr_review').state).toBe('ready_for_merge');

    // a re-run starts on the contributor's commit: no longer ready, and no new review of the same commit
    h.github.setChecks(REPO, pr.pr!.headSha, [{ name: 'ci/test', status: 'pending' }]);
    await h.settle();
    expect(h.task(pr.number, 'pr_review')).toMatchObject({ state: 'waiting_ci', stateReason: 'Waiting for CI: ci/test still running' });
    expect(h.detail(pr.number, 'pr_review').timeline.some((e) => e.data.from === 'ready_for_merge' && e.data.to === 'waiting_ci')).toBe(true);
    expect(reviews(h)).toBe(2);
    h.github.setChecks(REPO, pr.pr!.headSha, [{ name: 'ci/test' }]);
    await h.settle();
    expect(h.task(pr.number, 'pr_review').state).toBe('ready_for_merge');

    // the same on the bot's own commit: it waits for CI again, and the work is not redone
    h.github.setChecks(REPO, first, [{ name: 'build' }, { name: 'test', status: 'pending' }]);
    await h.settle();
    expect(h.task(issue)).toMatchObject({ state: 'waiting_ci', headSha: first, stateReason: 'Waiting for CI: test still running' });
    expect(reviews(h)).toBe(2);
    h.github.setChecks(REPO, first, [{ name: 'build' }, { name: 'test' }]);
    await h.settle();
    expect(h.task(issue).state).toBe('ready_for_merge');

    // a required check fails after "ready" on the bot's own commit: it goes back for a revision
    h.github.setChecks(REPO, first, [{ name: 'build' }, { name: 'test', status: 'failed' }]);
    await h.settle();
    const revised = h.task(issue);
    expect(revised).toMatchObject({ state: 'waiting_ci', revision: 1 });
    expect(revised.headSha).not.toBe(first);
    expect(h.detail(issue).timeline.some((e) => e.data.from === 'ready_for_merge' && e.data.to === 'queued' && e.data.reason === `CI failed on ${short(first)}: test`)).toBe(true);
    await h.core.stop();
  });
});

describe("commits someone else pushes to the bot's branch (H3)", () => {
  async function published(h: Harness) {
    await h.enable();
    const issue = h.issue('Add a tooltip');
    await h.settle();
    const task = h.task(issue);
    h.github.setChecks(REPO, task.headSha!, [{ name: 'build' }]);
    return { issue, first: task.headSha!, prNumber: task.prNumber! };
  }

  it('is never merge-ready on a commit it has not validated and reviewed, and never overwrites the branch', async () => {
    const h = harness();
    const { issue, first, prNumber } = await published(h);
    const second = h.github.movePrHead(REPO, prNumber);
    h.github.setChecks(REPO, second, [{ name: 'build' }]);

    await h.core.tick();
    const stale = h.detail(issue);
    expect(stale.task).toMatchObject({ headSha: second, reviewedSha: first, validatedSha: first });
    expect(stale.reviewStale).toBe(true);
    expect(['ready_for_merge', 'waiting_ci']).not.toContain(stale.task.state);
    expect(h.core.events({ type: 'task.foreign_commit', limit: 5 })).toEqual([expect.objectContaining({ level: 'warn', data: { previousSha: first, sha: second } })]);

    await h.settle();
    const { task, reviewStale, runs } = h.detail(issue);
    expect(task).toMatchObject({ state: 'ready_for_merge', headSha: second, validatedSha: second, reviewedSha: second, reviewVerdict: 'approve', stateReason: `CI passed on ${short(second)} — ready for a human to review and merge` });
    expect(reviewStale).toBe(false);
    expect(transitions(h, issue).filter((to) => NOT_READY.includes(to))).toEqual(['ready_for_merge']);
    // inspected read-only: no agent wrote, nothing ran on the host, nothing was pushed or opened
    expect(h.claude.calls.filter((c) => c.role === 'implement')).toHaveLength(1);
    expect(runs.filter((r) => r.role === 'review' && r.sha === second)).toHaveLength(1);
    expect(h.workspace.validations).toEqual([]);
    expect(h.workspace.pushes.map((p) => p.sha)).toEqual([first]);
    expect(h.github.publications().map((c) => c.method)).toEqual(['createDraftPr', 'markReadyForReview']);
    await h.core.stop();
  });

  it('parks the task instead of changing a commit it did not make', async () => {
    const h = harness();
    const { issue, prNumber } = await published(h);
    h.codex.script.review = { output: { verdict: 'request_changes', summary: 'No.', findings: [{ severity: 'major', file: null, line: null, title: 'Wrong', rationale: 'It is.', suggestion: null }] } };
    const second = h.github.movePrHead(REPO, prNumber);
    await h.settle();

    const task = h.task(issue);
    expect(task).toMatchObject({ state: 'blocked', headSha: second, reviewedSha: second, reviewVerdict: 'request_changes' });
    expect(task.stateReason).toContain('CraftOps did not make this commit, so it will not change it');
    expect(h.claude.calls.filter((c) => c.role === 'implement')).toHaveLength(1);
    expect(h.workspace.pushes).toHaveLength(1);
    await h.core.stop();
  });
});

describe('pull requests that say they fix a tracked issue (H4)', () => {
  it('ignores the link from an account without write access, and from a draft', async () => {
    const h = harness();
    await h.enable();
    const held = gate();
    h.claude.script.implement = { until: held.promise };
    const issue = h.issue('Add a tooltip');
    await h.pump(8);
    expect(h.task(issue).state).toBe('implementing');

    h.github.addPr(REPO, { title: 'Junk', author: 'mallory', authorAssociation: 'NONE', draft: true, pr: { isFork: true, linkedIssues: [issue] } });
    h.github.addPr(REPO, { title: 'Drive-by', author: 'mika', authorAssociation: 'CONTRIBUTOR', pr: { isFork: true, linkedIssues: [issue] } });
    h.github.addPr(REPO, { title: 'Not ready', author: 'maintainer', authorAssociation: 'MEMBER', draft: true, pr: { linkedIssues: [issue] } });
    await h.pump(4);
    expect(h.task(issue).state).toBe('implementing');
    expect(h.detail(issue).runs[0]).toMatchObject({ role: 'implement', status: 'running' });

    held.open();
    await h.settle();
    expect(h.task(issue).state).toBe('waiting_ci');
    await h.core.stop();
  });

  it("parks work in progress for a maintainer's pull request and continues when that closes unmerged", async () => {
    const h = harness();
    await h.enable();
    const held = gate();
    h.claude.script.implement = [{ until: held.promise }, {}];
    const issue = h.issue('Add a tooltip');
    await h.pump(8);
    const pr = h.github.addPr(REPO, { title: 'Tooltip, by hand', author: 'maintainer', authorAssociation: 'MEMBER', pr: { linkedIssues: [issue] } });
    await h.pump(4);

    const parked = h.task(issue);
    expect(parked).toMatchObject({ state: 'blocked', stateReason: `Pull request #${pr.number} already addresses this issue (${pr.url}) — retry to continue anyway, or cancel this task` });
    held.open();
    await h.settle();
    expect(h.task(issue).state).toBe('blocked');

    h.github.close(REPO, pr.number);
    // past the grace period of the worker that was stopped when the task was parked
    h.clock.advance(9_000);
    await h.settle();
    const resumed = h.task(issue);
    expect(resumed).toMatchObject({ id: parked.id, state: 'waiting_ci' });
    expect(h.detail(issue).timeline.some((e) => e.data.reason === `Pull request #${pr.number} no longer covers this issue — continuing`)).toBe(true);
    await h.core.stop();
  });

  it('sets aside work that has not started, and picks it up again as a new task when the pull request closes unmerged', async () => {
    const h = harness();
    await h.enable();
    h.core.setPaused(true, null, USER);
    const issue = h.issue('Add a tooltip');
    await h.round();
    const original = h.task(issue);
    expect(original.state).toBe('discovered');

    const pr = h.github.addPr(REPO, { title: 'Tooltip, by hand', author: 'maintainer', authorAssociation: 'OWNER', pr: { linkedIssues: [issue] } });
    await h.round();
    expect(h.core.taskDetail(original.id)!.task).toMatchObject({ state: 'superseded', stateReason: `Pull request #${pr.number} already addresses this issue` });
    await h.round();
    expect(h.tasks().filter((t) => t.kind === 'issue')).toHaveLength(1);

    h.github.close(REPO, pr.number);
    h.clock.advance(1000);
    await h.round();
    const again = h.task(issue);
    expect(again).toMatchObject({ id: `${original.id}-r2`, state: 'discovered' });
    expect(h.core.taskDetail(original.id)!.task.state).toBe('superseded');
    // and only once
    await h.round();
    expect(h.tasks().filter((t) => t.kind === 'issue')).toHaveLength(2);
    await h.core.stop();
  });

  it('stays set aside when the pull request was merged', async () => {
    const h = harness();
    await h.enable();
    h.core.setPaused(true, null, USER);
    const issue = h.issue('Add a tooltip');
    await h.round();
    const pr = h.github.addPr(REPO, { title: 'Tooltip, by hand', author: 'maintainer', authorAssociation: 'MEMBER', pr: { linkedIssues: [issue] } });
    await h.round();
    // merged without closing the issue (the link was not a closing keyword on the default branch)
    Object.assign(h.github.item(REPO, pr.number), { state: 'closed', merged: true, updatedAt: new Date(h.clock.now() + 1).toISOString() });
    h.clock.advance(1000);
    await h.round();
    await h.round();
    expect(h.tasks().filter((t) => t.kind === 'issue').map((t) => t.state)).toEqual(['superseded']);
    await h.core.stop();
  });
});

describe('eligibility is decided again on every pass (H5)', () => {
  it('a blocked label stops a tracked PR, and a push does not undo it', async () => {
    const h = harness();
    await h.enable();
    const pr = h.pr('Community fix');
    await h.settle();
    const task = () => h.task(pr.number, 'pr_review');
    expect(task().state).toBe('ready_for_merge');

    h.github.update(REPO, pr.number, { labels: ['security'] });
    await h.settle();
    expect(task()).toMatchObject({ state: 'blocked', stateReason: 'No longer eligible: Carries the blocked label "security"', labels: ['security'] });

    const second = h.github.movePrHead(REPO, pr.number);
    h.github.setChecks(REPO, second, [{ name: 'ci/test' }]);
    h.clock.advance(1000);
    await h.settle();
    expect(task()).toMatchObject({ state: 'blocked', headSha: second });
    expect(reviews(h)).toBe(1);
    // a retry cannot put it back either
    expect(h.core.taskAction(task().id, { action: 'retry' }, USER)).toMatchObject({ ok: false, error: expect.stringContaining('No longer eligible') });

    // once the label is gone it continues by itself, on the current commit
    h.github.update(REPO, pr.number, { labels: [] });
    await h.settle();
    expect(task()).toMatchObject({ state: 'ready_for_merge', reviewedSha: second });
    expect(h.detail(pr.number, 'pr_review').timeline.some((e) => e.data.reason === 'Eligible again: Open community pull request')).toBe(true);
    expect(reviews(h)).toBe(2);
    await h.core.stop();
  });

  it('a blocked label and a push that arrive together still block', async () => {
    const h = harness();
    await h.enable();
    const pr = h.pr('Community fix');
    await h.settle();
    h.github.update(REPO, pr.number, { labels: ['wontfix'] });
    h.github.movePrHead(REPO, pr.number);
    h.clock.advance(1000);
    await h.settle();
    expect(h.task(pr.number, 'pr_review')).toMatchObject({ state: 'blocked', stateReason: 'No longer eligible: Carries the blocked label "wontfix"' });
    expect(reviews(h)).toBe(1);
    await h.core.stop();
  });

  it('a push does not release a task that was parked for a human', async () => {
    const h = harness();
    await h.enable();
    h.codex.script.review = { output: { verdict: 'needs_human', summary: 'Touches billing.', findings: [] } };
    const pr = h.pr('Community fix');
    await h.settle();
    expect(h.task(pr.number, 'pr_review').state).toBe('blocked');
    const second = h.github.movePrHead(REPO, pr.number);
    h.clock.advance(1000);
    await h.settle();
    expect(h.task(pr.number, 'pr_review')).toMatchObject({ state: 'blocked', headSha: second, stateReason: 'The reviewer asks for a human: Touches billing.' });
    expect(reviews(h)).toBe(1);
    await h.core.stop();
  });

  it('stops an issue whose trusted label was removed, or whose pull request became a draft', async () => {
    const h = harness();
    await h.enable();
    const held = gate();
    h.claude.script.implement = { until: held.promise };
    const issue = h.issue('Add a tooltip');
    const pr = h.pr('Community fix');
    await h.pump(8);
    expect(h.task(issue).state).toBe('implementing');

    h.github.update(REPO, issue, { labels: [] });
    h.github.update(REPO, pr.number, { draft: true });
    await h.pump(4);
    expect(h.task(issue)).toMatchObject({ state: 'blocked', stateReason: expect.stringMatching(/^No longer eligible: Needs a trusted label/) });
    expect(h.detail(issue).runs[0]).toMatchObject({ role: 'implement', status: 'cancelled' });
    expect(h.task(pr.number, 'pr_review')).toMatchObject({ state: 'blocked', stateReason: 'No longer eligible: Draft pull requests are not reviewed' });
    held.open();
    await h.core.stop();
  });
});

describe('reopened issues and pull requests', () => {
  it('gets a new task, with the finished one kept as history', async () => {
    const h = harness();
    await h.enable();
    const issue = h.issue('Add a tooltip');
    const pr = h.pr('Community fix');
    await h.settle();
    const first = { issue: h.task(issue), pr: h.task(pr.number, 'pr_review') };

    h.github.close(REPO, issue);
    h.github.close(REPO, pr.number);
    await h.settle();
    expect(h.task(issue)).toMatchObject({ id: first.issue.id, state: 'closed', stateReason: 'Issue was closed on GitHub' });
    expect(h.task(pr.number, 'pr_review')).toMatchObject({ id: first.pr.id, state: 'closed' });

    h.github.update(REPO, issue, { state: 'open' });
    h.github.update(REPO, pr.number, { state: 'open' });
    await h.core.tick();
    expect(h.core.events({ type: 'task.admitted', limit: 2 }).map((e) => e.data.previousTaskId).sort()).toEqual([first.issue.id, first.pr.id].sort());
    await h.settle();

    // new work on its own branch and in its own pull request: the first one is still open
    const again = h.task(issue);
    expect(again).toMatchObject({ id: `${first.issue.id}-r2`, state: 'waiting_ci', attempts: 0, revision: 0, branch: `${first.issue.branch}-r2` });
    expect(again.prNumber).not.toBe(first.issue.prNumber);
    expect(h.task(pr.number, 'pr_review')).toMatchObject({ id: `${first.pr.id}-r2`, state: 'ready_for_merge' });
    expect(h.core.taskDetail(first.issue.id)!.task.state).toBe('closed');
    expect(h.claude.calls.filter((c) => c.role === 'triage')).toHaveLength(2);

    // a second reopen counts on
    h.github.close(REPO, pr.number);
    await h.settle();
    h.github.update(REPO, pr.number, { state: 'open' });
    await h.settle();
    expect(h.task(pr.number, 'pr_review').id).toBe(`${first.pr.id}-r3`);
    await h.core.stop();
  });

  it('leaves a task an operator cancelled alone, and an item that is no longer eligible', async () => {
    const h = harness();
    await h.enable();
    h.core.setPaused(true, null, USER);
    const cancelled = h.issue('Not wanted');
    const unlabelled = h.issue('Label goes away');
    await h.round();
    h.core.taskAction(h.task(cancelled).id, { action: 'cancel' }, USER);
    h.github.close(REPO, unlabelled);
    await h.round();
    h.github.update(REPO, unlabelled, { state: 'open', labels: [] });
    await h.round();
    await h.round();
    expect(h.tasks().map((t) => [t.number, t.state])).toEqual([[cancelled, 'cancelled'], [unlabelled, 'closed']].sort());
    await h.core.stop();
  });

  it('asks GitHub when the item of an older task was opened, which nothing recorded then', async () => {
    const h = harness();
    await h.enable();
    const number = h.issue('Picked up before the opening day was kept');
    await h.settle();
    h.core.db.exec('UPDATE tasks SET opened_at = NULL');
    expect(h.task(number).openedAt).toBeNull();
    await h.round();
    expect(h.task(number).openedAt).toBe(h.github.item(REPO, number).createdAt);
    await h.core.stop();
  });

  it('checks several review replies together without fetching the full discussions or flooding GitHub', async () => {
    const h = harness();
    await h.enable();
    h.codex.script.review = { output: { verdict: 'request_changes', summary: 'Fix needed.', findings: [{ severity: 'blocking', file: 'src/list.ts', line: 3, title: 'Empty list', rationale: 'The index is invalid.', suggestion: 'Add a guard.' }] } };
    const prs = Array.from({ length: 6 }, (_, n) => h.pr(`Fix list ${n}`));
    await h.settle();
    h.clock.advance(60_000);
    for (const pr of prs) h.github.say(REPO, pr.number, 'someone-else', 'Following.');
    const comments = h.github.getIssueComments;
    let active = 0, peak = 0, reads = 0, discussions = 0;
    h.github.getIssueComments = async (...args) => {
      reads++;
      peak = Math.max(peak, ++active);
      const result = await comments(...args);
      active--;
      return result;
    };
    h.github.getPullRequestDiscussion = async () => { discussions++; return []; };
    await h.round();
    expect({ reads, peak, discussions }).toEqual({ reads: 6, peak: 4, discussions: 0 });
    expect(reviews(h)).toBe(6);
    await h.core.stop();
  });

  it('reviews a pull request again when its author answers the review without pushing, and reads the answer', async () => {
    const h = harness();
    await h.enable();
    h.codex.script.review = { output: { verdict: 'request_changes', summary: 'One thing.', findings: [{ severity: 'blocking', file: 'src/ruler.ts', line: 3, title: 'Must fix', rationale: 'The label overlaps.', suggestion: 'Clip it.' }] } };
    const pr = h.pr('Fix ruler labels');
    await h.settle();
    expect(h.task(pr.number, 'pr_review').state).toBe('changes_requested');
    const reviews = () => h.codex.calls.filter((call) => call.role === 'review');
    expect(reviews()).toHaveLength(1);

    // somebody else's comment, and the author's replies in other threads, start nothing
    h.clock.advance(60_000);
    h.github.say(REPO, pr.number, 'someone-else', 'I agree with the review.');
    await h.settle();
    expect(reviews()).toHaveLength(1);

    h.clock.advance(60_000);
    h.github.say(REPO, pr.number, 'mika', 'That is handled in src/ruler.ts already: the label is clipped.');
    await h.settle();
    expect(reviews()).toHaveLength(2);
    expect(reviews()[1]!.prompt).toContain('That is handled in src/ruler.ts already');
    expect(h.detail(pr.number, 'pr_review').timeline.map((e) => e.message)).toContain(`#${pr.number} changes_requested → queued: @mika answered the review — reviewing it again`);
    // the same answer starts no third review
    expect(h.task(pr.number, 'pr_review').state).toBe('changes_requested');
    await h.round();
    await h.settle();
    expect(reviews()).toHaveLength(2);
    await h.core.stop();
  });
});
