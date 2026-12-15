// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { createHarness, makeSnapshot, makeTask, type Harness } from '../test/harness';
import { Inbox } from './Inbox';

let h: Harness;
afterEach(() => {
  h.dispose();
  cleanup();
  localStorage.clear();
});

it('collapses repeated decisions and removes a resolved failure without discarding its history', async () => {
  const snapshot = makeSnapshot();
  const event = snapshot.recentEvents[0]!;
  snapshot.recentEvents = ['t3', 't3', 't1'].map((taskId, index) => ({
    ...event, id: 'n' + index, seq: 8 - index, taskId, data: { to: 'failed', reason: 'Test ' + index },
  }));
  h = createHarness(snapshot);
  await h.connect();
  h.render(<Inbox />);
  await screen.findByRole('grid', { name: 'Inbox' });
  fireEvent.click(screen.getByRole('button', { name: 'Still needs me' }));
  const inbox = () => within(screen.getByRole('grid', { name: 'Inbox' }));
  expect(inbox().getAllByRole('row')).toHaveLength(2);
  expect(inbox().getByText('Flaky upload test: Test 0')).toBeTruthy();
  act(() => h.push([{ entity: 'task', data: makeTask({ id: 't3', number: 103, version: 2, state: 'queued' }) }]));
  expect(screen.getByText('These notifications no longer need a decision.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Show all notifications' }));
  expect(inbox().getAllByRole('row')).toHaveLength(4);
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search inbox' }), { target: { value: 'acme #101' } });
  expect(inbox().getAllByRole('row')).toHaveLength(2);
});
