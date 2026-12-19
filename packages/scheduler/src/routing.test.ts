import { describe, expect, it } from 'vitest';
import { DEFAULT_POLICY, Policy, ZERO_USAGE } from '@craftops/contracts';
import type { AgentAccount, ModelPerformance, RoleModel, Task } from '@craftops/contracts';
import { assignment, routeModel } from './routing';

const now = Date.UTC(2026, 0, 15, 12);
const later = new Date(now + 60_000).toISOString();
const { models } = DEFAULT_POLICY;
const fixedSample = Policy.parse({ models: { trialPercent: 0 } });
const work: Task = {
  id: 'feature-1', repoId: 'app', kind: 'feature', number: 1, title: 'Toolbar', brief: null, closesIssue: null, url: '', author: 'alice',
  contributorOwned: false, labels: [], state: 'queued', stateReason: null, pausedFrom: null, startedAt: null, priority: 2,
  complexity: 'medium', scope: ['toolbar.ts'], dependsOn: [], plan: null, baseRef: null, baseSha: null, branch: null,
  headSha: null, validatedSha: null, reviewedSha: null, reviewVerdict: null, prNumber: null, prUrl: null,
  revision: 0, attempts: 0, usage: ZERO_USAGE, policyVersion: 1, createdAt: '', updatedAt: '', openedAt: null, finishedAt: null, version: 1,
};
const revision: Task = { ...work, state: 'revising', revision: 1 };
const large: Task = { ...work, complexity: 'large' };
const limit = (percent: number, label = '5-hour limit') => ({ label, percent, resetsAt: later });
const account = (provider: AgentAccount['provider'], percent: number, overrides: Partial<AgentAccount> = {}): AgentAccount => ({
  id: provider, provider, state: 'ready', active: true, email: 'agent@example.test', plan: null, signInUrl: null, signInCode: null,
  detail: null, outUntil: null, limits: [limit(percent)], ...overrides,
});
const load = (claude: number, codex: number) => ({
  now, accounts: [account('claude', claude), account('codex', codex)], providerBackoffUntil: {},
});
const stats = ({ provider, model }: RoleModel, overrides: Partial<ModelPerformance> = {}): ModelPerformance => ({
  repoId: work.repoId, role: 'implement', provider, model, runs: 100, succeeded: 98, reviewed: 40, approved: 20, medianMs: 100_000,
  inputTokens: 90_000, outputTokens: 10_000, cacheReadTokens: 250_000, cacheWriteTokens: 0, ...overrides,
});

describe('role assignments', () => {
  it('gives revisions their own model even on large tasks and keeps escalation configurable', () => {
    expect(assignment(DEFAULT_POLICY, work, 'triage')).toEqual(models.triage);
    expect(assignment(DEFAULT_POLICY, work, 'plan')).toEqual(models.plan);
    expect(assignment(DEFAULT_POLICY, work, 'implement')).toEqual(models.implement);
    expect(assignment(DEFAULT_POLICY, large, 'implement')).toEqual(models.implementComplex);
    expect(assignment(DEFAULT_POLICY, { ...revision, complexity: 'large' }, 'implement')).toEqual(models.revise);
    expect(assignment(DEFAULT_POLICY, large, 'review')).toEqual(models.reviewComplex);
    const regular = Policy.parse({ models: { allowComplexEscalation: false }, review: { escalateComplexReview: false } });
    expect(assignment(regular, large, 'implement')).toEqual(models.implement);
    expect(assignment(regular, large, 'review')).toEqual(models.review);
  });
});

