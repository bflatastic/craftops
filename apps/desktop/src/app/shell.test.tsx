// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, makeSnapshot, type Harness } from '../test/harness';
import { NAV } from './router';
import { Shell } from './Shell';

let h: Harness;
beforeEach(() => {
  localStorage.clear();
  h = createHarness();
});
afterEach(() => {
  h.dispose();
  cleanup();
});

// the top bar is the header that holds the page title
const pauseButton = () => within(screen.getByRole('heading', { level: 1 }).closest('header')!).getByRole('button', { name: /^(Pause|Resume|Pausing…|Resuming…)/ });

describe('global pause control', () => {
  it('shows pending while the server is asked and only flips after it answers', async () => {
    let answer!: (status: unknown) => void;
    h.routes.set('POST /server/pause', () => new Promise((resolve) => (answer = resolve)));
    await h.connect();
    h.render(<Shell />);
    expect(pauseButton().textContent).toBe('Pause');

    fireEvent.click(pauseButton());
    await waitFor(() => expect(pauseButton().textContent).toBe('Pausing…'));
    expect(pauseButton().getAttribute('aria-busy')).toBe('true');
    // not optimistic: nothing says "paused" yet
    expect(screen.queryByText(/Automation is paused/)).toBeNull();

    await act(async () => answer({ ...makeSnapshot().server, paused: true, pausedReason: 'Paused from the desktop app' }));
    await waitFor(() => expect(pauseButton().textContent).toBe('Resume'));
    expect(screen.getByText(/Automation is paused/)).toBeTruthy();
  });

  it('keeps the confirmed state and shows the real error when the server refuses', async () => {
    h.routes.set('POST /server/pause', () => Promise.reject(new Error('boom')));
    await h.connect();
    h.render(<Shell />);
    fireEvent.click(pauseButton());
    // a strip under the top bar, not only a toast: it stays until the next attempt
    await waitFor(() => expect(screen.getByText(/Automation could not be paused: /)).toBeTruthy());
    expect(screen.getByText(/Automation could not be paused: /).closest('[role="status"]')).toBeTruthy();
    expect(pauseButton().textContent).toBe('Pause');
    expect(screen.queryByText(/Automation is paused/)).toBeNull();
  });

  it('follows a pause made elsewhere through the realtime store', async () => {
    await h.connect();
    h.render(<Shell />);
    act(() => h.push([{ entity: 'server', data: { ...makeSnapshot().server, paused: true, pausedReason: 'Budget reached' } }]));
    await waitFor(() => expect(pauseButton().textContent).toBe('Resume'));
    expect(screen.getAllByText(/Budget reached/).length).toBeGreaterThan(0);
  });
});

describe('offline', () => {
  it('says so with the last sync time and disables actions with an explanation', async () => {
    await h.connect();
    h.render(<Shell />, '#/tasks/t3');
    await waitFor(() => expect(screen.getByRole('button', { name: /^Retry/ })).toBeTruthy());
    expect(screen.getByRole('button', { name: /^Retry/ }).getAttribute('aria-disabled')).not.toBe('true');

    act(() => h.goOffline());
    await waitFor(() => expect(screen.getByText(/Offline — showing data from .*Actions are disabled/)).toBeTruthy());
    // stale data stays on screen
    expect(screen.getAllByText('Flaky upload test').length).toBeGreaterThan(0);
    const serverActions = [pauseButton(), ...within(screen.getByRole('group', { name: 'Task actions' })).getAllByRole('button')];
    expect(serverActions.length).toBeGreaterThanOrEqual(4);
    for (const button of serverActions) {
      expect(button.getAttribute('aria-disabled')).toBe('true');
      expect(button.textContent).toMatch(/Offline — actions are disabled/);
    }
  });
});

describe('navigation', () => {
  it.each(NAV)('renders $label at $path', async (item) => {
    await h.connect();
    h.render(<Shell />, `#${item.path}`);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(item.label);
    expect(screen.getByRole('link', { name: new RegExp(`^${item.label}`), current: 'page' })).toBeTruthy();
    expect(screen.getByText('Demo mode — simulated data, nothing is sent to GitHub')).toBeTruthy();
    // every screen settles without an error state or an unknown-route message
    await waitFor(() => expect(document.querySelector('main [aria-busy="true"]')).toBeNull());
    expect(within(screen.getByRole('main')).queryByRole('alert')).toBeNull();
    expect(screen.queryByText(/There is no page at/)).toBeNull();
    expect(screen.getByRole('main').textContent!.length).toBeGreaterThan(20);
  });

  it('opens a task deep link with its detail pane and closes it with Escape', async () => {
    await h.connect();
    h.render(<Shell />, '#/tasks/t3?status=g%3Aattention');
    await waitFor(() => expect(screen.getByRole('complementary', { name: 'Task detail' })).toBeTruthy());
    expect(within(screen.getByRole('complementary', { name: 'Task detail' })).getByText('Tests failed three times in a row')).toBeTruthy();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(location.hash).toBe('#/tasks?status=g%3Aattention'));
    expect(screen.queryByRole('complementary', { name: 'Task detail' })).toBeNull();
  });

  it('navigates with a g-chord and opens the palette with the platform modifier', async () => {
    await h.connect();
    h.render(<Shell />);
    fireEvent.keyDown(document.body, { key: 'g' });
    fireEvent.keyDown(document.body, { key: 'y' });
    await waitFor(() => expect(location.hash).toBe('#/activity'));
    fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true });
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Search commands and tasks' })).toBeTruthy());
  });

  it('shows the real connection error instead of a skeleton when there is no data', async () => {
    h.goOffline();
    h.client.realtime.connect();
    h.render(<Shell />);
    await waitFor(() => expect(within(screen.getByRole('main')).getByRole('alert').textContent).toMatch(/Connection lost/));
    expect(screen.getByText(/Offline — cannot reach/)).toBeTruthy();
  });
});
