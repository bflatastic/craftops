import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { Change, DEFAULT_POLICY, Snapshot, TaskDetail, UsageReport } from '@craftops/contracts';
import type { GitHubEvent, Policy } from '@craftops/contracts';
import { createFakeAccounts, demoAccounts } from '@craftops/test-fixtures';
import { PolicyError } from './index';
import { outputSchema } from './prompts';
import { REPO, USER, harness } from './testing';
import type { ChangeBatch } from './types';

const webhook = (deliveryId: string, over: Partial<GitHubEvent> = {}): GitHubEvent => ({ deliveryId, repo: { owner: 'acme', name: 'app' }, kind: 'issue', action: 'opened', number: 1, headSha: null, ...over });

describe('discovery', () => {
  it('registers repositories disabled and read-only, and never lists a disabled one', async () => {
    const h = harness();
    const repos = await h.core.syncRepos(USER);
    expect(repos).toEqual([expect.objectContaining({ id: 'acme--app', owner: 'acme', name: 'app', defaultBranch: 'main', enabled: false, mode: 'read_only' })]);
    h.issue('One');
    await h.settle();
    expect(h.tasks()).toEqual([]);
    expect(h.github.calls.some((c) => c.method === 'listWorkItems')).toBe(false);

    // syncing again changes nothing, in particular not an explicit activation
    h.core.patchRepo('acme--app', { enabled: true, mode: 'draft_pr', priority: 1 }, USER);
    expect(await h.core.syncRepos(USER)).toEqual([expect.objectContaining({ enabled: true, mode: 'draft_pr', priority: 1 })]);
    await h.settle();
    expect(h.tasks()).toHaveLength(1);
    expect(h.core.repos()[0]).toMatchObject({ health: 'ok', lastSyncedAt: new Date(h.clock.now()).toISOString() });
    expect(h.core.patchRepo('nope', { enabled: true }, USER)).toBeNull();
    await h.core.stop();
  });

  it('deduplicates webhook deliveries and never duplicates a task, however often an item is listed', async () => {
    const h = harness({ core: { reconcileMs: 3600_000 } });
    await h.enable();
    await h.round();
    h.issue('One');
    // inside the reconcile interval nothing is listed until a webhook says so
    await h.round();
    expect(h.tasks()).toEqual([]);

    expect(h.core.ingestWebhook(webhook('d-1'))).toBe(true);
    expect(h.core.ingestWebhook(webhook('d-1'))).toBe(false);
    expect(h.core.ingestWebhook(webhook('d-2', { action: 'labeled' }))).toBe(true);
    expect(h.core.events({ type: 'github.webhook', limit: 10 }).map((e) => e.correlationId)).toEqual(['d-2', 'd-1']);
    await h.settle();
    expect(h.tasks().map((t) => t.number)).toEqual([1]);

    for (const id of ['d-3', 'd-4', 'd-5']) {
      h.core.ingestWebhook(webhook(id, { action: 'edited' }));
      await h.round();
    }
    expect(h.tasks().map((t) => t.number)).toEqual([1]);
    expect(h.core.events({ type: 'task.admitted', limit: 10 })).toHaveLength(1);
    // a delivery for a repository we do not know is recorded and ignored
    expect(h.core.ingestWebhook(webhook('d-6', { repo: { owner: 'other', name: 'repo' } }))).toBe(true);
    await h.core.stop();
  });

  it('follows closes, label changes and unreachable repositories', async () => {
    const h = harness();
    await h.enable();
    h.claude.script.implement = { fail: { failureClass: 'provider_error' } };
    h.issue('Will be closed');
    h.issue('Will lose its label');
    await h.settle();

    h.github.close(REPO, 1);
    h.github.update(REPO, 2, { labels: ['needs-discussion'] });
    h.clock.advance(1000);
    await h.settle();
    expect(h.task(1)).toMatchObject({ state: 'closed', stateReason: 'Issue was closed on GitHub' });
    expect(h.task(2)).toMatchObject({ state: 'blocked', labels: ['needs-discussion'], stateReason: 'No longer eligible: Carries the blocked label "needs-discussion"' });

    h.github.intercept.listWorkItems = () => {
      throw new Error('502 Bad Gateway, token ghp_abcdefghijklmnopqrstuvwxyz012345');
    };
    await h.round();
    await h.round();
    expect(h.core.repos()[0]).toMatchObject({ health: 'unreachable', healthDetail: '502 Bad Gateway, token [REDACTED]' });
    expect(h.core.events({ type: 'repo.unreachable', limit: 10 })).toHaveLength(1);
    h.github.intercept = {};
    h.clock.advance(1000);
    await h.round();
    expect(h.core.repos()[0]).toMatchObject({ health: 'ok', healthDetail: null });
    await h.core.stop();
  });
});