describe('subscription pressure', () => {
  it('finds another eligible writer even if both default writing assignments are exhausted', () => {
    const policy = Policy.parse({ models: { revise: models.implement } });
    expect(routeModel(load(100, 5), policy, revision, 'implement')).toMatchObject(models.trial);
    expect(routeModel(load(100, 85), policy, revision, 'implement').wait).toBeTruthy();
  });

  it('uses lighter assignments only for routine work with spare quota', () => {
    const fix: Task = { ...work, complexity: 'small', kind: 'fix' };
    expect(routeModel(load(5, 5), DEFAULT_POLICY, fix, 'implement')).toMatchObject(models.revise);
    expect(routeModel(load(5, 75), DEFAULT_POLICY, fix, 'implement')).toEqual(models.implement);
    expect(routeModel(load(5, 5), DEFAULT_POLICY, fix, 'review').reasoningEffort).toBe('low');
    expect(routeModel(load(5, 5), DEFAULT_POLICY, { ...fix, revision: 1 }, 'review')).toEqual(models.review);
  });

  it('responds to the active login and the tightest applicable window, then returns after reset', () => {
    const input = load(10, 25);
    const other = account('claude', 100, { id: 'other', active: false });
    const opus = account('claude', 10, { limits: [limit(10), limit(90, 'This week, Opus'), limit(100, 'This week, Fable')] });
    input.accounts = [other, opus, account('codex', 25)];
    expect(routeModel(input, fixedSample, work, 'triage')).toEqual(models.triage);
    expect(routeModel(input, fixedSample, work, 'implement')).toMatchObject({ provider: 'codex', routingReason: expect.any(String) });
    expect(routeModel({ ...input, now: Date.parse(later) }, fixedSample, work, 'implement')).toEqual(models.implement);
    input.accounts = [other, account('claude', 5), account('codex', 25)];
    expect(routeModel(input, fixedSample, work, 'implement')).toEqual(models.implement);
  });

  it('uses a healthy alternate for actual refusals even when the snapshot is optimistic', () => {
    const input = { ...load(1, 2), providerBackoffUntil: { claude: now + 1 } };
    expect(routeModel(input, fixedSample, work, 'implement')).toMatchObject({ provider: 'codex', routingReason: expect.any(String) });
    expect(routeModel({ ...input, now: now + 1 }, fixedSample, work, 'implement')).toEqual(models.implement);
    input.accounts = [account('claude', 1), account('codex', 2, { outUntil: later })];
    expect(routeModel(input, fixedSample, work, 'review')).toMatchObject({ provider: 'codex', wait: expect.any(String) });
  });

  it('preserves high effort on complex implementations and roadmap research when moving between providers', () => {
    expect(routeModel(load(101, 20), fixedSample, large, 'implement')).toMatchObject({ provider: 'codex', reasoningEffort: 'high' });
    expect(routeModel(load(5, 81), fixedSample, work, 'plan')).toMatchObject({ provider: 'claude', reasoningEffort: 'high' });
  });

  it('does not send work to a signed-out, unverified or exhausted alternate', () => {
    const input = load(100, 5);
    for (const overrides of [{ state: 'signed_out' as const }, { email: null }, { outUntil: later }]) {
      input.accounts = [account('claude', 100), account('codex', 5, overrides)];
      expect(routeModel(input, fixedSample, work, 'implement')).toMatchObject({ provider: 'claude', wait: expect.any(String) });
    }
    expect(routeModel(load(92, 95), fixedSample, work, 'implement')).toEqual(models.implement);
    expect(routeModel(load(100, 100), fixedSample, work, 'review')).toMatchObject({ wait: expect.any(String) });
  });

  it('keeps fixed assignments without telemetry or when disabled and honors an explicit secondary during backoff', () => {
    const input = { now, providerBackoffUntil: {} };
    expect(routeModel(input, DEFAULT_POLICY, revision, 'implement')).toEqual(models.revise);
    const fixed = Policy.parse({ models: { adaptive: false, secondary: { provider: 'claude', model: 'specific' } } });
    expect(routeModel(load(10, 95), fixed, revision, 'implement')).toEqual(models.revise);
    expect(routeModel({ ...input, providerBackoffUntil: { codex: now + 1 } }, fixed, revision, 'implement'))
      .toMatchObject({ provider: 'claude', model: 'specific' });
  });

  it('protects the review reserve across windows and bounds background dispatch near it', () => {
    const input = load(100, 10);
    input.accounts[1]!.limits.push(limit(80, 'This week'));
    expect(routeModel(input, fixedSample, revision, 'implement').wait).toMatch(/reserv/i);
    expect(routeModel(input, fixedSample, large, 'review', 3)).toEqual(models.reviewComplex);
    expect(routeModel(load(45, 80), fixedSample, revision, 'implement')).toMatchObject({ provider: 'claude' });
    expect(routeModel(load(100, 70), fixedSample, revision, 'implement', 1)).toEqual(models.revise);
    expect(routeModel(load(100, 70), fixedSample, revision, 'implement', 2).wait).toBeTruthy();
    expect(routeModel(load(100, 69), fixedSample, revision, 'implement', 2)).toEqual(models.revise);
    const off = Policy.parse({ models: { reviewReservePercent: 0 } });
    expect(routeModel(load(100, 85), off, revision, 'implement', 4)).toEqual(models.revise);
  });
});

