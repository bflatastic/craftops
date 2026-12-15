import { describe, expect, it, onTestFinished } from 'vitest';
import { REPO, USER, harness } from './testing';

const refused = () => Object.assign(new Error('Pull request is not mergeable'), { status: 405 });

/** Enable automatic merging only after approval, so the next round is the first attempt. */
async function approved(skipCi = false) {
  const h = harness();
  onTestFinished(() => h.core.stop());
  await h.enable();
  const pr = h.pr('Fix snapped ruler labels');
  const head = pr.pr!.headSha;
  const task = () => h.task(pr.number, 'pr_review');
  const merges = () => h.github.calls.filter((c) => c.method === 'mergePullRequest').map((c) => c.args.slice(1));
  if (skipCi) h.github.setChecks(REPO, head, [{ name: 'main-check', status: 'pending' }]);
  await h.settle();
  if (skipCi) expect(h.core.taskAction(task().id, { action: 'skip_ci' }, USER).ok).toBe(true);
  expect(task()).toMatchObject({ state: 'ready_for_merge', baseRef: 'main', validatedSha: head, reviewedSha: head, reviewVerdict: 'approve' });
  h.policy('publishing:\n  autoMergeReviewedPrs: true\n');
  return { h, pr, head, task, merges };
}

describe('merging a reviewed target', () => {
  it('discards approval, check evidence and an operator CI skip when the same head targets another branch', async () => {
    const { h, pr, head, task, merges } = await approved(true);
    const detail = () => h.detail(pr.number, 'pr_review');
    const getChecks = h.github.getChecks;
    let beforeValidation: ReturnType<typeof detail> | undefined;
    h.github.getChecks = async (...args) => {
      beforeValidation ??= detail();
      return getChecks(...args);
    };
    pr.pr!.baseRef = 'release';
    h.github.setChecks(REPO, head, [{ name: 'release-check', status: 'pending' }]);
    await h.round();
    expect(beforeValidation).toMatchObject({
      task: { state: 'validating', baseRef: 'release', headSha: head, validatedSha: null, reviewedSha: null, reviewVerdict: null },
      checks: [],
    });
    expect(h.codex.calls).toHaveLength(1);
    expect(merges()).toEqual([]);
    await h.settle();
    expect(task()).toMatchObject({ state: 'waiting_ci', reviewedSha: head, reviewVerdict: 'approve' });
    expect(h.codex.calls).toHaveLength(2);
    expect(h.codex.calls[1]!.prompt).toContain('release-check');
    expect(h.github.calls.filter((c) => c.method === 'getChecks').at(-1)?.args.slice(1)).toEqual([head, 'release']);
    expect(merges()).toEqual([]);
    h.github.setChecks(REPO, head, [{ name: 'release-check' }]);
    await h.settle();
    expect(merges()).toEqual([[pr.number, head, null, 'release']]);
    expect(task().state).toBe('completed');
  });

  it('rejects a retarget between CI and the write, then rechecks the new target before merging', async () => {
    const { h, pr, head, task, merges } = await approved();
    h.github.intercept.mergePullRequest = (phase) => {
      if (phase === 'before') pr.pr!.baseRef = 'release';
    };
    await h.round();
    expect(merges()).toEqual([[pr.number, head, null, 'main']]);
    expect(pr.merged).toBe(false);
    await h.settle();
    expect(h.codex.calls).toHaveLength(2);
    expect(merges().at(-1)).toEqual([pr.number, head, null, 'release']);
    expect(task()).toMatchObject({ state: 'completed', baseRef: 'release' });
  });

  it('keeps approval when only the target tip advances', async () => {
    const { h, pr, task } = await approved();
    pr.pr!.baseSha = 'b'.repeat(40);
    await h.round();
    expect(task().state).toBe('completed');
    expect(h.codex.calls).toHaveLength(1);
  });
});

describe('inconclusive GitHub merge refusals', () => {
  it('checks CI again after a 405 with unknown mergeability and retries without another AI review', async () => {
    const { h, pr, head, task, merges } = await approved();
    pr.pr!.mergeable = null;
    h.github.intercept.mergePullRequest = (phase) => {
      if (phase === 'before' && pr.pr!.mergeable === null) throw refused();
    };
    await h.round();
    expect(task().stateReason).toContain('1/2');
    pr.pr!.mergeable = true;
    h.github.setChecks(REPO, head, [{ name: 'ci/test', status: 'pending' }]);
    await h.round();
    expect(task().state).toBe('waiting_ci');
    expect(merges()).toHaveLength(1);
    h.github.setChecks(REPO, head, [{ name: 'ci/test' }]);
    await h.round();
    expect(task().state).toBe('completed');
    expect(merges()).toHaveLength(2);
    expect(h.codex.calls).toHaveLength(1);
    expect(h.eventTypes()).not.toContain('publication.denied');
  });

  it.each(['unknown', 'unavailable'])('allows exactly two retries when mergeability stays %s', async (mode) => {
    const { h, pr, task, merges } = await approved();
    pr.pr!.mergeable = null;
    h.github.intercept.mergePullRequest = () => { throw refused(); };
    if (mode === 'unavailable') h.github.intercept.getWorkItem = () => { throw new Error('Temporary network error'); };
    for (let attempt = 1; attempt <= 2; attempt++) {
      await h.round();
      expect(merges()).toHaveLength(attempt);
      expect(task().stateReason).toContain(`${attempt}/2`);
    }
    await h.settle();
    await h.round();
    expect(merges()).toHaveLength(3);
    expect(task()).toMatchObject({ state: 'ready_for_merge', stateReason: expect.stringContaining('GitHub refused') });
    expect(h.eventTypes().filter((type) => type === 'publication.denied')).toHaveLength(1);
    expect(pr.merged).toBe(false);
  });

  it.each(['merge', 'probe'])('honours the GitHub retry deadline on the %s without consuming a retry', async (step) => {
    const { h, task, merges } = await approved();
    const limited = Object.assign(new Error('GitHub rate limit'), { retryAfterMs: 90_000 });
    h.github.intercept.mergePullRequest = () => { throw step === 'merge' ? limited : refused(); };
    if (step === 'probe') h.github.intercept.getWorkItem = () => { throw limited; };
    await h.round();
    expect(h.core.repos()[0]!.health).toBe('unreachable');
    expect(task().stateReason).not.toContain('1/2');
    const calls = h.github.calls.length;
    delete h.github.intercept.getWorkItem;
    delete h.github.intercept.mergePullRequest;
    h.clock.advance(89_999);
    await h.round();
    expect(h.github.calls).toHaveLength(calls);
    h.clock.advance(1);
    await h.round();
    expect(merges()).toHaveLength(2);
    expect(task().state).toBe('completed');
    expect(h.eventTypes()).not.toContain('publication.denied');
  });
});
