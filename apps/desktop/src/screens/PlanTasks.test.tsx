// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { Shell } from '../app/Shell';
import { createHarness, makeDetail, makeSnapshot, makeTask, type Harness } from '../test/harness';

let h: Harness;
afterEach(() => {
  h.dispose();
  cleanup();
  localStorage.clear();
});

it('submits just the chosen repository and goal, then starts only selected proposals', async () => {
  const text = 'Bulk export and retry support';
  const report = makeTask({ id: 'report', title: 'Plan export', kind: 'roadmap', planRequest: text, state: 'closed', plan: 'Independent changes.' });
  const tasks = ['Bulk export', 'Retry failed exports'].map((title, i) => makeTask({ id: 'feature-' + i, title, number: i + 1, kind: 'feature', state: 'discovered', brief: 'Acceptance criteria for ' + title }));
  const snapshot = makeSnapshot({ tasks: [report, ...tasks], runs: [] });
  h = createHarness(snapshot);
  const sent: unknown[] = [];
  h.routes.set('POST /tasks', body => (sent.push(body), { taskId: report.id, ok: true, error: null }));
  h.routes.set('GET /tasks/report', () => ({ ...makeDetail(report), timeline: [{ ...snapshot.recentEvents[0]!, taskId: report.id, type: 'roadmap.planned', data: { featureIds: tasks.map(t => t.id) } }] }));
  h.routes.set('POST /tasks/feature-1/actions', body => (sent.push(body), { taskId: 'feature-1', ok: true, error: null }));
  await h.connect();
  h.render(<Shell />, '#/tasks/new?type=plan&repo=r1');
  fireEvent.change(await screen.findByRole('textbox', { name: 'What do you want to work on?' }), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: 'Generate tasks' }));
  expect(await screen.findByText('Proposed tasks · 2')).toBeTruthy();
  expect(sent).toEqual([{ repoId: 'r1', type: 'plan', text }]);
  expect(screen.getByText('Acceptance criteria for Bulk export')).toBeTruthy();
  fireEvent.click(screen.getByRole('checkbox', { name: 'Select Retry failed exports' }));
  fireEvent.click(screen.getByRole('button', { name: 'Start selected (1)' }));
  await waitFor(() => expect(sent).toEqual([{ repoId: 'r1', type: 'plan', text }, { action: 'start' }]));
});
