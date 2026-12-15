// @vitest-environment jsdom
import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Route } from 'wouter';
import { createHarness, makeDetail, makeSnapshot, makeTask, NOW, type Harness } from '../test/harness';
import { PullRequestInspector } from './PullRequestInspector';
import { Tasks } from './Tasks';

let h: Harness;
afterEach(() => {
  h.dispose();
  cleanup();
});

it('opens an early merge outside the snapshot, keeps the original task state and returns to the filtered history', async () => {
  const task = makeTask({
    id: 'early', kind: 'pr_review', url: 'https://github.com/acme/app/pull/101', state: 'closed', finishedAt: NOW,
    stateReason: 'Pull request #101 was merged before CraftOps had marked it ready',
  });
  h = createHarness(makeSnapshot({ tasks: [], runs: [] }));
  h.routes.set('GET /tasks/early', () => makeDetail(task));
  await h.connect();
  const history = '#/pull-requests?segment=merged&repo=r1&inspect=early';
  h.render(
    <>
      <Route path="/pull-requests"><PullRequestInspector rows={[task]} index={0} onClose={vi.fn()} onMove={vi.fn()} /></Route>
      <Route path="/tasks/:id">{({ id }) => <Tasks taskId={id} />}</Route>
    </>,
    history,
  );
  const inspector = within(screen.getByRole('complementary', { name: 'Pull request inspector' }));
  expect(await inspector.findByText('No diff was saved for this task.')).toBeTruthy();
  expect(inspector.getByText('Merged')).toBeTruthy();
  expect(inspector.getByText(task.stateReason!)).toBeTruthy();
  expect(inspector.queryByText(/Verify this pull request/)).toBeNull();
  fireEvent.click(inspector.getByRole('tab', { name: /Checks/ }));
  expect(inspector.getByText('No checks were recorded for this task.')).toBeTruthy();
  fireEvent.click(inspector.getByRole('tab', { name: /Review/ }));
  expect(inspector.getByText('No review was recorded for this task.')).toBeTruthy();
  fireEvent.click(inspector.getByRole('button', { name: 'Open task' }));
  const detail = within(screen.getByRole('complementary', { name: 'Task detail' }));
  expect(await detail.findByRole('heading', { name: /Fix canvas zoom/ })).toBeTruthy();
  expect(detail.getByText('Closed')).toBeTruthy();
  expect(detail.queryByRole('button', { name: /to merge|Follow up/ })).toBeNull();
  fireEvent.click(detail.getByRole('link', { name: 'Back to pull requests' }));
  expect(location.hash).toBe(history);
});
