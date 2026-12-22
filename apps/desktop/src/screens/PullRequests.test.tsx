// @vitest-environment jsdom
import { mergedEarlyReason, type Check, type Task } from '@craftops/contracts';
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { navigate, PR_REVIEW_PATH } from '../app/router';
import { platform } from '../platform';
import { createHarness, makeDetail, makeRepo, makeSnapshot, makeTask, type Harness } from '../test/harness';
import { PullRequests } from './PullRequests';

let h: Harness;
afterEach(() => {
  h.dispose();
  cleanup();
  vi.restoreAllMocks();
});

const head = 'abc1234aaaa';
const reviewed = { state: 'ready_for_merge', headSha: head, validatedSha: head, reviewedSha: head, reviewVerdict: 'approve' } as const;
const community = makeTask({ ...reviewed, kind: 'pr_review', contributorOwned: true, title: 'Fix canvas zoom', author: 'rowan', url: 'https://github.com/acme/app/pull/101' });
const feature = makeTask({ ...reviewed, id: 't2', kind: 'feature', repoId: 'r2', title: 'Add export dialog', number: 3, prNumber: 205 });
const check: Check = { id: 'check', taskId: community.id, name: 'Unit tests', sha: head, source: 'ci', required: true, status: 'passed', durationMs: null, command: null, url: null, outputTail: null, finishedAt: null };
const inspector = () => screen.getByRole('complementary', { name: 'Pull request inspector' });
const queue = () => within(screen.getByRole('grid'));

async function open(tasks: Task[], path = PR_REVIEW_PATH, history: () => Task[] = () => []) {
  h = createHarness(makeSnapshot({ tasks, runs: [], repos: [makeRepo(), makeRepo({ id: 'r2', name: 'export' })] }));
  h.routes.set('GET /merged-pull-requests', history);
  await h.connect();
  h.render(<PullRequests />, `#${path}`);
}

it('counts full history, filters by repository and finds PRs merged before ready outside the snapshot', async () => {
  const recent = { ...feature, state: 'completed', finishedAt: new Date().toISOString() } as const;
  const old = { ...community, state: 'closed', stateReason: mergedEarlyReason(101), finishedAt: '2024-10-08T11:05:00Z' } as const;
  const read = vi.fn(() => [recent, old]);
  await open([recent, makeTask({ id: 'other', kind: 'pr_review', state: 'closed' })], '/pull-requests?segment=merged', read);
  expect(await screen.findByRole('tab', { name: /Merged\s*2/, selected: true })).toBeTruthy();
  expect(queue().getByText('Before ready')).toBeTruthy();
  expect(queue().getByText(old.title)).toBeTruthy();
  expect(screen.getByText('2 merged')).toBeTruthy();
  const goal = () => screen.getByRole('meter', { name: 'Merge goal · All repositories · Last 24 hours' });
  expect(goal().getAttribute('aria-valuenow')).toBe('1');
  expect(screen.getByText('99 to goal')).toBeTruthy();
  const ranges = within(screen.getByRole('group', { name: 'Merge history range' }));
  expect(ranges.getByRole('button', { name: '7 days', pressed: true })).toBeTruthy();
  expect(screen.getByText('1 total · 0.1 per day')).toBeTruthy();
  fireEvent.click(ranges.getByRole('button', { name: '1 month' }));
  expect(screen.getByText('1 total · 0.03 per day')).toBeTruthy();
  const repos = within(screen.getByRole('group', { name: 'Merges by repository' }));
  expect(repos.getByRole('button', { name: 'acme/export 1' })).toBeTruthy();
  fireEvent.click(repos.getByRole('button', { name: 'acme/app 1' }));
  expect(screen.getByText('0 total · 0.0 per day')).toBeTruthy();
  expect(queue().queryByText(recent.title)).toBeNull();
  expect(location.hash).toContain('repo=r1');
  expect(goal().getAttribute('aria-valuenow')).toBe('1');
  fireEvent.click(repos.getByRole('button', { name: 'All repositories 2' }));
  fireEvent.click(screen.getByRole('button', { name: '1 before ready' }));
  expect(screen.getByText('0 total · 0.0 per day')).toBeTruthy();
  expect(queue().queryByText(recent.title)).toBeNull();
  expect(queue().getByText(old.title)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '@rowan #101' } });
  expect(repos.getByRole('button', { name: 'All repositories 1' })).toBeTruthy();
  expect(queue().getByText(old.title)).toBeTruthy();
  expect(screen.getByText('1 / 100 merged')).toBeTruthy();
  expect(read).toHaveBeenCalledTimes(1);
});