describe('policy', () => {
  it('seeds the shipped policy, then validates, versions and audits every update', async () => {
    const h = harness();
    const initial = h.core.policy(null);
    expect(initial).toMatchObject({ repoId: null, version: 1 });
    expect((initial.effective as Policy).concurrency.global).toBe(2);
    expect(initial.workflowMd).toContain('What CraftOps will never do');

    const updated = h.core.updatePolicy({ repoId: null, yaml: 'concurrency:\n  global: 3\n', workflowMd: '# Ours', note: 'More agents' }, USER);
    expect(updated).toMatchObject({ version: 2, yaml: 'concurrency:\n  global: 3\n', workflowMd: '# Ours' });
    expect((updated.effective as Policy).concurrency).toMatchObject({ global: 3, perRepo: 2 });
    expect(h.core.snapshot().server).toMatchObject({ policyVersion: 2, slots: { aiLimit: 3 } });
    expect(h.core.policyHistory(null)).toEqual([
      expect.objectContaining({ version: 2, repoId: null, author: 'tester', note: 'More agents' }),
      expect.objectContaining({ version: 1, author: 'system' }),
    ]);
    expect(h.core.events({ type: 'policy.updated', limit: 5 })).toEqual([expect.objectContaining({ actor: USER, data: { version: 2, note: 'More agents' } })]);
    await h.core.stop();
  });

  it('rejects invalid policy with the issues and changes nothing', async () => {
    const h = harness();
    const attempt = (yaml: string) => {
      try {
        h.core.updatePolicy({ repoId: null, yaml }, USER);
      } catch (error) {
        return error;
      }
    };
    const outOfRange = attempt('concurrency:\n  global: 51\n');
    expect(outOfRange).toBeInstanceOf(PolicyError);
    expect((outOfRange as PolicyError).issues).toEqual([{ path: 'concurrency.global', message: 'Must be at most 50.' }]);
    expect(h.core.validatePolicy(null, 'concurrency: { global: 50, perRepo: 50 }')).toMatchObject({ ok: true });
    expect(h.core.validatePolicy(null, 'concurrency: { perRepo: 51 }')).toMatchObject({ ok: false, issues: [{ path: 'concurrency.perRepo' }] });
    expect((attempt('concurency:\n  global: 3\n') as PolicyError).issues[0]).toMatchObject({ path: 'concurency' });
    expect((attempt('review: { maxRevisions: 99 }') as PolicyError).issues[0]).toMatchObject({ path: 'review.maxRevisions' });
    expect(attempt('just: [unclosed')).toBeInstanceOf(PolicyError);

    expect(h.core.validatePolicy(null, 'concurrency:\n  global: 99\n')).toMatchObject({ ok: false, effective: null, issues: [{ path: 'concurrency.global' }] });
    expect(h.core.validatePolicy(null, 'concurrency:\n  global: 4\n')).toMatchObject({ ok: true, issues: [] });
    expect(h.core.policy(null).version).toBe(1);
    expect(h.core.events({ type: 'policy.updated', limit: 5 })).toEqual([]);
    await h.core.stop();
  });

  it('keeps a repository’s rule files with its policy, and refuses ones it cannot tell apart', async () => {
    const h = harness();
    const repo = await h.enable();
    const issues = (update: Parameters<typeof h.core.updatePolicy>[0]) => {
      try {
        h.core.updatePolicy(update, USER);
      } catch (error) {
        return (error as PolicyError).issues;
      }
    };
    expect(h.core.policy(repo.id).ruleFiles).toEqual([]);

    const saved = h.core.updatePolicy({ repoId: repo.id, yaml: '', ruleFiles: [{ name: ' Testing ', text: 'Use vitest.' }, { name: 'Style', text: '' }] }, USER);
    expect(saved).toMatchObject({ version: 1, ruleFiles: [{ name: 'Testing', text: 'Use vitest.' }, { name: 'Style', text: '' }] });
    // a save that does not mention them (an older app, a restored version) keeps them
    expect(h.core.updatePolicy({ repoId: repo.id, yaml: 'review:\n  maxRevisions: 0\n' }, USER)).toMatchObject({ version: 2, ruleFiles: saved.ruleFiles });
    expect(h.core.policyHistory(repo.id)[0]).not.toHaveProperty('ruleFiles');

    expect(issues({ repoId: repo.id, yaml: '', ruleFiles: [{ name: 'Style', text: 'a' }, { name: 'style ', text: 'b' }] })).toEqual([{ path: '', message: 'Two rule files are named "style". Give each its own name.' }]);
    expect(issues({ repoId: repo.id, yaml: '', ruleFiles: [{ name: ' ', text: 'a' }] })).toEqual([{ path: '', message: 'Every rule file needs a name.' }]);
    expect(h.core.policy(repo.id)).toMatchObject({ version: 2, ruleFiles: saved.ruleFiles });

    // the global policy has its own list, under the same names if it likes; saving it keeps WORKFLOW.md
    const everywhere = [{ name: 'Style', text: 'No default exports.' }];
    expect(h.core.updatePolicy({ repoId: null, yaml: h.core.policy(null).yaml, ruleFiles: everywhere }, USER)).toMatchObject({ version: 2, ruleFiles: everywhere, workflowMd: h.core.policy(null).workflowMd });
    expect(h.core.policy(repo.id).ruleFiles).toEqual(saved.ruleFiles);
    expect(h.core.updatePolicy({ repoId: repo.id, yaml: '', ruleFiles: [] }, USER).ruleFiles).toEqual([]);
    expect(h.core.policy(null).ruleFiles).toMatchObject(everywhere);
    await h.core.stop();
  });

  it('gives a server from before the shipped directives existed its directives once, and never brings deleted ones back', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'craftops-directives-'));
    const dbPath = join(dir, 'craftops.db');
    const first = harness({ dbPath });
    const { ruleFiles: shipped, workflowMd } = first.core.policy(null);
    expect(shipped.map((file) => file.name)).toEqual(['Issues', 'Bug fixes', 'Pull request reviews', 'Features']);
    await first.core.stop();

    // as such a server left its database: a global policy without rule files, and no note that directives were added
    const old = new DatabaseSync(dbPath);
    old.exec("UPDATE policy_versions SET rule_files = '[]'; DELETE FROM meta WHERE key = 'directives_added';");
    old.close();
    const upgraded = harness({ dbPath, world: first.world });
    expect(upgraded.core.policy(null)).toMatchObject({ version: 2, ruleFiles: shipped, workflowMd });
    expect(upgraded.core.updatePolicy({ repoId: null, yaml: upgraded.core.policy(null).yaml, ruleFiles: [] }, USER).ruleFiles).toEqual([]);
    await upgraded.core.stop();

    const later = harness({ dbPath, world: first.world });
    expect(later.core.policy(null)).toMatchObject({ version: 3, ruleFiles: [] });
    const mine = { name: 'Mine', text: 'No default exports.', appliesTo: 'all' as const };
    later.core.updatePolicy({ repoId: null, yaml: later.core.policy(null).yaml, ruleFiles: [mine] }, USER);
    await later.core.stop();

    // a server from the first version of the shipped directives: it gets the file that is new, next to what it has
    const v1 = new DatabaseSync(dbPath);
    v1.exec("UPDATE meta SET value = '1' WHERE key = 'directives_added';");
    v1.close();
    const moved = harness({ dbPath, world: first.world });
    expect(moved.core.policy(null)).toMatchObject({ version: 5, ruleFiles: [mine, shipped.at(-1)] });
    expect(moved.core.policyHistory(null)[0]).toMatchObject({ author: 'system', note: 'Updated the shipped directives' });
    moved.core.updatePolicy({ repoId: null, yaml: moved.core.policy(null).yaml, ruleFiles: [mine] }, USER);
    await moved.core.stop();
    // deleted afterwards: it stays deleted
    const again = harness({ dbPath, world: first.world });
    expect(again.core.policy(null)).toMatchObject({ version: 6, ruleFiles: [mine] });
    await again.core.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it('merges a repository override over the global policy', async () => {
    const h = harness();
    const repo = await h.enable();
    h.policy('review:\n  maxRevisions: 1\nbudgets:\n  perTaskUsd: 9\n');

    const doc = h.core.updatePolicy({ repoId: repo.id, yaml: 'review:\n  maxRevisions: 0\n' }, USER);
    expect(doc).toMatchObject({ repoId: repo.id, version: 1 });
    expect((doc.effective as Policy).review.maxRevisions).toBe(0);
    expect((doc.effective as Policy).budgets.perTaskUsd).toBe(9);
    expect((h.core.policy(null).effective as Policy).review.maxRevisions).toBe(1);
    expect(h.core.repos()[0]!.policyOverride).toBe('review:\n  maxRevisions: 0\n');
    expect(h.core.policyHistory(repo.id)).toHaveLength(1);
    expect(() => h.core.updatePolicy({ repoId: 'nope', yaml: '' }, USER)).toThrow(PolicyError);
    expect(() => h.core.patchRepo(repo.id, { policyOverride: 'review:\n  maxRevisions: 99\n' }, USER)).toThrow(PolicyError);
    expect(h.core.repos()[0]!.policyOverride).toBe('review:\n  maxRevisions: 0\n');

    // the override decides: no revision at all for this repository
    h.codex.script.review = { output: { verdict: 'request_changes', summary: 'No.', findings: [] } };
    const number = h.issue('One');
    await h.settle();
    expect(h.task(number)).toMatchObject({ state: 'blocked', revision: 0 });
    expect(h.claude.calls.filter((c) => c.role === 'implement')).toHaveLength(1);
    await h.core.stop();
  });

  it('asks providers for a strict answer schema: no extra properties, every property required, at every level', () => {
    const strict = (node: unknown, path: string): void => {
      if (Array.isArray(node)) return node.forEach((child, i) => strict(child, `${path}[${i}]`));
      if (typeof node !== 'object' || node === null) return;
      const schema = node as Record<string, unknown>;
      if (schema.type === 'object') {
        expect(schema.additionalProperties, path).toBe(false);
        expect([...(schema.required as string[])].sort(), path).toEqual(Object.keys(schema.properties as object).sort());
      }
      for (const [key, child] of Object.entries(schema)) strict(child, `${path}.${key}`);
    };
    for (const role of ['triage', 'implement', 'review', 'plan'] as const) {
      const schema = outputSchema(role);
      expect(schema.type).toBe('object');
      strict(schema, role);
    }
  });
});

