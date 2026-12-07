import type { Policy, UsageBucket, UsageReport, UsageSummary } from '@craftops/contracts';
import type { Store } from './store';

const DAY_MS = 86_400_000;
/** Budgets reset at midnight UTC, the same everywhere the service runs. */
const dayStart = (now: number) => new Date(Math.floor(now / DAY_MS) * DAY_MS).toISOString();
const monthStart = (now: number) => new Date(Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1)).toISOString();
const round = (usd: number) => Math.round(usd * 1e6) / 1e6;

const COST = "json_extract(usage, '$.costUsd')";
const ESTIMATED = "json_extract(usage, '$.estimated')";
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

export function usageReport(store: Store, policy: Policy, now: number, days: number): UsageReport {
  const since = new Date(Date.parse(dayStart(now)) - (Math.max(1, Math.floor(days)) - 1) * DAY_MS).toISOString();
  // deterministic validation runs spend no tokens, so they are not usage
  const buckets = store
    .sql(
      `SELECT substr(${SPENT_AT}, 1, 10) AS day, provider, COALESCE(model, '') AS model, role, repo_id AS repoId,
         COUNT(*) AS runs, SUM(status IN ('failed', 'timeout')) AS failedRuns,
         SUM(json_extract(usage, '$.inputTokens')) AS inputTokens, SUM(json_extract(usage, '$.outputTokens')) AS outputTokens,
         SUM(json_extract(usage, '$.cacheReadTokens')) AS cacheReadTokens, SUM(json_extract(usage, '$.cacheWriteTokens')) AS cacheWriteTokens,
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
    buckets: buckets.map((b) => ({ ...b, costUsd: round(b.costUsd), estimatedCostUsd: round(b.estimatedCostUsd), elapsedMs: Math.round(b.elapsedMs) })),
    // cost of getting one change to a human's merge review
    costPerReviewedPrUsd: reviewed ? round((outcomes.reviewedCost ?? 0) / reviewed) : null,
    // share of settled tasks that got there / that needed at least one revision
    successRate: outcomes.settled ? reviewed / outcomes.settled : null,
    revisionRate: outcomes.settled ? (outcomes.revised ?? 0) / outcomes.settled : null,
  };
}
