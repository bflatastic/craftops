import type { ModelPerformance } from './api';

const ROLE = { implement: 'Build', revise: 'Revision', review: 'Review', triage: 'Triage', plan: 'Roadmap' } satisfies Record<ModelPerformance['role'], string>;
const ORDER = Object.keys(ROLE);

export const USAGE_DAYS = [7, 14, 30, 90] as const;
export const PERFORMANCE_GUIDE = 'Approval uses the first review of each commit. Median time covers successful runs. Tokens are averages per run.';

/** Keep per-repository medians separate. Changing range may remove the selected repository. */
export function modelComparison(data: readonly ModelPerformance[], names: ReadonlyMap<string, string>, selected: string) {
  const ids = new Set(data.map((item) => item.repoId));
  const repositories = Array.from(ids, (id) => ({ id, label: names.get(id) ?? id }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const repoId = ids.has(selected) ? selected : repositories[0]?.id ?? '';
  const rows = data
    .filter((item) => item.repoId === repoId)
    .sort((a, b) => ORDER.indexOf(a.role) - ORDER.indexOf(b.role) || b.runs - a.runs || a.model.localeCompare(b.model))
    .map((item) => {
      const mean = (tokens: number) => item.runs ? Math.round(tokens / item.runs) : 0;
      const writesCode = item.role === 'implement' || item.role === 'revise';
      return {
        key: [repoId, item.provider, item.role, item.model].join(':'),
        label: item.model && item.model !== 'default' ? item.model : `${item.provider} default`,
        role: ROLE[item.role],
        approval: writesCode && item.reviewed ? `${Math.round(1000 * item.approved / item.reviewed) / 10}%` : null,
        writesCode,
        input: mean(item.inputTokens), output: mean(item.outputTokens),
        read: mean(item.cacheReadTokens), write: mean(item.cacheWriteTokens),
        item,
      };
    });
  return { repositories, repoId, rows };
}

export type ModelComparisonRow = ReturnType<typeof modelComparison>['rows'][number];
