// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createHarness, makeDetail, makeRepo, makeRun, makeSnapshot, makeTask, type Harness } from '../test/harness';
import { Shell } from './Shell';

let h: Harness;
afterEach(() => {
  h.dispose();
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

const tree = () => screen.getByRole('tree', { name: 'Workflow tree' });
const row = (name: RegExp) => within(tree()).getByRole('treeitem', { name });

it('returns from the full task to the selected PR, preserving its queue and search', async () => {
  h = createHarness();
  await h.connect();
  const original = '#/pull-requests?segment=ready&q=%23104&repo=r1&inspect=t4';
  h.render(<Shell />, original);
  fireEvent.click(await screen.findByRole('button', { name: 'Open task' }));
  fireEvent.click(await screen.findByRole('link', { name: 'Back to pull requests' }));
  expect(location.hash).toBe(original);
  expect(await screen.findByRole('complementary', { name: 'Pull request inspector' })).toBeTruthy();
});

it('follows a blocker outside the current filter, then restores the selected branch and scroll position', async () => {
  const waiting = makeTask({ state: 'waiting_dependency', dependsOn: ['t2'] });
  const blocker = makeTask({ id: 't2', repoId: 'r2', number: 102, title: 'Enable SVG export', state: 'implementing' });
  const run = makeRun({ repoId: 'r2' });
  const others = Array.from({ length: 24 }, (_, i) => makeTask({ id: `w${i}`, number: i + 200, title: `Zoom preset ${i}`, state: 'waiting_scope_lock' }));
  h = createHarness(makeSnapshot({ repos: [makeRepo(), makeRepo({ id: 'r2', name: 'export' })], tasks: [waiting, blocker, ...others], runs: [run] }));
  h.routes.set('GET /tasks/t1', () => ({ ...makeDetail(waiting), blockedByTaskIds: ['t2'] }));
  h.routes.set('GET /tasks/t2', () => ({ ...makeDetail(blocker), runs: [run] }));
  await h.connect();
  const original = '#/tasks/t1?view=tree&q=zoom&repo=r1&status=g%3Awaiting';
  h.render(<Shell />, original);
  const show = await screen.findByRole('link', { name: /Show blocker.*#102/ });
  expect(row(/Blocked by.*#102/)).toBeTruthy();
  fireEvent.scroll(tree(), { target: { scrollTop: 42 } });
  fireEvent.click(show);
  expect(row(/Enable SVG export/).getAttribute('aria-expanded')).toBe('true');
  expect(row(/Implement .*Running/).getAttribute('aria-level')).toBe('3');
  const scroll = vi.spyOn(Element.prototype, 'scrollTo');
  fireEvent.click(await screen.findByRole('link', { name: /Back to.*#101/ }));
  expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ top: 42 }));
  expect(location.hash).toBe(original);
  expect(row(/Fix canvas zoom/).getAttribute('aria-selected')).toBe('true');
  expect(screen.getByRole('button', { name: 'Waiting' }).getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(await screen.findByRole('link', { name: /Show blocker/ }));
  fireEvent.keyDown(document.body, { key: 'Escape' });
  expect(location.hash).toBe(original);
});

it('traverses repositories and tasks with arrow keys and keeps routine waits out of Needs me', async () => {
  const waiting = makeTask({ state: 'waiting_scope_lock' });
  const failed = makeTask({ id: 't3', number: 103, title: 'Fix upload', state: 'failed' });
  h = createHarness(makeSnapshot({ tasks: [waiting, failed], runs: [] }));
  await h.connect();
  h.render(<Shell />, '#/tasks?view=tree');
  const key = (key: string) => fireEvent.keyDown(tree(), { key });
  act(() => tree().focus());
  key('ArrowLeft');
  expect(row(/acme\/app/).getAttribute('aria-expanded')).toBe('false');
  key('ArrowRight');
  key('ArrowRight');
  const task = tree().getAttribute('data-active-key');
  key('ArrowRight');
  expect(location.hash).toBe(`#/tasks/${task}?view=tree`);
  key('ArrowRight');
  expect(tree().getAttribute('data-active-key')).toBe(`info:${task}`);
  key('ArrowLeft');
  expect(tree().getAttribute('data-active-key')).toBe(task);
  key('ArrowLeft');
  expect(location.hash).toBe('#/tasks?view=tree');
  fireEvent.click(screen.getByRole('button', { name: 'Needs me' }));
  expect(row(/Fix upload/)).toBeTruthy();
  expect(within(tree()).queryByRole('treeitem', { name: /Fix canvas zoom/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Waiting' }));
  expect(row(/Fix canvas zoom/)).toBeTruthy();
});
