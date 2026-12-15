// @vitest-environment jsdom
import { ApiRequestError } from '@craftops/api-client';
import type { Task } from '@craftops/contracts';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement as h } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import { task } from '../lib/test-data';
import { SendFixes } from './SendFixes';

const source = task({ id: 'issue', number: 87, state: 'blocked', branch: 'agent/87', baseSha: 'base', headSha: 'source' });
const pr = task({ kind: 'pr_review', number: 90, id: 'pr', title: 'Channel rack', branch: 'rack', headSha: 'head', validatedSha: 'head', reviewedSha: 'head', reviewVerdict: 'request_changes', state: 'changes_requested' });
const other = { ...pr, id: 'other', number: 99, title: 'Another PR' };
let tasks: Task[];
const sendFixes = vi.fn();
const push = vi.fn();
vi.mock('expo-router', () => ({ router: { push: (...args: unknown[]) => push(...args) }, useNavigation: () => ({ isFocused: () => true }) }));
vi.mock('react-native', () => ({ StyleSheet: { create: (styles: unknown) => styles }, View: 'div' }));
vi.mock('../lib/selectors', () => ({ selectTasks: () => tasks }));
vi.mock('../lib/session', () => ({ getActive: () => ({ client: { api: { sendFixes } } }), useRealtime: (select: () => Task[]) => select() }));
vi.mock('../lib/perform', () => ({ confirmed: (call: () => Promise<unknown>) => call().then(() => null, (error: Error) => error.message) }));
vi.mock('./ui', () => ({
  T: 'span',
  Note: 'p',
  Button: ({ label, onPress, disabled, pending }: { label: string; onPress: () => void; disabled?: boolean; pending?: boolean }) =>
    h('button', { onClick: onPress, disabled: disabled || pending }, label),
  PickerSheet: ({ options, onChange, onClose }: { options: { id: string; label: string }[]; onChange: (id: string) => void; onClose: () => void }) =>
    options.map(({ id, label }) => h('button', { key: id, onClick: () => { onChange(id); onClose(); } }, label)),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const panel = (disabled = false) => h(SendFixes, { source, messages: [{ text: 'Bring the fixes into #90' }], disabled });
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

it('offers the mentioned PR, allows changing it and sends only the confirmed selection', async () => {
  tasks = [source, other, pr];
  sendFixes.mockResolvedValueOnce({ ok: true, taskId: other.id, error: null });
  render(panel());
  click('Send fixes to PR #90');
  expect(screen.getByText(pr.title)).toBeTruthy();
  click('Change PR');
  click('#99 · Another PR');
  expect(sendFixes).not.toHaveBeenCalled();
  click('Send to PR #99');
  expect(sendFixes).toHaveBeenCalledExactlyOnceWith(source.id, { targetTaskId: other.id, sourceHeadSha: 'source', targetHeadSha: 'head' });
  await waitFor(() => expect(push).toHaveBeenCalledWith({ pathname: '/tasks/[id]', params: { id: other.id } }));
});

it('blocks a stale target and respects a lost connection or read-only access', () => {
  tasks = [pr];
  const { rerender } = render(panel(true));
  click('Send fixes to PR #90');
  expect(screen.queryByText(pr.title)).toBeNull();
  rerender(panel());
  click('Send fixes to PR #90');
  tasks = [{ ...pr, headSha: 'changed', validatedSha: 'changed', reviewedSha: 'changed' }];
  rerender(panel());
  click('Send to PR #90');
  expect(screen.getByText(/pull request changed/)).toBeTruthy();
  expect(sendFixes).not.toHaveBeenCalled();
});

it.each([
  ['refusal', 'Branch is read-only.'],
  ['old server', 'Update the CraftOps server to send fixes to a PR.'],
])('shows guidance for a %s and leaves the source open', async (reason, expected) => {
  tasks = [pr];
  if (reason === 'old server') sendFixes.mockRejectedValueOnce(new ApiRequestError(404, 'not_found', 'Unknown route'));
  else sendFixes.mockResolvedValueOnce({ ok: false, taskId: source.id, error: expected });
  render(panel());
  click('Send fixes to PR #90');
  click('Send to PR #90');
  expect(await screen.findByText(expected)).toBeTruthy();
  expect(push).not.toHaveBeenCalled();
});
