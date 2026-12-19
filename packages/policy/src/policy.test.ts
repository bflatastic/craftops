import { describe, expect, it } from 'vitest';
import { DEFAULT_POLICY, HARD_RULES } from '@craftops/contracts';
import type { PolicyParseResult } from '@craftops/contracts';
import { DEFAULT_POLICY_YAML, DEFAULT_RULE_FILES, DEFAULT_WORKFLOW_MD, describePolicy, parsePolicyYaml, resolvePolicy, ruleFileFingerprint, upgradeRuleFiles, upgradeWorkflowMd } from './index';

const policyOf = (result: PolicyParseResult) => {
  if (!result.ok) throw new Error(`expected a valid policy, got ${JSON.stringify(result.issues)}`);
  return result.policy;
};
const issuesOf = (result: PolicyParseResult) => {
  if (result.ok) throw new Error('expected issues, got a valid policy');
  return result.issues;
};

describe('parsePolicyYaml', () => {
  it('returns the defaults for an empty or comment-only document', () => {
    expect(policyOf(parsePolicyYaml(''))).toEqual(DEFAULT_POLICY);
    expect(policyOf(parsePolicyYaml('# nothing set\n'))).toEqual(DEFAULT_POLICY);
  });

  it('round-trips the shipped preset to DEFAULT_POLICY', () => {
    expect(policyOf(parsePolicyYaml(DEFAULT_POLICY_YAML))).toEqual(DEFAULT_POLICY);
  });

  it('documents the preset with the schema descriptions', () => {
    expect(DEFAULT_POLICY_YAML).toContain('# Maximum AI agents running at once across all repositories, including triage and review.\n  global: 2');
    expect(DEFAULT_POLICY_YAML).toContain('\n\nbudgets:\n');
  });

  it('reads set values and keeps the other defaults', () => {
    const policy = policyOf(parsePolicyYaml('concurrency:\n  global: 4\n  perProvider: { codex: 1 }\npaths:\n  restricted: [secrets/]\n'));
    expect(policy.concurrency).toEqual({ ...DEFAULT_POLICY.concurrency, global: 4, perProvider: { codex: 1 } });
    expect(policy.paths.restricted).toEqual(['secrets/']);
    expect(policy.budgets).toEqual(DEFAULT_POLICY.budgets);
  });

  it('reports a YAML syntax error in one plain line', () => {
    const issues = issuesOf(parsePolicyYaml('concurrency: [1, 2'));
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ path: '' });
    expect(issues[0]!.message).toMatch(/^This is not valid YAML: .*line 1/);
    expect(issues[0]!.message).not.toContain('\n');
  });

  it('rejects a document that is not a set of settings', () => {
    expect(issuesOf(parsePolicyYaml('- a\n- b\n'))[0]).toMatchObject({ path: '' });
    expect(issuesOf(parsePolicyYaml('just text'))).toHaveLength(1);
  });

  it('reports typed errors with a dotted path', () => {
    const issues = issuesOf(parsePolicyYaml('concurrency:\n  global: many\nbudgets:\n  dailyUsd: -1\nmodels:\n  review:\n    provider: gpt\n    model: x\n'));
    expect(issues).toEqual([
      { path: 'concurrency.global', message: 'Invalid input: expected number, received string' },
      { path: 'budgets.dailyUsd', message: 'Must be at least 0.' },
      { path: 'models.review.provider', message: 'Must be one of: claude, codex, mock.' },
    ]);
  });

  it('rejects unknown keys at every depth instead of ignoring a typo', () => {
    expect(issuesOf(parsePolicyYaml('concurency:\n  global: 4\n'))).toEqual([{ path: 'concurency', message: expect.stringContaining('Unknown setting "concurency"') }]);
    expect(issuesOf(parsePolicyYaml('concurrency:\n  globl: 4\n')).map((i) => i.path)).toEqual(['concurrency.globl']);
    expect(issuesOf(parsePolicyYaml('validation:\n  commands:\n    - { name: test, run: pnpm test, requird: false }\n')).map((i) => i.path)).toEqual(['validation.commands.0.requird']);
    expect(issuesOf(parsePolicyYaml('__proto__:\n  autoMerge: true\n')).map((i) => i.path)).toEqual(['__proto__']);
  });

  it('accepts free-form keys where the schema allows them', () => {
    const policy = policyOf(parsePolicyYaml('eligibility:\n  priorityLabels: { p0: 0 }\nconcurrency:\n  perProvider: { anything: 3 }\n'));
    expect(policy.eligibility.priorityLabels).toEqual({ p0: 0 });
    expect(policy.concurrency.perProvider).toEqual({ anything: 3 });
  });

  it('cannot raise the revision loop above the hard ceiling', () => {
    expect(policyOf(parsePolicyYaml(`review:\n  maxRevisions: ${HARD_RULES.maxRevisionsCeiling}\n`)).review.maxRevisions).toBe(HARD_RULES.maxRevisionsCeiling);
    expect(issuesOf(parsePolicyYaml(`review:\n  maxRevisions: ${HARD_RULES.maxRevisionsCeiling + 1}\n`))).toEqual([
      { path: 'review.maxRevisions', message: `Must be at most ${HARD_RULES.maxRevisionsCeiling}.` },
    ]);
  });

  it('has no setting that could switch a hard rule on', () => {
    // merging by itself is a rule that ships switched off, not a hard rule
    expect(DEFAULT_POLICY.publishing.autoMerge).toBe(false);
    expect(HARD_RULES).toMatchObject({ pushToProtectedBranch: false, forcePush: false, workerCanPublish: false, expandRepositoryPermissions: false });
    // writing to a contributor's branch and running their code here are rules too, and they also ship switched off
    expect(DEFAULT_POLICY).toMatchObject({ publishing: { fixReviewedPrs: false }, validation: { runContributorCode: 'never' } });
    expect(issuesOf(parsePolicyYaml('autoMerge: true\nforcePush: true\n')).map((i) => i.path)).toEqual(['autoMerge', 'forcePush']);
  });
});

