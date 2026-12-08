// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, makeRepo, makeSnapshot, makeTask, type Harness } from '../test/harness';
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

describe('the first page', () => {
  const main = () => within(screen.getByRole('main'));

  it('asks for a repository, with the list right there, while none is enabled', async () => {
    h.dispose();
    h = createHarness(makeSnapshot({ repos: [makeRepo({ enabled: false })], tasks: [], runs: [] }));
    h.routes.set('GET /setup/health', () => ({ items: [{ id: 'claude', label: 'Claude', status: 'error', detail: 'Not signed in.', action: 'Sign in to Claude on the server, then check again.' }, { id: 'policy', label: 'Rules', status: 'warn', detail: 'No validation commands.', action: null }], liveReady: false }));
    await h.connect();
    h.render(<Shell />);
    expect(main().getByRole('heading', { name: 'Choose a repository' })).toBeTruthy();
    expect(main().getByRole('switch', { name: 'Enable acme/app' })).toBeTruthy();
    // only what stops work is said here; the whole checklist is in Settings
    await waitFor(() => expect(main().getByText(/Claude: Not signed in\. Sign in to Claude/)).toBeTruthy());
    expect(main().queryByText(/No validation commands/)).toBeNull();
    expect(main().queryByRole('heading', { name: 'Pick what to work on' })).toBeNull();
  });

  it('narrows the repository list to what is typed in its search', async () => {
    h.dispose();
    h = createHarness(makeSnapshot({ repos: [makeRepo({ enabled: false }), makeRepo({ id: 'r2', name: 'docs-site', enabled: false })], tasks: [], runs: [] }));
    await h.connect();
    h.render(<Shell />);
    expect(main().getAllByRole('switch')).toHaveLength(2);
    // every word has to occur, in any order and case
    fireEvent.change(main().getByRole('searchbox', { name: 'Search repositories' }), { target: { value: 'SITE acme' } });
    await waitFor(() => expect(main().getAllByRole('switch').map((s) => s.getAttribute('aria-label'))).toEqual(['Enable acme/docs-site']));
    fireEvent.change(main().getByRole('searchbox', { name: 'Search repositories' }), { target: { value: 'nothing-like-it' } });
    await waitFor(() => expect(main().getByText('No repository matches.')).toBeTruthy());
  });

  it('lists what was found where the user picks the work, and starts only what is asked for', async () => {
    h.dispose();
    const found = [makeTask({ id: 'p1', number: 201, title: 'Crash on paste', state: 'discovered', priority: 2 }), makeTask({ id: 'p2', number: 202, title: 'Dark mode flicker', state: 'discovered', priority: 0 }), makeTask({ id: 'p3', number: 203, title: 'Slow export', state: 'discovered', priority: 3 })];
    h = createHarness(makeSnapshot({ repos: [makeRepo({ autoStart: false })], tasks: [...found, makeTask({ id: 'q1', number: 204, title: 'Already going', startedAt: '2026-12-01T00:00:00Z' })] }));
    const sent: unknown[] = [];
    h.routes.set('POST /tasks/p2/actions', (body) => (sent.push(body), { taskId: 'p2', ok: true, error: null }));
    h.routes.set('POST /tasks/bulk', (body) => (sent.push(body), [{ taskId: 'p1', ok: true, error: null }, { taskId: 'p3', ok: true, error: null }]));
    await h.connect();
    h.render(<Shell />);
    const pick = within(main().getByRole('list', { name: 'Tasks waiting to be started' }));
    // most important first; what is already going is not offered again
    expect(pick.getAllByRole('listitem').map((row) => /#\d+/.exec(row.textContent!)![0])).toEqual(['#202', '#201', '#203']);
    expect(within(main().getByRole('list', { name: 'Next tasks in dispatch order' })).getAllByRole('listitem').map((row) => /#\d+/.exec(row.textContent!)![0])).toEqual(['#204']);

    fireEvent.click(pick.getByRole('button', { name: /^Start ?#202$/ }));
    await waitFor(() => expect(sent).toEqual([{ action: 'start' }]));

    fireEvent.click(pick.getByRole('checkbox', { name: 'Select #201' }));
    fireEvent.click(pick.getByRole('checkbox', { name: 'Select #203' }));
    fireEvent.click(main().getByRole('button', { name: 'Start 2 selected' }));
    await waitFor(() => expect(sent[1]).toEqual({ taskIds: ['p1', 'p3'], action: { action: 'start' } }));
  });

  it('offers features to pick even where every enabled repository works by itself, and asks for a roadmap to be read', async () => {
    h.dispose();
    const feature = makeTask({ id: 'f1', kind: 'feature', number: 1, title: 'Export the canvas as PNG', state: 'discovered', startedAt: null });
    const reading = makeTask({ id: 'm1', kind: 'roadmap', number: 1, title: 'Find features in the roadmap documents', state: 'closed', stateReason: 'Found 1 feature in ROADMAP.md. Pick the ones to work on.' });
    h = createHarness(makeSnapshot({ repos: [makeRepo({ autoStart: true })], tasks: [feature, reading, makeTask({ id: 'i1', number: 7, state: 'discovered', startedAt: null })] }));
    const asked: string[] = [];
    h.routes.set('POST /repos/r1/roadmap', () => (asked.push('r1'), { taskId: 'm2', ok: true, error: null }));
    await h.connect();
    h.render(<Shell />);
    // the issue starts by itself here; the feature waits, named by what it is
    const rows = within(main().getByRole('list', { name: 'Tasks waiting to be started' })).getAllByRole('listitem');
    expect(rows.map((row) => row.textContent)).toEqual([expect.stringMatching(/^FeatureExport the canvas as PNG/)]);
    expect(within(rows[0]!).getByRole('button', { name: /^Start ?Feature 1$/ })).toBeTruthy();
    expect(main().getByText(/Found 1 feature in ROADMAP\.md/)).toBeTruthy();
    fireEvent.click(main().getByRole('button', { name: 'Find features' }));
    await waitFor(() => expect(asked).toEqual(['r1']));
  });

  it('resumes from the paused strip, after saying what resuming does', async () => {
    h.dispose();
    h = createHarness(makeSnapshot({ repos: [makeRepo({ autoStart: false })], server: { ...makeSnapshot().server, paused: true, pausedReason: 'Deploy freeze' } }));
    let resumed = false;
    h.routes.set('POST /server/resume', () => ((resumed = true), { ...makeSnapshot().server, paused: false }));
    await h.connect();
    h.render(<Shell />);
    const strip = screen.getByText(/Automation is paused — nothing runs/).closest('[role="status"]') as HTMLElement;
    fireEvent.click(within(strip).getByRole('button', { name: 'Resume' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('Nothing else starts until you start it.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Resume automation' }));
    await waitFor(() => expect(resumed).toBe(true));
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

  it('writes a new task in the detail pane, sends it, and opens the task that was made', async () => {
    h.dispose();
    const going = makeTask({ id: 'q1', number: 204, title: 'Already going', state: 'implementing', startedAt: '2026-12-01T00:00:00Z' });
    h = createHarness(makeSnapshot({ repos: [makeRepo({ autoStart: false }), makeRepo({ id: 'r2', name: 'docs-site', enabled: false })], tasks: [makeTask({ id: 'p1', number: 201, title: 'Crash on paste', state: 'discovered', startedAt: null }), going] }));
    const sent: unknown[] = [];
    h.routes.set('POST /tasks', (body) => (sent.push(body), { taskId: 'q1', ok: true, error: null }));
    await h.connect();
    h.render(<Shell />, '#/tasks');
    // what nobody started is not in the list until asked for, and the toolbar says how much that is
    expect(screen.getByRole('checkbox', { name: 'Show not started (1)' })).toBeTruthy();
    expect(screen.queryByText('Crash on paste')).toBeNull();

    fireEvent.keyDown(document.body, { key: 'n' });
    const pane = within(await screen.findByRole('complementary', { name: 'New task' }));
    // nothing to send yet, and the button says why
    expect(pane.getByRole('button', { name: /^Create task/ }).textContent).toContain('Give the task a title');
    fireEvent.click(pane.getByRole('button', { name: 'Bug fix' }));
    fireEvent.change(pane.getByLabelText('Title'), { target: { value: 'Export crashes on an empty canvas' } });
    fireEvent.change(pane.getByLabelText('Instructions'), { target: { value: ' Export with nothing on the canvas throws. ' } });
    // Esc in a field does not throw the task away
    fireEvent.keyDown(pane.getByLabelText('Title'), { key: 'Escape' });
    expect(location.hash).toBe('#/tasks/new');
    fireEvent.click(pane.getByRole('button', { name: 'Create task' }));
    // the only enabled repository is the one it goes to
    await waitFor(() => expect(sent).toEqual([{ repoId: 'r1', type: 'fix', title: 'Export crashes on an empty canvas', issue: null, text: 'Export with nothing on the canvas throws.', attachments: [] }]));
    await waitFor(() => expect(location.hash).toBe('#/tasks/q1'));
    expect(screen.queryByRole('complementary', { name: 'New task' })).toBeNull();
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
