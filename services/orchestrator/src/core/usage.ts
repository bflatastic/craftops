import type { ModelPerformance, Policy, UsageBucket, UsageReport, UsageSummary } from '@craftops/contracts';
import type { Store } from './store';

const DAY_MS = 86_400_000;
/** Budgets reset at midnight UTC, the same everywhere the service runs. */
const dayStart = (now: number) => new Date(Math.floor(now / DAY_MS) * DAY_MS).toISOString();
const monthStart = (now: number) => new Date(Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1)).toISOString();
const round = (usd: number) => Math.round(usd * 1e6) / 1e6;

const COST = "json_extract(usage, '$.costUsd')";
const ESTIMATED = "json_extract(usage, '$.estimated')";
const TOKENS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const;
const tokenColumns = (aggregate: boolean) => TOKENS.map((key) => {
  const value = `COALESCE(json_extract(usage, '$.${key}'), 0)`;
  return `${aggregate ? `SUM(${value})` : value} AS ${key}`;
}).join(', ');
/** Spend belongs to the day a run ended (a run still going: the day it started), so a run across midnight counts against the budget that is open. */
const SPENT_AT = 'COALESCE(ended_at, started_at)';

function spendSince(store: Store, since: string): { usd: number; estimated: boolean } {
  const row = store.sql(`SELECT COALESCE(SUM(${COST}), 0) AS usd, COALESCE(MAX(${ESTIMATED}), 0) AS estimated FROM runs WHERE ${SPENT_AT} >= ?`).get(since) as { usd: number; estimated: number };
  return { usd: round(row.usd), estimated: row.estimated === 1 };
}

export function usageSummary(store: Store, policy: Policy, now: number): UsageSummary {
  const today = spendSince(store, dayStart(now));
  const month = spendSince(store, monthStart(now));
  return { todayUsd: today.usd, monthUsd: month.usd, dailyLimitUsd: policy.budgets.dailyUsd, monthlyLimitUsd: policy.budgets.monthlyUsd, estimated: today.estimated || month.estimated };
}

/**
 * Use the same samples for reporting and routing. Planning can write code in the
 * same run. A revision is a separate workload even when both use the same model.
 * The transition to validation (or a wait for files after committing) identifies
 * the author. A successful chat reply can also have a SHA, inherited at dispatch.
 */
export function modelPerformance(store: Store, since: string): ModelPerformance[] {
  return store.sql(`
    WITH samples AS MATERIALIZED (
      SELECT id, repo_id AS repoId, task_id, sha, ended_at, provider, COALESCE(model, '') AS model,
        CASE WHEN role = 'implement' AND stage = 'revising' THEN 'revise' ELSE role END AS role,
        status = 'succeeded' AS ok,
        MAX(0, ROUND((julianday(ended_at) - julianday(started_at)) * ${DAY_MS})) AS elapsed,
        ${tokenColumns(false)}
      FROM runs
      WHERE ended_at >= $since AND role != 'validate' AND provider != 'none'
        AND status IN ('succeeded', 'failed', 'timeout')
        -- A successful restart after a scope wait can reuse the commit without invoking a model.
        AND (status != 'succeeded' OR inputTokens > 0 OR outputTokens > 0 OR cacheReadTokens > 0 OR cacheWriteTokens > 0)
    ), evidence AS MATERIALIZED (
      -- Read the audit trail once, retaining only the fields needed for attribution.
      SELECT seq, ts, type, task_id, run_id, json_extract(data, '$.sha') AS sha
      FROM events WHERE ts >= $since AND (type = 'review.recorded' OR
        (type = 'task.transition' AND json_extract(data, '$.to') IN ('validating', 'waiting_scope_lock')))
    ), written AS (
      SELECT s.task_id, s.sha, MIN(e.seq) AS writing
      FROM evidence e JOIN samples s ON s.id = e.run_id AND s.task_id = e.task_id
      WHERE e.type = 'task.transition' AND e.ts >= s.ended_at AND (e.sha IS NULL OR e.sha = s.sha)
        AND s.ok AND s.role IN ('implement', 'revise') AND s.sha IS NOT NULL
      GROUP BY s.task_id, s.sha
    ), first_reviews AS (
      -- Event sequence preserves order even when two operations share a timestamp.
      SELECT w.writing, MIN(e.seq) AS review
      FROM written w JOIN evidence e ON e.task_id = w.task_id AND e.seq > w.writing
      WHERE e.type = 'review.recorded' AND e.sha = w.sha
      GROUP BY w.writing
    ), verdicts AS (
      SELECT writer.run_id, json_extract(reviewer.data, '$.verdict') AS verdict
      FROM first_reviews r JOIN events writer ON writer.seq = r.writing JOIN events reviewer ON reviewer.seq = r.review
    ), ranked AS (
      SELECT *, ROW_NUMBER() OVER timings AS position, SUM(ok) OVER timings AS successes
      FROM samples WINDOW timings AS (PARTITION BY repoId, provider, model, role
        ORDER BY ok DESC, elapsed ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)
    )
    SELECT repoId, provider, model, role, COUNT(*) AS runs, SUM(ok) AS succeeded,
      COUNT(verdict) AS reviewed, COUNT(*) FILTER (WHERE verdict = 'approve') AS approved,
      AVG(elapsed) FILTER (WHERE ok AND position IN ((successes + 1) / 2, (successes + 2) / 2)) AS medianMs,
      SUM(inputTokens) AS inputTokens, SUM(outputTokens) AS outputTokens,
      SUM(cacheReadTokens) AS cacheReadTokens, SUM(cacheWriteTokens) AS cacheWriteTokens
    FROM ranked LEFT JOIN verdicts ON verdicts.run_id = ranked.id
    GROUP BY repoId, provider, model, role ORDER BY repoId, provider, model, role
  `).all({ since }) as unknown as ModelPerformance[];
}