describe('implementation comparisons', () => {
  const healthy = load(20, 30);
  const tasks = Array.from({ length: 100 }, (_, i) => ({ ...work, id: `feature-${i}` }));
  const trial = tasks.find(t => routeModel(healthy, DEFAULT_POLICY, t, 'implement').model === models.trial.model)!;
  const regular = tasks.find(t => routeModel(healthy, DEFAULT_POLICY, t, 'implement').model === models.implement.model)!;

  it('keeps a stable cohort across queue order, retries and restarts, excluding large tasks and pressured accounts', () => {
    const choices = (list: Task[]) => list.map(t => routeModel(healthy, DEFAULT_POLICY, t, 'implement').model);
    const first = choices(tasks);
    expect(new Set(first)).toEqual(new Set([models.implement.model, models.trial.model]));
    expect(choices(tasks.toReversed().map(t => ({ ...t, attempts: 2 })))).toEqual(first.toReversed());
    expect(routeModel(load(20, 70), DEFAULT_POLICY, trial, 'implement')).toEqual(models.implement);
    expect(routeModel(healthy, fixedSample, trial, 'implement')).toEqual(models.implement);
    expect(routeModel(healthy, DEFAULT_POLICY, { ...trial, complexity: 'large' }, 'implement')).toEqual(models.implementComplex);
  });

  it('promotes consistent speed, token or approval benefits with enough comparable reviews', () => {
    for (const improvement of [{ medianMs: 85_000 }, { inputTokens: 70_000 }, { approved: 24 }]) {
      const performance = [stats(models.implement), stats(models.trial, improvement)];
      expect(routeModel({ ...healthy, performance }, DEFAULT_POLICY, regular, 'implement')).toMatchObject(models.trial);
    }
    const performance = [stats(models.implement, { medianMs: 80_000 }), stats(models.trial)];
    expect(routeModel({ ...healthy, performance }, DEFAULT_POLICY, trial, 'implement')).toEqual(models.implement);
  });

  it('rejects weak, unrelated, unreliable or lower-quality evidence, even when the model finishes much faster', () => {
    const candidate = stats(models.trial, { medianMs: 40_000 });
    for (const change of [{ reviewed: 19, approved: 15 }, { repoId: 'other' }, { role: 'revise' as const },
      { approved: 19 }, { succeeded: 95 }, { medianMs: null }, { inputTokens: 150_000 }]) {
      const performance = [stats(models.implement), { ...candidate, ...change }];
      expect(routeModel({ ...healthy, performance }, DEFAULT_POLICY, regular, 'implement')).toEqual(models.implement);
    }
  });

  it('compares revision outcomes separately and never lets speed override quota', () => {
    const performance = [stats(models.revise, { role: 'revise' }), stats(models.implement, { role: 'revise', medianMs: 50_000 })];
    expect(routeModel({ ...healthy, performance }, DEFAULT_POLICY, revision, 'implement')).toMatchObject(models.implement);
    expect(routeModel({ ...load(100, 30), performance }, DEFAULT_POLICY, revision, 'implement')).toEqual(models.revise);
  });
});