describe('change feed and read models', () => {
  it('shows the accounts work runs on, reads their limits again every five minutes, and tells clients when they change', async () => {
    expect(harness().core.snapshot().accounts).toEqual([]);

    const accounts = createFakeAccounts(demoAccounts(0));
    let reads = 0;
    accounts.refresh = async () => void reads++;
    const h = harness({ accounts });
    expect(h.core.snapshot().accounts.map((account) => [account.provider, account.email, account.active])).toEqual([['claude', 'you@example.com', true], ['claude', 'studio@example.com', false], ['codex', 'you@example.com', true]]);
    expect(h.core.accounts).toBe(accounts);

    await h.core.tick();
    await h.core.tick();
    expect(reads).toBe(1);
    h.clock.advance(5 * 60_000);
    await h.core.tick();
    expect(reads).toBe(2);

    const batches: ChangeBatch[] = [];
    h.core.onChange((batch) => batches.push(batch));
    const started = await accounts.signIn({ email: 'third@example.com' });
    expect(batches.at(-1)!.changes).toEqual([{ entity: 'accounts', data: accounts.list() }]);
    expect(h.core.snapshot()).toMatchObject({ seq: batches.at(-1)!.seq, accounts: [{}, {}, {}, { id: started!.id, state: 'signing_in' }] });
    expect(() => Change.parse(batches.at(-1)!.changes[0])).not.toThrow();
  });

  it('numbers batches strictly, replays them, and reports when a client is too far behind', async () => {
    const h = harness();
    const batches: ChangeBatch[] = [];
    const unsubscribe = h.core.onChange((b) => batches.push(b));
    await h.enable();
    h.issue('One');
    await h.settle();

    expect(batches.length).toBeGreaterThan(5);
    const first = batches[0]!.seq;
    expect(batches.map((b) => b.seq)).toEqual(batches.map((_, i) => first + i));
    expect(h.core.snapshot().seq).toBe(batches.at(-1)!.seq);
    for (const batch of batches) for (const change of batch.changes) expect(() => Change.parse(change)).not.toThrow();
    // a run starting or ending also tells clients about slots and spend
    const withRun = batches.filter((b) => b.changes.some((c) => c.entity === 'run'));
    expect(withRun.length).toBeGreaterThan(4);
    for (const batch of withRun) expect(batch.changes.map((c) => c.entity)).toEqual(expect.arrayContaining(['run', 'server', 'usage']));
    // one copy per entity in a batch
    for (const batch of batches) {
      const ids = batch.changes.flatMap((c) => (c.entity === 'task' ? [c.data.id] : []));
      expect(new Set(ids).size).toBe(ids.length);
    }

    const middle = batches[3]!.seq;
    expect(h.core.changesSince(middle)).toEqual(batches.slice(4));
    expect(h.core.changesSince(batches.at(-1)!.seq)).toEqual([]);
    expect(h.core.changesSince(batches.at(-1)!.seq + 5)).toBeNull();

    // only the last ~500 batches are kept
    unsubscribe();
    for (let i = 0; i < 520; i++) h.core.audit({ type: 'test.noise', level: 'info', message: `n${i}`, actor: USER });
    expect(batches.at(-1)!.seq).toBeLessThan(h.core.snapshot().seq - 500);
    expect(h.core.changesSince(middle)).toBeNull();
    expect(h.core.changesSince(h.core.snapshot().seq - 10)).toHaveLength(10);
    await h.core.stop();
  });

  it('keeps the sequence across a restart and makes old clients resync', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'craftops-core-'));
    const dbPath = join(dir, 'craftops.db');
    const a = harness({ dbPath });
    await a.enable();
    const seq = a.core.snapshot().seq;
    expect(seq).toBeGreaterThan(0);
    await a.core.stop();

    const b = harness({ dbPath, world: a.world });
    // a new process is a new feed: its numbers continue, and every position from the old process means "refetch"
    const boot = b.core.snapshot().seq;
    expect(boot).toBeGreaterThan(seq);
    expect(b.core.changesSince(seq)).toBeNull();
    expect(b.core.changesSince(boot - 1)).toBeNull();
    expect(b.core.changesSince(boot)).toEqual([]);
    b.core.audit({ type: 'test.noise', level: 'info', message: 'x', actor: USER });
    expect(b.core.snapshot().seq).toBe(boot + 1);
    expect(b.core.changesSince(boot)).toHaveLength(1);
    expect(b.core.repos()).toHaveLength(1);
    await b.core.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('serves a snapshot and task details that satisfy the contract schemas', async () => {
    const h = harness();
    await h.enable();
    h.policy('validation:\n  commands:\n    - { name: test, run: npm test }\n');
    h.codex.script.review = [{ output: { verdict: 'request_changes', summary: 'Hm.', findings: [{ severity: 'major', file: 'a.ts', line: 1, title: 'T', rationale: 'R', suggestion: null }] } }, {}];
    h.claude.script.implement = { logs: ['Reading files', 'token ghp_abcdefghijklmnopqrstuvwxyz012345 leaked'], tools: [{ name: 'Edit', summary: 'src/a.ts' }] };
    const lines: string[] = [];
    h.core.onLog((_taskId, _runId, batch) => lines.push(...batch));
    const issue = h.issue('One');
    const pr = h.github.addPr(REPO, { title: 'Two', author: 'mika' });
    await h.settle();

    const snapshot = h.core.snapshot();
    expect(Snapshot.parse(snapshot)).toEqual(snapshot);
    expect(snapshot.server).toMatchObject({ mode: 'live', version: '0.0.0-test', paused: false });
    expect(snapshot.recentEvents[0]!.seq).toBeGreaterThan(snapshot.recentEvents[1]!.seq);
    for (const [number, kind] of [[issue, 'issue'], [pr.number, 'pr_review']] as const) {
      const detail = h.detail(number, kind);
      expect(TaskDetail.parse(detail)).toEqual(detail);
      expect(detail.timeline[0]!.seq).toBeLessThan(detail.timeline.at(-1)!.seq);
    }
    expect(h.core.taskDetail('missing')).toBeNull();

    // logs are redacted before they are streamed or stored
    expect(lines).toContain('token [REDACTED] leaked');
    expect(lines.join('\n')).not.toContain('ghp_');
    expect(h.detail(issue).logTail.join('\n')).not.toContain('ghp_');
    expect(h.detail(issue).logTail).toEqual(expect.arrayContaining(['$ npm test', 'test: passed']));
    // every run's own log is kept after it ends, for its steps in the chat; a run of another task is not this task's
    const { runs, runLogs, task } = h.detail(issue);
    const validation = runs.find((run) => run.role === 'validate')!;
    expect(runLogs).toContain(validation.id);
    expect(h.core.runLog(task.id, validation.id)).toEqual(expect.arrayContaining(['$ npm test', 'test: passed']));
    expect(h.core.runLog(task.id, validation.id)!.join('\n')).not.toContain('ghp_');
    expect(h.core.runLog(h.task(pr.number, 'pr_review').id, validation.id)).toBeNull();

    // events can be filtered and paged
    const page = h.core.events({ taskId: h.task(issue).id, type: 'task.transition', limit: 3 });
    expect(page).toHaveLength(3);
    const next = h.core.events({ taskId: h.task(issue).id, type: 'task.transition', before: page.at(-1)!.seq, limit: 3 });
    expect(next[0]!.seq).toBeLessThan(page.at(-1)!.seq);
    await h.core.stop();
  });

  it('reports usage per day, provider, model, role and repository, with measured and estimated cost apart', async () => {
    const h = harness();
    await h.enable();
    h.codex.script.review = { usage: { inputTokens: 5000, outputTokens: 400, costUsd: 0.2, estimated: true } };
    const number = h.issue('One');
    await h.settle();
    h.github.setChecks(REPO, h.task(number).headSha!, [{ name: 'build' }]);
    await h.settle();

    const report = h.core.usage(7);
    expect(UsageReport.parse(report)).toEqual(report);
    const { triage, implement, review } = DEFAULT_POLICY.models;
    expect(report.buckets).toEqual([
      expect.objectContaining({ day: '2026-01-15', provider: triage.provider, model: triage.model, role: 'triage', repoId: 'acme--app', runs: 1, failedRuns: 0, inputTokens: 1200, outputTokens: 300, costUsd: 0.01, estimatedCostUsd: 0 }),
      expect.objectContaining({ provider: implement.provider, model: implement.model, role: 'implement', runs: 1, costUsd: 0.01 }),
      expect.objectContaining({ provider: review.provider, model: review.model, role: 'review', runs: 1, costUsd: 0, estimatedCostUsd: 0.2 }),
    ]);
    expect(report.performance).toContainEqual(expect.objectContaining({ model: implement.model, role: 'implement', reviewed: 1, approved: 1 }));
    expect(report.summary).toEqual({ todayUsd: 0.22, monthUsd: 0.22, dailyLimitUsd: 25, monthlyLimitUsd: 300, estimated: true });
    expect(report).toMatchObject({ costPerReviewedPrUsd: 0.22, successRate: 1, revisionRate: 0 });
    expect(h.task(number).usage).toMatchObject({ costUsd: 0.22, inputTokens: 7400, estimated: true });

    // nothing settled yet: the rates are undefined rather than zero
    const empty = harness();
    expect(empty.core.usage(30)).toMatchObject({ buckets: [], performance: [], costPerReviewedPrUsd: null, successRate: null, revisionRate: null });
    await empty.core.stop();
    await h.core.stop();
  });
});

