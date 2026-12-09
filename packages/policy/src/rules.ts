import { isAgentSetup } from '@craftops/contracts';
import type { Policy, Repo, Task, WorkItem } from '@craftops/contracts';

const cleanPath = (path: string) => path.replaceAll('\\', '/').replace(/^(\.\/)+/, '');

function globRegex(glob: string): RegExp {
  const pattern = cleanPath(glob);
  const directory = pattern.endsWith('/');
  const body = (directory ? pattern.slice(0, -1) : pattern)
    .split(/(\*\*\/|\*\*|\*)/)
    .map((part) => (part === '**/' ? '(?:.*/)?' : part === '**' ? '.*' : part === '*' ? '[^/]*' : part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')))
    .join('');
  return new RegExp(`^${body}${directory ? '(?:/.*)?' : ''}$`);
}

/** Minimal glob, anchored at the root: `*` stays inside one segment, `**` spans any depth, a trailing `/` is a directory prefix. */
export const matchesAny = (path: string, globs: string[]): boolean => {
  const clean = cleanPath(path);
  return globs.some((glob) => globRegex(glob).test(clean));
};

/** A change to this path is held for a person: the rules name it, or it is part of the agent setup, which no rule can open up. */
export const isRestricted = (path: string, policy: Policy): boolean => isAgentSetup(path) || matchesAny(path, policy.paths.restricted);

const shortRef = (branch: string) => branch.replace(/^refs\/heads\//, '');

export const isProtectedBranch = (branch: string, repo: Repo, policy: Policy): boolean =>
  shortRef(branch) === repo.defaultBranch || matchesAny(shortRef(branch), policy.branches.protected);

/** An empty prefix would make every branch a bot branch, so it matches nothing. */
export const isBotBranch = (branch: string, policy: Policy): boolean => {
  const { botPrefix } = policy.branches;
  return botPrefix !== '' && shortRef(branch).startsWith(botPrefix) && shortRef(branch).length > botPrefix.length;
};

const slug = (text: string) =>
  text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40)
    .replace(/-$/, '');

/** Features, fixes a person wrote out and roadmap readings count for themselves, so their branches say what they are: `feature-3` is not issue 3. */
export const branchNameFor = (task: Pick<Task, 'number' | 'title'> & { kind?: string }, policy: Policy): string =>
  [`${policy.branches.botPrefix}${task.kind === 'feature' || task.kind === 'fix' || task.kind === 'roadmap' ? task.kind : 'issue'}-${task.number}`, slug(task.title)].filter(Boolean).join('-');

// GitHub label names and logins are case-insensitive
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const firstLabel = (labels: string[], wanted: string[]) => labels.find((label) => wanted.some((name) => same(label, name)));
const login = (name: string) => name.replace(/\[bot\]$/i, '');

/**
 * `botLogin` is CraftOps's own login when it has one of its own. `selfLogin` is the person it is signed in as when it
 * acts as that person: their hand-made pull requests are reviewed like anyone's, unless the policy says not to.
 */
export function checkEligibility(item: WorkItem, repo: Repo, policy: Policy, botLogin?: string, selfLogin?: string): { eligible: boolean; reason: string } {
  const { blockedLabels, issuesNeedLabel, trustedLabels, workflows } = policy.eligibility;
  const no = (reason: string) => ({ eligible: false, reason });
  const isPr = item.kind === 'pull_request';
  if (!repo.enabled) return no('Repository is disabled');
  if (item.state !== 'open') return no(`${isPr ? 'Pull request' : 'Issue'} is ${item.merged ? 'merged' : 'closed'}`);
  // only the labels GitHub reports count: title and body are untrusted text
  const blocked = firstLabel(item.labels, blockedLabels);
  if (blocked) return no(`Carries the blocked label "${blocked}"`);

  if (isPr) {
    if (!workflows.communityPrs) return no('Reviewing community pull requests is turned off');
    const ownBranch = item.pr !== null && !item.pr.isFork && isBotBranch(item.pr.headRef, policy);
    if (ownBranch || (botLogin !== undefined && same(login(item.author), login(botLogin)))) return no('Opened by CraftOps itself, so it is not a community pull request');
    if (!workflows.myPrs && selfLogin !== undefined && same(login(item.author), login(selfLogin))) return no('You opened it, and reviewing your own pull requests is turned off');
    if (item.draft) return no('Draft pull requests are not reviewed');
    return { eligible: true, reason: 'Open community pull request' };
  }

  if (!workflows.issues) return no('Implementing issues is turned off');
  if (!issuesNeedLabel) return { eligible: true, reason: 'Open issue (the rules ask for no label)' };
  const trusted = firstLabel(item.labels, trustedLabels);
  if (!trusted) return no(`Needs a trusted label (${trustedLabels.join(', ')}) applied by a maintainer`);
  return { eligible: true, reason: `Carries the trusted label "${trusted}"` };
}

/** 0 urgent … 3 low; the most urgent matching label wins and unlabelled work is Medium. */
export function priorityFor(labels: string[], policy: Policy): number {
  const matched = Object.entries(policy.eligibility.priorityLabels).filter(([name]) => labels.some((label) => same(label, name)));
  return matched.length ? Math.min(...matched.map(([, priority]) => priority)) : 2;
}

/** Replaces `{name}`. Unknown placeholders become empty; inserted values are not expanded again. */
export const renderTemplate = (template: string, vars: Record<string, string>): string =>
  template.replace(/\{(\w+)\}/g, (_match, name: string) => (Object.hasOwn(vars, name) ? (vars[name] ?? '') : ''));
