import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resolveDataDir } from './config';

const db = new DatabaseSync(join(resolveDataDir(process.env, 'live'), 'craftops.db'), { readOnly: true });
try {
  db.exec('BEGIN');
  const since = new Date(Date.now() - 86_400_000).toISOString();
  const { merges, conflicts, buildWaitHours } = db.prepare(`
    SELECT COUNT(DISTINCT CASE WHEN type='publication.merged' THEN task_id END) AS merges,
      COUNT(*) FILTER (WHERE type='git.conflict') AS conflicts,
      ROUND(COALESCE(SUM(json_extract(data,'$.buildWaitMs')),0)/3600000.0,1) AS buildWaitHours
    FROM events WHERE ts >= ? AND type IN ('publication.merged','git.conflict','run.finished','run.failed')
  `).get(since)!;
  const stages = db.prepare(`
    SELECT stage, COUNT(*) AS runs, SUM(status='timeout') AS timeouts,
      ROUND(AVG((julianday(ended_at)-julianday(started_at))*1440),1) AS avgRunMinutes,
      SUM(usage->>'inputTokens') AS input, SUM(usage->>'outputTokens') AS output,
      SUM(usage->>'cacheReadTokens') AS cacheRead, SUM(usage->>'cacheWriteTokens') AS cacheWrite
    FROM runs WHERE ended_at >= ? GROUP BY stage ORDER BY stage
  `).all(since);
  const perMerge = (keys: string[]) => merges
    ? Math.round(stages.reduce((total, row) => total + keys.reduce((n,k) => n + Number(row[k]), 0), 0) / Number(merges))
    : null;
  console.log('Rolling 24 hours since', since, {
    merges, goal: 100, conflicts, buildWaitHours,
    freshTokensPerMerge: perMerge(['input', 'output', 'cacheWrite']),
    cacheReadsPerMerge: perMerge(['cacheRead']),
  });
  console.table(stages);
  // Count a queue interval only up to its first dispatch or state change.
  // Include unfinished waits and clip intervals crossing the reporting boundary.
  const waits = db.prepare(`
    WITH intervals AS (
      SELECT data->>'to' AS stage, ts,
        LEAD(ts) OVER (PARTITION BY task_id ORDER BY seq) AS until
      FROM events WHERE type IN ('task.transition','run.started')
    )
    SELECT stage, COUNT(*) AS intervals, SUM(until IS NULL) AS pending,
      ROUND(SUM(julianday(COALESCE(until,'now')) - julianday(MAX(ts,$since))) * 24, 1) AS taskHours
    FROM intervals WHERE stage IN ('queued','revising','reviewing','validating','waiting_scope_lock','waiting_ci','rate_limited')
      AND (until IS NULL OR until >= $since)
    GROUP BY stage ORDER BY taskHours DESC
  `).all({ since });
  console.log('Time waiting by stage, including pauses');
  console.table(waits);
} finally {
  db.close();
}