describe('setup health and backup', () => {
  it('walks the setup checklist with a plain next step for everything that is not ready', async () => {
    const h = harness();
    let health = await h.core.setupHealth();
    expect(health.items.map((i) => i.id)).toEqual(['server', 'github', 'repositories', 'claude', 'codex', 'isolation', 'policy', 'push']);
    expect(health.liveReady).toBe(false);
    expect(health.items.find((i) => i.id === 'repositories')).toMatchObject({ status: 'not_configured', action: expect.stringContaining('Sync repositories') });
    for (const item of health.items) expect(item.action === null).toBe(item.status === 'ok');

    await h.enable();
    health = await h.core.setupHealth();
    expect(health.liveReady).toBe(true);
    expect(health.items.filter((i) => i.status !== 'ok').map((i) => i.id)).toEqual(['isolation', 'policy']);

    h.codex.availability = { ok: false, detail: 'Not signed in' };
    h.github.intercept.botLogin = () => {
      throw new Error('401 Bad credentials');
    };
    health = await h.core.setupHealth();
    expect(health.liveReady).toBe(false);
    expect(health.items.find((i) => i.id === 'codex')).toMatchObject({ status: 'error', detail: 'Not signed in' });
    expect(health.items.find((i) => i.id === 'github')).toMatchObject({ status: 'error', detail: expect.stringContaining('401 Bad credentials') });
    await h.core.stop();
  });

  it('writes a consistent, timestamped backup that opens as a database', async () => {
    const h = harness();
    await h.enable();
    h.issue('One');
    await h.settle();
    const dir = mkdtempSync(join(tmpdir(), 'craftops-backup-'));
    const { path, bytes } = await h.core.backup(join(dir, 'nested'));

    expect(path).toBe(join(dir, 'nested', 'craftops-20260115T120000Z.db'));
    expect(bytes).toBeGreaterThan(4096);
    const copy = new DatabaseSync(path);
    expect(copy.prepare('SELECT COUNT(*) AS n FROM tasks').get()).toEqual({ n: 1 });
    expect(copy.prepare("SELECT state FROM tasks").get()).toEqual({ state: 'waiting_ci' });
    copy.close();
    await h.core.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
});
