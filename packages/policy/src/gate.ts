import type { GateResult, PublicationRequest } from '@craftops/contracts';
import { isBotBranch, isProtectedBranch, matchesAny } from './rules';

/**
 * The only decision point for anything that leaves the service. Fails closed: every rule must hold,
 * and an operation it does not know (there is no "merge") is denied.
 */
export function checkPublication(req: PublicationRequest): GateResult {
  const { repo, policy, operation, branch, base, task } = req;
  const reasons: string[] = [];
  const need = (ok: boolean, reason: string) => {
    if (ok !== true) reasons.push(reason);
  };
  const reviewed = task.headSha !== null && task.reviewedSha === task.headSha;
  const STALE_REVIEW = 'The review is missing or was made on an older commit.';

  need(repo.enabled, 'Repository is disabled.');
  need(repo.mode === 'draft_pr', 'Repository is read-only: publishing needs the "draft PR" mode.');
  need(task.repoId === repo.id, 'Task belongs to a different repository.');

  if (operation === 'comment') {
    need(policy.publishing.postReviewComments, 'Posting review comments is turned off in the rules.');
    need(reviewed, STALE_REVIEW);
  } else if (operation === 'push_branch' || operation === 'create_draft_pr') {
    need(task.kind === 'issue' && !task.contributorOwned, "This task reviews a contributor's pull request: CraftOps never writes to a contributor's branch (hard rule).");
    if (branch === null) reasons.push('There is no branch to publish.');
    else {
      need(isBotBranch(branch, policy), `Branch "${branch}" is not a CraftOps branch: it must start with "${policy.branches.botPrefix}".`);
      need(
        !isProtectedBranch(branch, repo, policy) && req.branchProtected === false,
        `Branch "${branch}" is ${branch === repo.defaultBranch ? 'the default branch' : 'protected'}: CraftOps never pushes to a protected branch (hard rule).`,
      );
    }
    need(base !== null, 'There is no base branch to open the pull request against.');
    need(base === null || base !== branch, 'The branch and its base are the same.');
    for (const file of req.changedFiles) need(!matchesAny(file, policy.paths.restricted), `Change touches restricted path "${file}" — needs human review.`);
    need(req.requiredChecksPassed, 'Required validation checks have not passed.');
    need(task.headSha !== null && task.validatedSha === task.headSha, 'Validation evidence is missing or was produced on an older commit.');
    if (policy.review.required) {
      need(reviewed, STALE_REVIEW);
      need(task.reviewVerdict === 'approve', 'The review has not approved this change.');
    }
  } else {
    reasons.push(`"${String(operation)}" is not something CraftOps publishes. It never merges (hard rule).`);
  }
  return { allowed: reasons.length === 0, reasons };
}
