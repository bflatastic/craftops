import { ownWork } from '@craftops/contracts';
import type { GateResult, PublicationRequest } from '@craftops/contracts';
import { isBotBranch, isProtectedBranch, isRestricted } from './rules';

/**
 * The only decision point for anything that leaves the service. Fails closed: every rule must hold,
 * and an operation it does not know is denied. A merge needs everything a draft needs, the rules switched on, and
 * always an approving review of that exact commit. Someone else's pull request can be merged under its own rule, because
 * GitHub does the merge at the reviewed commit. Its branch is written to only under `contributorBranchRefusals`, and then
 * the commits need everything CraftOps's own work needs: validation and an approving review of that exact commit.
 */
/**
 * Why nothing may be pushed to the branch of someone else's pull request, whatever the commits are. Empty when a fix may go there.
 * `upToDate`: the commits only resolve a conflict with the base branch on a pull request the review approved.
 * A pull request the person CraftOps acts as opened themself (`task.contributorOwned` is false) is theirs to have fixed: it needs no switch.
 * `takenOver`: a person asked to have this pull request fixed here. Everything else still has to hold.
 * The protected names of the rules are this repository's: a fork's branch may carry one, so there GitHub's own protection decides.
 */
export function contributorBranchRefusals({ repo, policy, task, branch, branchProtected, theirBranch, upToDate, takenOver }: Pick<PublicationRequest, 'repo' | 'policy' | 'task' | 'branch' | 'branchProtected' | 'theirBranch' | 'upToDate' | 'takenOver'>): string[] {
  const refusals: Array<[boolean, string]> = [
    // merging the base branch into an approved pull request changes nothing its author wrote: it needs no switch of its own
    // and a person who takes one pull request over has asked for exactly this fix
    [policy.publishing.fixReviewedPrs || takenOver === true || upToDate === true || !task.contributorOwned, 'Fixing other people’s pull requests is turned off in the rules (publishing.fixReviewedPrs).'],
    [policy.validation.runContributorCode === 'host', 'A fix is built and checked by running the pull request’s code on this computer, which the rules do not allow (validation.runContributorCode is not "host").'],
    [theirBranch?.writable === true, 'The pull request’s branch cannot be written to: it lives in a fork that does not allow edits by maintainers, or CraftOps is not signed in as a person.'],
    [branch !== null, 'The pull request has no branch to push to.'],
    [branch === null || (branchProtected === false && (theirBranch?.fork === true || !isProtectedBranch(branch, repo, policy))), `Branch "${branch}" is protected: CraftOps never pushes to a protected branch (hard rule).`],
  ];
  return refusals.filter(([ok]) => !ok).map(([, reason]) => reason);
}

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

  if (operation === 'preflight_comment') {
    need(policy.publishing.postReviewComments && !!policy.publishing.preflightComment.trim(), 'Automated screening messages are off.');
    need(task.kind === 'pr_review' && task.contributorOwned && task.state === 'changes_requested' && !!task.headSha && task.reviewedSha !== task.headSha, 'Only a community PR waiting for its first review can receive this message.');
  } else if (operation === 'comment') {
    need(policy.publishing.postReviewComments, 'Posting review comments is turned off in the rules.');
    need(reviewed, STALE_REVIEW);
  } else if (operation === 'push_branch' || operation === 'create_draft_pr' || operation === 'merge') {
    const merge = operation === 'merge';
    const theirs = !ownWork(task) || task.contributorOwned;
    if (merge && theirs) need(policy.publishing.autoMergeReviewedPrs, 'Merging other people’s pull requests by itself is turned off in the rules (publishing.autoMergeReviewedPrs).');
    else if (merge) need(policy.publishing.autoMerge, 'Merging by itself is turned off in the rules (publishing.autoMerge).');
    else if (theirs) reasons.push(...(operation === 'push_branch' ? contributorBranchRefusals(req) : ['This task reviews a pull request someone else opened: CraftOps opens none for it.']));
    // a fork's branch may share its name with the base
    if (theirs) need(base !== null, 'The pull request has no base branch.');
    else {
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
    }
    for (const file of req.changedFiles) need(!isRestricted(file, policy), `Change touches restricted path "${file}" — needs human review.`);
    if (theirs && merge) {
      // CI vouches for their commit where the rules require CI, otherwise the review alone
      if (policy.validation.requireCi) need(req.requiredChecksPassed, 'Required checks have not passed.');
    } else {
      // say which of the two it is: a check that failed, or rules under which no check can exist
      const unvouched = !policy.validation.requireCi && policy.validation.commands.length === 0;
      need(req.requiredChecksPassed, unvouched ? 'Nothing vouches for this change: the rules have no validation commands and do not require CI. Add validation commands in the rules.' : 'Required validation checks have not passed.');
      need(task.headSha !== null && task.validatedSha === task.headSha, 'Validation evidence is missing or was produced on an older commit.');
    }
    if (policy.review.required || merge || theirs) {
      need(reviewed, STALE_REVIEW);
      need(task.reviewVerdict === 'approve', 'The review has not approved this change.');
    }
  } else if (operation === 'ask_reporter') {
    need(policy.publishing.askReporters, 'Asking the reporter of an issue is turned off in the rules (publishing.askReporters).');
    need(task.kind === 'issue', 'Only an issue has a reporter to ask.');
  } else if (operation === 'delete_branch') {
    // only ever asked for the branch of a pull request GitHub shows as merged
    need(policy.publishing.deleteMergedBranches, 'Deleting merged branches is turned off in the rules (publishing.deleteMergedBranches).');
    need(branch !== null, 'There is no branch to delete.');
    need(branch === null || (!isProtectedBranch(branch, repo, policy) && req.branchProtected === false), `Branch "${branch}" is ${branch === repo.defaultBranch ? 'the default branch' : 'protected'}: CraftOps never deletes a protected branch.`);
    need(req.theirBranch?.fork !== true, 'The branch lives in a fork, which is its owner’s to delete.');
  } else {
    reasons.push(`"${String(operation)}" is not something CraftOps publishes.`);
  }
  return { allowed: reasons.length === 0, reasons };
}
