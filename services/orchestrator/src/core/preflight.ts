import { isCodeRabbitThread } from '@craftops/contracts';
import type { GitHubPort, Policy, Repo, Task, WorkItem } from '@craftops/contracts';

export type Hold = 'ci' | 'conflict' | 'threads';

// Keep contributor-controlled workflow names and review text out of automated replies.
export const instructions: Record<Hold, string> = {
  ci: 'Please fix or rerun the failed checks.',
  conflict: 'Please merge the target branch into this branch and resolve the conflicts.',
  threads: 'Please address the outstanding CodeRabbit findings and resolve their review threads.',
};

export function samePullRequest(task: Task, item: WorkItem | null, expectedHead = task.headSha): boolean {
  return !!item?.pr && item.state === 'open' && !item.merged && !item.draft &&
    item.pr.headSha === expectedHead && item.pr.baseRef === task.baseRef && item.pr.headRef === task.branch;
}

/** One lookup per PR, batched in the GitHub adapter. Old, resolved or unrelated
 * comments can't block another commit. Never interpret free-form issue comments. */
export async function blockingThreads(github: GitHubPort, repo: Repo, task: Task, mode: Policy['review']['codeRabbit']): Promise<boolean> {
  if (mode === 'off' || task.kind !== 'pr_review' || !task.contributorOwned || !task.headSha) return false;
  if (!github.getPullRequestThreads) {
    if (mode === 'all') throw new Error('This connection cannot verify review threads.');
    return false;
  }
  const threads = await github.getPullRequestThreads(repo, task.number, task.headSha, task.baseRef ?? undefined);
  return threads.some((t) => isCodeRabbitThread(t) && (mode === 'all' || t.severity === 'major' || t.severity === 'critical'));
}