describe('resolvePolicy', () => {
  const GLOBAL = 'concurrency:\n  global: 4\n  perRepo: 3\nbranches:\n  protected: [main, release/*]\nbudgets:\n  perTaskUsd: 8\n';

  it('equals the global policy without an override', () => {
    expect(resolvePolicy(GLOBAL, null)).toEqual(parsePolicyYaml(GLOBAL));
    expect(resolvePolicy(GLOBAL, '')).toEqual(parsePolicyYaml(GLOBAL));
  });

  it('merges objects and replaces arrays', () => {
    const policy = policyOf(resolvePolicy(GLOBAL, 'concurrency:\n  perRepo: 1\nbranches:\n  protected: [trunk]\n'));
    expect(policy.concurrency).toMatchObject({ global: 4, perRepo: 1 });
    expect(policy.branches).toEqual({ protected: ['trunk'], botPrefix: 'agent/' });
    expect(policy.budgets.perTaskUsd).toBe(8);
  });

  it('validates the merged result and reports problems from either document', () => {
    expect(issuesOf(resolvePolicy(GLOBAL, 'review:\n  maxRevisions: 99\n')).map((i) => i.path)).toEqual(['review.maxRevisions']);
    expect(issuesOf(resolvePolicy(GLOBAL, 'budgets: 5\n')).map((i) => i.path)).toEqual(['budgets']);
    expect(issuesOf(resolvePolicy(GLOBAL, 'budgetz: {}\n')).map((i) => i.path)).toEqual(['budgetz']);
    expect(issuesOf(resolvePolicy('a: [', 'b: ['))).toHaveLength(2);
  });
});

describe('describePolicy', () => {
  const fields = describePolicy();
  const field = (path: string) => fields.find((f) => f.path === path);

  it('flattens the schema with descriptions and defaults', () => {
    expect(field('concurrency.global')).toEqual({
      path: 'concurrency.global',
      description: 'Maximum AI agents running at once across all repositories, including triage and review.',
      default: 2,
      enforced: true,
    });
    expect(field('eligibility.workflows.communityPrs')).toMatchObject({ default: true, enforced: true });
    expect(field('models.review.reasoningEffort')).toMatchObject({ default: 'medium' });
    expect(field('branches.protected')?.default).toEqual(['main', 'master', 'release/*']);
    expect(new Set(fields.map((f) => f.path)).size).toBe(fields.length);
  });

  it('marks templates and notifications as suggestions', () => {
    expect(fields.filter((f) => !f.enforced).map((f) => f.path)).toEqual([
      'budgets.alertAtFraction',
      'publishing.commitFormat', 'publishing.prTitle', 'publishing.prBodyTemplate',
      'notifications.prReady', 'notifications.blocker', 'notifications.failure', 'notifications.merged', 'notifications.costThreshold', 'notifications.health', 'notifications.minIntervalSeconds',
    ]);
    expect(field('publishing.postReviewComments')?.enforced).toBe(true);
    expect(field('notifications.prReady')?.description).not.toBe('');
  });
});