it('refreshes merge history for merges and full resyncs without counting closed tasks or reloading on unrelated changes', async () => {
  const history: Task[] = [{ ...feature, state: 'completed' }];
  const read = vi.fn(() => history);
  await open([community], '/pull-requests?segment=ready', read);
  await screen.findByRole('tab', { name: /Merged\s*1/ });
  act(() => h.push([{ entity: 'task', data: { ...community, version: 2 } }]));
  expect(read).toHaveBeenCalledOnce();
  const early = { ...community, state: 'closed', version: 3, stateReason: mergedEarlyReason(101) } as const;
  history.unshift(early);
  act(() => h.push([{ entity: 'task', data: early }]));
  fireEvent.click(await screen.findByRole('tab', { name: /Merged\s*2/ }));
  await act(() => h.client.realtime.refresh());
  expect(await queue().findByText(feature.title)).toBeTruthy();
  expect(screen.queryByRole('meter')).toBeNull();
  expect(read).toHaveBeenCalledTimes(3);
  expect(screen.getByRole('tab', { name: /Merged\s*2/ })).toBeTruthy();
});

it('offers a retry rather than displaying incomplete counts if the history request fails', async () => {
  const read = vi.fn().mockImplementationOnce(() => { throw new Error('History unavailable'); }).mockReturnValue([feature]);
  await open([{ ...community, state: 'completed' }], '/pull-requests?segment=merged', read);
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.queryByRole('grid')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByRole('grid')).toBeTruthy();
  expect(queue().getByText(feature.title)).toBeTruthy();
});

