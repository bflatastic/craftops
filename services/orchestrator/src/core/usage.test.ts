import { describe, expect, it, onTestFinished } from 'vitest';
import { DEFAULT_POLICY, UsageReport, ZERO_USAGE, type Run } from '@craftops/contracts';
import { tinyDemoSeed } from '@craftops/test-fixtures';
import { migrate, openDb } from '../db';
import { MIGRATIONS } from './migrations';
import { createStore } from './store';
import { modelPerformance, usageReport } from './usage';

const now = Date.UTC(2026, 0, 15, 12);
const at = (offset = 0) => new Date(now + offset).toISOString();

function fixture() {
  const db = openDb(':memory:');
  onTestFinished(() => db.close());
  migrate(db, 'core', MIGRATIONS);
  const store = createStore(db, () => now);
  const { repos, tasks, runs } = tinyDemoSeed(now);
  store.saveRepo(repos[0]!);
  store.saveRepo({ ...repos[0]!, id: 'second', name: 'second' });
  for (const task of tasks) store.seed.task(task);
  store.seed.task({ ...tasks[0]!, id: 'another', repoId: 'second' });
  const record = (id: string, changes: Partial<Run> = {}) => {
    const run = {
      ...runs[0]!, id, taskId: 'tiny-1', startedAt: at(-1000), endedAt: at(),
      usage: { ...ZERO_USAGE, inputTokens: 200, outputTokens: 60, cacheReadTokens: 75, cacheWriteTokens: 12 },
      ...changes,
    };
    store.seed.run(run);
    return run;
  };
  const written = (run: Run, to = 'validating') => store.event({
    type: 'task.transition', repoId: run.repoId, taskId: run.taskId, runId: run.id, message: to, data: { to, sha: run.sha },
  });
  const review = (sha: string, verdict: string, taskId = 'tiny-1') => store.event({
    type: 'review.recorded', repoId: 'tinycraft', taskId, message: verdict, data: { sha, verdict },
  });
  return { store, record, written, review };
}

describe('model performance', () => {
  it('counts finished AI attempts and tokens, using successful durations only, grouped by repo, provider, model and role', () => {
    const { store, record } = fixture();
    record('crossed-midnight', { startedAt: at(-15_000) });
    record('normal');
    record('timeout', { status: 'timeout', startedAt: at(-90_000) });
    record('failure', { status: 'failed', usage: ZERO_USAGE });
    record('cancelled', { status: 'cancelled' });
    record('running', { status: 'running', endedAt: null });
    record('noop', { role: 'implement', stage: 'planning', usage: ZERO_USAGE });
    record('validation', { role: 'validate', provider: 'none', model: null });
    record('stale', { endedAt: at(-1) });
    record('other-repo', { repoId: 'second', taskId: 'another' });
    record('other-provider', { provider: 'codex' });
    record('other-model', { model: 'different', status: 'failed' });
    record('other-role', { role: 'plan' });
    const rows = modelPerformance(store, at());
    expect(rows).toHaveLength(5);
    expect(rows).toContainEqual({
      provider: 'claude', repoId: 'tinycraft', model: 'claude-haiku-5-5', role: 'triage', runs: 4, succeeded: 2, reviewed: 0,
      approved: 0, medianMs: 8000, inputTokens: 600, outputTokens: 180, cacheReadTokens: 225, cacheWriteTokens: 36,
    });
    expect(rows).toContainEqual(expect.objectContaining({ model: 'different', medianMs: null, runs: 1, succeeded: 0 }));
    expect(rows).toContainEqual(expect.objectContaining({ repoId: 'second', medianMs: 1000, runs: 1 }));
    expect(modelPerformance(store, at(1))).toEqual([]);
  });

  it('attributes the first verdict on each exact task and commit to its writer, even when timestamps tie', () => {
    const { store, record, written, review } = fixture();
    review('first', 'approve');
    written(record('build', { role: 'implement', stage: 'planning', sha: 'first' }));
    review('first', 'approve', 'tiny-2');
    review('other', 'approve');
    review('first', 'request_changes');
    review('first', 'approve');
    written(record('reply', { role: 'implement', stage: 'implementing', sha: 'answered' }), 'blocked');
    review('answered', 'approve');
    written(record('fix', { role: 'implement', stage: 'revising', sha: 'second' }), 'waiting_scope_lock');
    written(record('restart', { role: 'implement', stage: 'planning', sha: 'second', usage: ZERO_USAGE }));
    written(record('repeat', { role: 'implement', stage: 'implementing', sha: 'second' }));
    review('second', 'approve');
    record('review', { role: 'review', stage: 'reviewing', sha: 'second' });
    const report = usageReport(store, DEFAULT_POLICY, now, 1);
    expect(UsageReport.parse(report)).toEqual(report);
    expect(report.performance).toEqual([
      expect.objectContaining({ role: 'implement', runs: 3, reviewed: 1, approved: 0 }),
      expect.objectContaining({ role: 'review', runs: 1, reviewed: 0, approved: 0 }),
      expect.objectContaining({ role: 'revise', runs: 1, reviewed: 1, approved: 1 }),
    ]);
    expect(UsageReport.parse({ ...report, performance: undefined }).performance).toBeUndefined();
  });
});
