// @vitest-environment jsdom
import type { ModelPerformance } from '@craftops/contracts';
import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { createHarness, makeRepo, makeSnapshot, type Harness } from '../test/harness';
import { Usage } from './Usage';

let h: Harness;
afterEach(() => {
  cleanup();
  h.dispose();
});

it('shows model outcomes per repository and switches locally without refetching', async () => {
  const snapshot = makeSnapshot({ repos: [makeRepo(), makeRepo({ id: 'r2', name: 'docs' })] });
  const build: ModelPerformance = {
    repoId: 'r1', role: 'implement', model: 'opus', provider: 'claude',
    runs: 10, succeeded: 8, reviewed: 5, approved: 2, medianMs: 105000,
    inputTokens: 500, outputTokens: 230, cacheReadTokens: 40000, cacheWriteTokens: 0,
  };
  h = createHarness(snapshot);
  let calls = 0;
  h.routes.set('GET /usage', () => {
    calls++;
    return {
      summary: snapshot.usage, buckets: [], costPerReviewedPrUsd: null, successRate: null, revisionRate: null,
      performance: [build, { ...build, repoId: 'r2', role: 'revise', model: 'astra', medianMs: null, reviewed: 0, approved: 0 }],
    };
  });
  await h.connect();
  h.render(<Usage />);
  const grid = within(await screen.findByRole('grid', { name: 'Model performance by role' }));
  for (const value of ['Build', 'opus', '8/10', '2/5', '40%', '1m 45s', '50', '23', '4K']) expect(grid.getByText(value)).toBeTruthy();
  expect(grid.queryByText('astra')).toBeNull();
  fireEvent.click(screen.getByRole('combobox', { name: 'Repository' }));
  const second = await screen.findByRole('option', { name: 'acme/docs' });
  fireEvent.pointerDown(second);
  fireEvent.click(second);
  expect(await screen.findByText('Revision')).toBeTruthy();
  expect(screen.getByText('No reviews')).toBeTruthy();
  expect(screen.queryByText('opus')).toBeNull();
  expect(calls).toBe(1);
});

it('continues to show outcomes when the server predates performance metrics', async () => {
  h = createHarness();
  await h.connect();
  h.render(<Usage />);
  expect(await screen.findByRole('heading', { name: 'Outcomes' })).toBeTruthy();
  expect(screen.queryByText('Model performance')).toBeNull();
});