it('combines actionable PRs across sources and keeps filters and counts in sync with repository links', async () => {
  const own = makeTask({ id: 'own', kind: 'pr_review', state: 'blocked', title: 'Update picker' });
  const failed = makeTask({ id: 'failed', state: 'failed', prNumber: 77, title: 'Package upgrade' });
  const waiting = makeTask({ id: 'waiting', state: 'waiting_ci', prNumber: 102, title: 'Routine wait' });
  await open([own, failed, waiting, feature, community, makeTask({ id: 'issue', state: 'blocked' })]);
  expect(screen.getByRole('tab', { name: /Needs me\s*4/, selected: true })).toBeTruthy();
  expect(queue().getAllByRole('row').slice(1, 3).map((r) => r.textContent)).toEqual([expect.stringContaining(community.title), expect.stringContaining(feature.title)]);
  expect(queue().queryByText(waiting.title)).toBeNull();
  const input = screen.getByRole('searchbox', { name: 'Search pull requests' });
  fireEvent.change(input, { target: { value: '@ROWAN #101 zoom' } });
  expect(queue().getByText(community.title)).toBeTruthy();
  expect(screen.getByRole('tab', { name: /Needs me\s*1/ })).toBeTruthy();
  fireEvent.change(input, { target: { value: 'no matches' } });
  expect(screen.queryByRole('grid')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
  fireEvent.click(screen.getByRole('combobox', { name: 'Source' }));
  const yours = await screen.findByRole('option', { name: 'Yours' });
  fireEvent.pointerDown(yours);
  fireEvent.click(yours);
  expect(queue().getByText(own.title)).toBeTruthy();
  expect(queue().queryByText(feature.title)).toBeNull();
  act(() => navigate('/pull-requests?segment=ready&repo=r2'));
  expect(screen.getByRole('tab', { name: /Ready for merge\s*1/, selected: true })).toBeTruthy();
  expect(queue().getByText(feature.title)).toBeTruthy();
  expect(queue().queryByText(community.title)).toBeNull();
  expect(screen.getByRole('combobox', { name: 'Repo' }).textContent).toContain('acme/export');
});

it('walks the visible queue in place and never carries a previous PR’s details into a pending inspection', async () => {
  await open([feature, community], '/pull-requests');
  expect(screen.getByRole('tab', { name: /Ready for merge\s*2/, selected: true })).toBeTruthy();
  const link = vi.spyOn(platform, 'openExternal').mockResolvedValue();
  const read = vi.spyOn(h.client.api, 'task');
  h.routes.set('GET /tasks/t1', () => ({ ...makeDetail(community), checks: [check] }));
  let resolve!: () => void;
  const pending = new Promise<void>((done) => { resolve = done; });
  h.routes.set('GET /tasks/t2', async () => {
    await pending;
    return { ...makeDetail(feature), changedFiles: [{ path: 'export.ts', status: 'added', additions: 5, deletions: 0 }] };
  });
  fireEvent.click(queue().getByText(community.title));
  expect(await within(inspector()).findByText('1/1 checks passed')).toBeTruthy();
  fireEvent.click(within(inspector()).getByRole('button', { name: 'Next pull request' }));
  expect(within(inspector()).queryByText('1/1 checks passed')).toBeNull();
  expect(within(inspector()).getByLabelText('Loading')).toBeTruthy();
  resolve();
  expect(await within(inspector()).findByText('export.ts')).toBeTruthy();
  fireEvent.click(within(inspector()).getByRole('button', { name: 'Open on GitHub' }));
  expect(link).toHaveBeenCalledWith('https://github.com/acme/export/pull/205');
  fireEvent.keyDown(inspector(), { key: 'k' });
  expect(await within(inspector()).findByText('1/1 checks passed')).toBeTruthy();
  fireEvent.keyDown(inspector(), { key: 'Escape' });
  expect(screen.queryByRole('complementary')).toBeNull();
  expect(read.mock.calls).toEqual([['t1'], ['t2'], ['t1']]);
});

it('immediately hides old head data and distinguishes stale checks, failed required checks and open blockers', async () => {
  await open([community]);
  h.routes.set('GET /tasks/t1', () => ({ ...makeDetail(community), checks: [check] }));
  fireEvent.click(queue().getByText(community.title));
  await within(inspector()).findByText('1/1 checks passed');
  // Identical abbreviated SHAs still identify distinct commits.
  const next = { ...community, version: 2, headSha: 'abc1234bbbb' };
  h.routes.set('GET /tasks/t1', () => ({
    ...makeDetail(next),
    reviewStale: true,
    checks: [check, { ...check, id: 'new', name: 'Build', sha: next.headSha, status: 'failed' }],
    findings: [{ id: 'f1', taskId: next.id, runId: 'run', sha: next.headSha, severity: 'blocking', status: 'open', title: 'Lost changes', file: null, line: null, rationale: 'Autosave skipped', suggestion: null }],
  }));
  act(() => h.push([{ entity: 'task', data: next }]));
  expect(within(inspector()).queryByText('1/1 checks passed')).toBeNull();
  expect(queue().getByText('Stale review')).toBeTruthy();
  await within(inspector()).findByText('0/1 checks passed');
  const warnings = within(inspector()).getByRole('status').textContent;
  expect(warnings).toContain('Stale validation');
  expect(warnings).toContain('Stale review');
  expect(warnings).toContain('Build');
  expect(warnings).toContain('1 open blocking finding');
  expect(within(inspector()).getByRole('tab', { name: /Checks\s*1/, selected: true })).toBeTruthy();
  fireEvent.click(within(inspector()).getByRole('tab', { name: /Review\s*1/ }));
  expect(within(inspector()).getByText('Lost changes')).toBeTruthy();
  act(() => h.push([{ entity: 'task', data: { ...next, version: 3, state: 'completed' } }]));
  expect(screen.queryByRole('complementary')).toBeNull();
});
