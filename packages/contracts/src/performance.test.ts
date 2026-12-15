import { expect, it } from 'vitest';
import type { ModelPerformance } from './api';
import { modelComparison } from './performance';

const build: ModelPerformance = {
  repoId: 'r1', model: 'model', provider: 'claude', role: 'implement',
  runs: 4, succeeded: 3, medianMs: 3000, reviewed: 3, approved: 1,
  inputTokens: 64, outputTokens: 20, cacheReadTokens: 80, cacheWriteTokens: 12,
};
const names = new Map([['r2', 'acme/ui'], ['r1', 'acme/app']]);

it('compares only matching repository runs and keeps separate roles, medians and cache counts', () => {
  const data: ModelPerformance[] = [
    { ...build, role: 'revise', approved: 0, medianMs: 9000 },
    { ...build, repoId: 'r2', approved: 3, medianMs: 5000 },
    build,
  ];
  const { repositories, rows, repoId } = modelComparison(data, names, 'missing');
  expect(repositories.map((repo) => repo.label)).toEqual(['acme/app', 'acme/ui']);
  expect(repoId).toBe('r1');
  expect(rows).toMatchObject([
    { role: 'Build', approval: '33.3%', input: 16, output: 5, read: 20, write: 3, item: { medianMs: 3000 } },
    { role: 'Revision', approval: '0%', item: { medianMs: 9000 } },
  ]);
  expect(modelComparison(data, names, 'r2').rows).toMatchObject([{ approval: '100%', item: { medianMs: 5000 } }]);
});

it('keeps archived repositories, unknown model defaults and missing verdicts distinct from zero approvals', () => {
  const { repositories, rows } = modelComparison([
    { ...build, model: 'default', reviewed: 0, approved: 0, repoId: 'retired' },
    { ...build, role: 'review', repoId: 'retired' },
  ], names, '');
  expect(repositories).toEqual([{ id: 'retired', label: 'retired' }]);
  expect(rows).toMatchObject([{ label: 'claude default', writesCode: true, approval: null }, { writesCode: false, approval: null }]);
  expect(modelComparison([], names, 'r1')).toEqual({ repositories: [], repoId: '', rows: [] });
});