export function usageReport(store: Store, policy: Policy, now: number, days: number): UsageReport {
  const since = new Date(Date.parse(dayStart(now)) - (Math.max(1, Math.floor(days)) - 1) * DAY_MS).toISOString();
  // deterministic validation runs spend no tokens, so they are not usage
  const buckets = store
    .sql(
      `SELECT substr(${SPENT_AT}, 1, 10) AS day, provider, COALESCE(model, '') AS model, role, repo_id AS repoId,
         COUNT(*) AS runs, SUM(status IN ('failed', 'timeout')) AS failedRuns,
         ${tokenColumns(true)},
         SUM(CASE WHEN ${ESTIMATED} THEN 0 ELSE ${COST} END) AS costUsd, SUM(CASE WHEN ${ESTIMATED} THEN ${COST} ELSE 0 END) AS estimatedCostUsd,
         SUM(CASE WHEN ended_at IS NULL THEN 0 ELSE (julianday(ended_at) - julianday(started_at)) * ${DAY_MS} END) AS elapsedMs
       FROM runs WHERE ${SPENT_AT} >= ? AND provider != 'none'
       GROUP BY day, provider, model, role, repo_id ORDER BY day, provider, model, role, repo_id`,
    )
    .all(since) as unknown as UsageBucket[];

  // outcomes of tasks that stopped moving inside the range
  const outcomes = store
    .sql(
      `SELECT SUM(state IN ('ready_for_merge', 'completed')) AS reviewed, COUNT(*) AS settled, SUM(revision > 0) AS revised,
         SUM(CASE WHEN state IN ('ready_for_merge', 'completed') THEN json_extract(usage, '$.costUsd') ELSE 0 END) AS reviewedCost
       FROM tasks WHERE updated_at >= ? AND state IN ('ready_for_merge', 'completed', 'changes_requested', 'blocked', 'set_aside', 'failed')`,
    )
    .get(since) as { reviewed: number | null; settled: number; revised: number | null; reviewedCost: number | null };
  const reviewed = outcomes.reviewed ?? 0;

  return {
    summary: usageSummary(store, policy, now),
    performance: modelPerformance(store, since),
    buckets: buckets.map((b) => ({ ...b, costUsd: round(b.costUsd), estimatedCostUsd: round(b.estimatedCostUsd), elapsedMs: Math.round(b.elapsedMs) })),
    // cost of getting one change to a human's merge review
    costPerReviewedPrUsd: reviewed ? round((outcomes.reviewedCost ?? 0) / reviewed) : null,
    // share of settled tasks that got there / that needed at least one revision
    successRate: outcomes.settled ? reviewed / outcomes.settled : null,
    revisionRate: outcomes.settled ? (outcomes.revised ?? 0) / outcomes.settled : null,
  };
}
