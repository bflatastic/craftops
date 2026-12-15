import { describe, expect, it, vi } from 'vitest';
import type { PullRequestThread } from '@craftops/contracts';
import { REPO, USER, harness } from './testing';

const thread: PullRequestThread = {
  id: 'thread', author: 'coderabbitai', isBot: true, path: 'file.ts', line: 42, url: 'https://example.invalid/thread', severity: 'major',
};

describe('community review screening', () => {
  it('spends review calls only on ready or pending PRs in a mixed batch, then picks up every cleared PR', async () => {
    const h = harness();
    await h.enable();
    const prs = Array.from({ length: 10 }, (_, i) => h.pr(`Change ${i}`, { pr: { mergeable: i !== 4 && i !== 5 } }));
    for (const pr of prs.slice(0, 4)) h.github.setChecks(REPO, pr.pr!.headSha, [{ name: 'test', status: 'failed' }]);
    h.github.setChecks(REPO, prs[7]!.pr!.headSha, [{ name: 'test', status: 'pending' }]);
    h.github.getPullRequestThreads = async (_repo, number) => number === prs[6]!.number ? [thread] : [];
    await h.settle();
    expect(h.codex.calls).toHaveLength(3);
    expect(h.tasks().filter((t) => t.state === 'changes_requested')).toHaveLength(7);
    expect(h.tasks().filter((t) => t.state === 'waiting_ci')).toHaveLength(1);
    expect(h.github.publications()).toHaveLength(0);
    for (const pr of prs) {
      pr.pr!.mergeable = true;
      h.github.setChecks(REPO, pr.pr!.headSha, [{ name: 'test' }]);
    }
    h.github.getPullRequestThreads = async () => [];
    await h.settle();
    expect(h.codex.calls).toHaveLength(10);
    expect(h.tasks().every((t) => t.state === 'ready_for_merge')).toBe(true);
    await h.core.stop();
  });

  it('waits on failed deciding checks without reviewing or commenting, then starts when CI reruns', async () => {
    const h = harness();
    await h.enable();
    const pr = h.pr('Ruler labels');
    const head = pr.pr!.headSha;
    h.github.setChecks(REPO, head, [{ name: 'ci', status: 'failed' }]);
    await h.settle();
    expect(h.task(pr.number, 'pr_review')).toMatchObject({ state: 'changes_requested', validatedSha: null, reviewedSha: null, reviewVerdict: null });
    expect(h.codex.calls).toHaveLength(0);
    expect(h.github.publications()).toHaveLength(0);
    h.github.setChecks(REPO, head, [{ name: 'ci', status: 'pending' }]);
    await h.settle();
    expect(h.task(pr.number, 'pr_review')).toMatchObject({ state: 'waiting_ci', reviewedSha: head });
    expect(h.codex.calls).toHaveLength(1);
    h.github.setChecks(REPO, head, [{ name: 'ci' }]);
    await h.settle();
    expect(h.task(pr.number, 'pr_review').state).toBe('ready_for_merge');
    expect(h.codex.calls).toHaveLength(1);
    await h.core.stop();
  });

  it('screens author-only conflicts, lets other PRs through, and rechecks conflicts without needing a new commit', async () => {
    const h = harness();
    await h.enable();
    const blocked = h.pr('Conflict', { pr: { mergeable: false } });
    const other = h.pr('Ready to review');
    await h.settle();
    expect(h.task(blocked.number, 'pr_review').stateReason).toMatch(/merge the target branch/);
    expect(h.task(other.number, 'pr_review').state).toBe('ready_for_merge');
    expect(h.codex.calls).toHaveLength(1);
    const pr = h.github.item(REPO, blocked.number).pr!;
    pr.mergeable = null;
    await h.settle();
    expect(h.codex.calls).toHaveLength(1);
    pr.mergeable = true;
    await h.settle();
    expect(h.task(blocked.number, 'pr_review').state).toBe('ready_for_merge');
    expect(h.codex.calls).toHaveLength(2);
    await h.core.stop();
  });

  it('checks only verified CodeRabbit findings at the configured severity and releases the same commit', async () => {
    const h = harness();
    await h.enable();
    let open = [thread];
    const read = vi.fn(async () => open);
    h.github.getPullRequestThreads = read;
    const pr = h.pr('CodeRabbit feedback');
    const head = pr.pr!.headSha;
    await h.settle();
    expect(h.task(pr.number, 'pr_review').stateReason).toContain('CodeRabbit');
    expect(h.codex.calls).toHaveLength(0);
    expect(read).toHaveBeenCalledWith(expect.anything(), pr.number, head, 'main');
    read.mockRejectedValueOnce(new Error('Unavailable'));
    await h.round();
    expect(h.codex.calls).toHaveLength(0);
    open = [{ ...thread, isBot: false }, { ...thread, author: 'coderabbitai-fake' }, { ...thread, severity: 'minor' }];
    await h.settle();
    expect(h.task(pr.number, 'pr_review')).toMatchObject({ state: 'ready_for_merge', reviewedSha: head });
    expect(h.codex.calls).toHaveLength(1);
    await h.core.stop();
  });

  it('a new blocker after approval halts automatic merge and requires fresh review once cleared', async () => {
    const h = harness();
    await h.enable();
    const pr = h.pr('Important change');
    let open: PullRequestThread[] = [];
    h.github.getPullRequestThreads = async () => open;
    await h.settle();
    expect(h.task(pr.number, 'pr_review').state).toBe('ready_for_merge');
    open = [{ ...thread, severity: 'unknown' }];
    h.policy('publishing: { autoMergeReviewedPrs: true }\nreview: { codeRabbit: all }\n');
    await h.settle();
    expect(h.task(pr.number, 'pr_review')).toMatchObject({ state: 'changes_requested', reviewedSha: null });
    expect(h.github.item(REPO, pr.number).merged).toBe(false);
    open = [];
    await h.settle();
    expect(h.codex.calls).toHaveLength(2);
    expect(h.github.item(REPO, pr.number).merged).toBe(true);
    await h.core.stop();
  });

  it('sends at most one opted-in notice per commit and keeps workflow text out of the reply', async () => {
    const h = harness();
    await h.enable();
    h.policy('publishing:\n  postReviewComments: true\n  preflightComment: "Before review, {reason}"\n');
    const pr = h.pr('CI failed');
    h.github.setChecks(REPO, pr.pr!.headSha, [{ name: '@everyone Closes #42', status: 'failed' }]);
    await h.settle();
    await h.round();
    expect(h.github.publications()).toHaveLength(1);
    expect(h.github.publications()[0]!.args[2]).toMatchObject({ marker: 'review-summary', body: 'Before review, Please fix or rerun the failed checks.' });
    h.github.setChecks(REPO, pr.pr!.headSha, [{ name: 'gate' }]);
    await h.settle();
    expect(h.codex.calls).toHaveLength(1);
    expect(h.github.publications()).toHaveLength(2);
    await h.core.stop();
  });

  it('rechecks the new commit, permits parallel pending checks, and ignores optional failures', async () => {
    const h = harness();
    await h.enable();
    const pr = h.pr('New version');
    h.github.setChecks(REPO, pr.pr!.headSha, [{ name: 'test', status: 'failed' }]);
    await h.settle();
    const head = h.github.movePrHead(REPO, pr.number);
    h.github.setChecks(REPO, head, [{ name: 'optional', required: false, status: 'failed' }, { name: 'required', required: true }]);
    await h.settle();
    expect(h.task(pr.number, 'pr_review')).toMatchObject({ state: 'ready_for_merge', validatedSha: head, reviewedSha: head });
    expect(h.codex.calls).toHaveLength(1);
    await h.core.stop();
  });

  it('never sends a template without review comment permission', async () => {
    const h = harness();
    await h.enable();
    h.policy('publishing: { postReviewComments: false, preflightComment: "{reason}" }');
    const pr = h.pr('CI failed');
    h.github.setChecks(REPO, pr.pr!.headSha, [{ name: 'test', status: 'failed' }]);
    await h.settle();
    expect(h.github.publications()).toHaveLength(0);
    expect(h.codex.calls).toHaveLength(0);
    await h.core.stop();
  });

  it('shows a retry reason when threads are unavailable at merge and respects a switch to read-only during a check', async () => {
    const h = harness();
    const repo = await h.enable();
    const pr = h.pr('Ready to merge');
    await h.settle();
    h.policy('publishing: { autoMergeReviewedPrs: true }');
    h.github.getPullRequestThreads = async () => { throw new Error('Unavailable'); };
    await h.round();
    expect(h.task(pr.number, 'pr_review').stateReason).toContain('Could not verify review threads');
    h.github.getPullRequestThreads = async () => {
      h.core.patchRepo(repo.id, { mode: 'read_only' }, USER);
      return [];
    };
    await h.round();
    expect(h.github.item(REPO, pr.number).merged).toBe(false);
    h.github.getPullRequestThreads = async () => [];
    h.core.patchRepo(repo.id, { mode: 'draft_pr' }, USER);
    await h.settle();
    expect(h.github.item(REPO, pr.number).merged).toBe(true);
    expect(h.codex.calls).toHaveLength(1);
    await h.core.stop();
  });

  it('loads the pinned revision patch for repeat PR reviews, retaining the full review when a patch is unavailable', async () => {
    const h = harness();
    await h.enable();
    const pr = h.pr('Review another commit');
    const before = pr.pr!.headSha;
    const delta = vi.fn(async () => '+changed line in this revision');
    h.workspace.revisionPatch = delta;
    await h.settle();
    expect(delta).not.toHaveBeenCalled();
    const head = h.github.movePrHead(REPO, pr.number);
    await h.settle();
    expect(delta).toHaveBeenCalledWith(expect.any(String), before, head);
    expect(h.codex.calls[1]!.prompt).toContain('+changed line in this revision');
    delta.mockRejectedValueOnce(new Error('Not an ancestor'));
    const rebased = h.github.movePrHead(REPO, pr.number);
    await h.settle();
    expect(h.task(pr.number, 'pr_review').reviewedSha).toBe(rebased);
    expect(h.codex.calls[2]!.prompt).not.toContain('+changed line in this revision');
    await h.core.stop();
  });
});