describe('upgradeRuleFiles', () => {
  const features = DEFAULT_RULE_FILES.find((file) => file.name === 'Features')!;

  it('updates only the original scope paragraph and preserves local instructions', () => {
    const old = '8. When the document, or the operator\'s description, leaves open something you cannot settle from the code, do not guess: set "needsHuman" and say what is open.';
    const custom = { ...features, text: `Local requirements\r\n${old}\r\nKeep this too.` };
    const updated = upgradeRuleFiles([custom], 15);
    expect(updated[0]!.text).toMatch(/^Local requirements\r\n8\. Decide routine details[^\r\n]+\r\nKeep this too\.$/);
    expect(upgradeRuleFiles(updated, 16)).toBe(updated);
    const edited = [{ ...custom, text: old + ' Ask me first.' }];
    expect(upgradeRuleFiles(edited, 15)).toBe(edited);
  });

  it('rewords a shipped file nobody edited, adds the one that is new, and leaves what an admin wrote', () => {
    const old = { name: 'Issues', appliesTo: 'issue' as const, text: 'The wording of an earlier version.' };
    const edited = { name: 'Bug fixes', appliesTo: 'issue' as const, text: 'My own way of fixing bugs.' };
    expect(upgradeRuleFiles([old, edited], 1, new Set([ruleFileFingerprint(old)]))).toEqual([DEFAULT_RULE_FILES[0], edited, features]);
    // the same name with other words is somebody's own file
    expect(upgradeRuleFiles([{ ...old, text: 'Edited.' }, features], 1, new Set([ruleFileFingerprint(old)]))[0]!.text).toBe('Edited.');
  });

  it('changes nothing on a server that is up to date, or that has its own file of that name', () => {
    expect(upgradeRuleFiles(DEFAULT_RULE_FILES, 1)).toBe(DEFAULT_RULE_FILES);
    const own = [{ name: 'Features', appliesTo: 'all' as const, text: 'Ours.' }];
    expect(upgradeRuleFiles(own, 1)).toBe(own);
    // a file that was already there in the server's version, and is gone, was deleted on purpose
    const without = DEFAULT_RULE_FILES.filter((file) => file.name !== 'Features');
    expect(upgradeRuleFiles(without, 2)).toBe(without);
    expect(upgradeRuleFiles(without, 1)).toEqual(DEFAULT_RULE_FILES);
  });
});

describe('DEFAULT_WORKFLOW_MD', () => {
  it('states what CraftOps never does and that the file grants nothing', () => {
    expect(DEFAULT_WORKFLOW_MD).toContain('It grants no permission');
    expect(DEFAULT_WORKFLOW_MD).toContain('## What CraftOps will never do');
    expect(DEFAULT_WORKFLOW_MD).toContain('always uses a merge commit');
    expect(DEFAULT_WORKFLOW_MD).toContain('Squash or rebase a pull request');
  });

  it('replaces only the text an earlier version shipped, never one somebody edited', () => {
    // sha256 of 'the old text'
    const before = new Set(['c4486a7b646c6ad7294a00f468fafa154a7b43a9d7340a870c5015817151e909']);
    expect(upgradeWorkflowMd('the old text', before)).toBe(DEFAULT_WORKFLOW_MD);
    expect(upgradeWorkflowMd('the old text, edited', before)).toBe('the old text, edited');
    expect(upgradeWorkflowMd(DEFAULT_WORKFLOW_MD)).toBe(DEFAULT_WORKFLOW_MD);
  });
});

describe('branches.botPrefix (L5)', () => {
  it('rejects any prefix other than the shipped one, in the global policy and in an override', () => {
    const issue = { path: 'branches.botPrefix', message: 'Must stay "agent/": CraftOps creates its branches under this prefix.' };
    expect(parsePolicyYaml('branches:\n  botPrefix: bot/\n')).toEqual({ ok: false, issues: [issue] });
    expect(parsePolicyYaml('branches:\n  botPrefix: ""\n')).toEqual({ ok: false, issues: [issue] });
    expect(resolvePolicy('', 'branches:\n  botPrefix: agent/x-\n')).toEqual({ ok: false, issues: [issue] });
    expect(parsePolicyYaml('branches:\n  botPrefix: agent/\n').ok).toBe(true);
    expect(parsePolicyYaml(DEFAULT_POLICY_YAML).ok).toBe(true);
  });
});
