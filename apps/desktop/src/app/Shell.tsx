import { Dialog } from '@base-ui/react/dialog';
import { ATTENTION_STATES, taskRef, unreadNotices, type Task, type TaskState } from '@craftops/contracts';
import { STATE_GROUPS, STATE_META } from '@craftops/design-tokens';
import { CircleAlert, FlaskConical, Loader, Pause, Play, RefreshCw, Search, Wifi, WifiOff, X } from 'lucide-react';
import { lazy, memo, Suspense, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { Link, Route, Switch, useLocation, useRoute } from 'wouter';
import { formatClock } from '../lib/format';
import { createShortcutHandler, isEditable, type Shortcut } from '../lib/shortcuts';
import { groupOf } from '../lib/tasks';
import { platform } from '../platform';
import { Overview } from '../screens/Overview';
import { Repositories } from '../screens/Repositories';
import { Button, cn, Count, ErrorState, FLOAT, IconButton, Kbd, Money, SkeletonRows, Strip, Tooltip } from '../ui';
import { CommandPalette } from './CommandPalette';
import { usePause, type PauseState } from './pause';
import { DEFAULT_NOTIFY, PREF, readPref, usePref, withNotifyDefaults, type NotifyPrefs } from './prefs';
import { COMPARE_PATH, NAV, navForPath, navigate, NEW_TASK_ID, openNewTask, taskBackPath, taskPath, TREE_PATH, useHashSearch, WORKSPACE_PATH } from './router';
import { useSession } from './session';
import { useConnection, useHasSnapshot, useRealtime, useServer, useTask, useTasks, useUsageSummary } from './store';
import { BELOW_TITLE_BAR } from './TitleBar';

/** macOS has a native menu that emits these three through the `menu` event; Windows and Linux have no menu bar. */
const MENU_SHORTCUTS: readonly Shortcut[] = [
  { keys: 'mod+k', action: 'palette', label: 'Open the command palette' },
  { keys: 'mod+,', action: 'settings', label: 'Open settings' },
  { keys: 'mod+shift+p', action: 'pause-toggle', label: 'Pause or resume automation' },
];

export const SHORTCUTS: readonly Shortcut[] = [
  ...MENU_SHORTCUTS,
  { keys: '/', action: 'search', label: 'Focus search' },
  { keys: 'n', action: 'new-task', label: 'New task' },
  { keys: 'g w', action: 'workflow', label: 'Open workflow tree' },
  { keys: '?', action: 'shortcuts', label: 'Show keyboard shortcuts' },
  { keys: 'Escape', action: 'escape', label: 'Close the detail pane' },
  { keys: 'j', action: 'list', label: 'Next row' },
  { keys: 'k', action: 'list', label: 'Previous row' },
  { keys: 'ArrowDown', action: 'list-arrow', label: 'Next row' },
  { keys: 'ArrowUp', action: 'list-arrow', label: 'Previous row' },
  ...NAV.map((n) => ({ keys: `g ${n.key}`, action: `navigate:${n.id}`, label: `Go to ${n.label}` })),
];
/** Handled by the focused list or diagram itself, listed here for the sheet. */
const LIST_KEYS: ReadonlyArray<readonly [string, string]> = [
  ['j', 'Next row (also ↓)'],
  ['k', 'Previous row (also ↑)'],
  ['Enter', 'Open the selected row'],
  ['← →', 'Collapse or expand a workflow branch'],
  ['x', 'Select the row'],
  ['Shift x', 'Select a range'],
];
const FLOW_KEYS: ReadonlyArray<readonly [string, string]> = [
  ['← ↑ ↓ →', 'Move between cards'],
  ['Enter', 'Open the focused card'],
  ['+ −', 'Zoom in or out'],
  ['0', 'Fit the diagram'],
];
const GLOBAL_KEYS = SHORTCUTS.filter((s) => !s.action.startsWith('list')).map((s) => [s.keys === 'Escape' ? 'Esc' : s.keys.replaceAll('+', ' '), s.label] as const);

/** Only the landing screen and its first-run repository picker are needed at startup. */
const screen = <K extends string, P>(load: () => Promise<Record<K, ComponentType<P>>>, name: K) => lazy(() => load().then((m) => ({ default: m[name] })));
const Workspace = screen(() => import('../screens/Workspace'), 'Workspace');
const Inbox = screen(() => import('../screens/Inbox'), 'Inbox');
const Tasks = screen(() => import('../screens/Tasks'), 'Tasks');
const PullRequests = screen(() => import('../screens/PullRequests'), 'PullRequests');
const Agents = screen(() => import('../screens/Agents'), 'Agents');
const Compare = screen(() => import('../screens/Compare'), 'Compare');
const Activity = screen(() => import('../screens/Activity'), 'Activity');
const Usage = screen(() => import('../screens/Usage'), 'Usage');
const Rules = screen(() => import('../screens/Rules'), 'Rules');
const Settings = screen(() => import('../screens/Settings'), 'Settings');

const inFloatingLayer = (target: EventTarget | null) => !!(target as Element | null)?.closest?.('[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"]');

/* ───────────── sidebar ───────────── */

const ATTENTION_LABEL = STATE_GROUPS.find((g) => g.id === 'attention')!.label;

const Sidebar = memo(function Sidebar({ path }: { path: string }) {
  const tasks = useTasks();
  const counts = useMemo(() => {
    let attention = 0;
    let ready = 0;
    for (const t of tasks) {
      if (groupOf(t.state) === 'attention') attention++;
      else if (t.state === 'ready_for_merge') ready++;
    }
    return { attention, ready };
  }, [tasks]);
  const [seen] = usePref(PREF.inboxSeen, 0);
  // a number, so the sidebar re-renders only when the count itself changes
  const unread = useRealtime((s) => (s.snapshot ? unreadNotices(s.snapshot.recentEvents, seen) : 0));
  const current = navForPath(path);
  return (
    <nav aria-label="Main" className="lit flex w-(--co-layout-sidebar-width) shrink-0 flex-col gap-0.5 overflow-y-auto border-r border-line bg-surface p-2 max-[1100px]:w-12">
      {NAV.map((n) => {
        const active = n === current;
        // one meaning per badge: Inbox counts what was not shown yet, Tasks the attention group, Pull Requests what waits for a human merge review
        const [count, countLabel, tone] = n.id === 'inbox' ? ([unread, 'new', 'info'] as const) : n.id === 'tasks' ? ([counts.attention, ATTENTION_LABEL.toLowerCase(), 'warning'] as const) : n.id === 'pull-requests' ? ([counts.ready, STATE_META.ready_for_merge.label.toLowerCase(), 'success'] as const) : ([0, '', 'neutral'] as const);
        return (
          <Link
            key={n.id}
            href={n.path}
            title={count > 0 ? `${n.label} — ${count} ${countLabel}` : n.label}
            aria-current={active ? 'page' : undefined}
            className={cn('focus-inset relative flex h-7 shrink-0 items-center gap-2 rounded-md px-2 max-[1100px]:justify-center max-[1100px]:px-0', active ? 'inset-shadow-edge bg-active font-medium text-fg' : 'text-muted hover:bg-raised hover:text-fg')}
          >
            <n.icon size={15} aria-hidden className="shrink-0" />
            <span className="flex-1 truncate max-[1100px]:sr-only">{n.label}</span>
            {count > 0 && (
              // on the rail the badge keeps its text size and sits on the icon's corner
              <span className="max-[1100px]:absolute max-[1100px]:-top-1 max-[1100px]:-right-1">
                <Count value={count} tone={tone} className="max-[1100px]:h-4 max-[1100px]:min-w-4 max-[1100px]:px-0.5" />
                <span className="sr-only"> {countLabel}</span>
              </span>
            )}
          </Link>
        );
      })}
    </nav>
  );
});

/* ───────────── top bar ───────────── */

function ConnectionIndicator() {
  const status = useConnection();
  const syncedAt = useRealtime((s) => s.syncedAt);
  const error = useRealtime((s) => s.error);
  const view = {
    live: { icon: <Wifi size={14} aria-hidden className="text-success" />, text: 'Live' },
    connecting: { icon: <Loader size={14} aria-hidden className="animate-spin text-muted" />, text: 'Connecting…' },
    idle: { icon: <Loader size={14} aria-hidden className="text-muted" />, text: 'Connecting…' },
    offline: { icon: <WifiOff size={14} aria-hidden className="text-warning" />, text: syncedAt ? `Offline · synced ${formatClock(syncedAt)}` : 'Offline' },
    unauthorized: { icon: <CircleAlert size={14} aria-hidden className="text-danger" />, text: 'Not authorized' },
  }[status];
  return (
    // the state comes first: on a narrow window the tooltip is the only place it is spelled out
    <Tooltip label={error ?? (status === 'live' && syncedAt ? `Live · last sync ${formatClock(syncedAt)}` : view.text)}>
      <span role="status" tabIndex={0} className="flex shrink-0 items-center gap-1.5 rounded-sm text-muted">
        {view.icon}
        <span className="max-[1180px]:sr-only">{view.text}</span>
      </span>
    </Tooltip>
  );
}

/** Always visible, one click each way. Shows the confirmed state and "pending" while the server is asked. */
export function PauseControl({ pause }: { pause: PauseState }) {
  return (
    // a failure is reported by the strip under the top bar, which stays until the next attempt
    <Button
      variant={pause.paused ? 'primary' : 'secondary'}
      icon={pause.paused ? <Play size={14} aria-hidden /> : <Pause size={14} aria-hidden />}
      pending={!!pause.pending}
      disabled={!pause.ready}
      disabledReason={pause.gate}
      onClick={pause.toggle}
    >
      {pause.pending ? (pause.pending === 'pause' ? 'Pausing…' : 'Resuming…') : pause.paused ? 'Resume' : 'Pause'}
    </Button>
  );
}

function TopBar({ title, pause, onOpenPalette }: { title: string; pause: PauseState; onOpenPalette: () => void }) {
  const server = useServer();
  const usage = useUsageSummary();
  return (
    <header className="flex h-(--co-layout-topbar-height) shrink-0 items-center gap-4 border-b border-line px-4">
      <h1 className="min-w-0 flex-1 truncate text-md font-semibold">{title}</h1>
      {server && (
        <Tooltip label={`${server.slots.aiActive} of ${server.slots.aiLimit} AI agent slots in use · ${server.slots.validationActive} of ${server.slots.validationLimit} validation jobs`}>
          <Link href="/agents" className="shrink-0 rounded-sm text-muted hover:text-fg">
            <span className="text-fg">{server.slots.aiActive}</span> of {server.slots.aiLimit} agents
          </Link>
        </Tooltip>
      )}
      {usage && (
        <Tooltip label={`Spent today against the daily limit${usage.estimated ? ' (includes estimated cost)' : ''}`}>
          <Link href="/usage" className="shrink-0 rounded-sm text-muted hover:text-fg">
            <span className="text-fg">
              <Money value={usage.todayUsd} estimated={usage.estimated} />
            </span>{' '}
            / <Money value={usage.dailyLimitUsd} />
          </Link>
        </Tooltip>
      )}
      <ConnectionIndicator />
      <PauseControl pause={pause} />
      <IconButton label="Search and commands" keys="mod K" onClick={onOpenPalette}>
        <Search size={15} aria-hidden />
      </IconButton>
    </header>
  );
}

/* ───────────── persistent strips ───────────── */

function StatusStrips({ pause }: { pause: PauseState }) {
  const { client, serverUrl } = useSession();
  const status = useConnection();
  const server = useServer();
  const syncedAt = useRealtime((s) => s.syncedAt);
  const offline = status === 'offline' || status === 'unauthorized';
  return (
    <>
      {server?.mode === 'demo' && (
        <Strip quiet tone="info" icon={<FlaskConical size={14} aria-hidden />}>
          Demo mode — simulated data, nothing is sent to GitHub
        </Strip>
      )}
      {offline && (
        <Strip
          tone="warning"
          icon={<WifiOff size={14} aria-hidden />}
          action={
            <Button variant="ghost" icon={<RefreshCw size={14} aria-hidden />} onClick={() => client.realtime.retryNow()}>
              Retry now
            </Button>
          }
        >
          {syncedAt ? `Offline — showing data from ${formatClock(syncedAt)}. Actions are disabled.` : `Offline — cannot reach ${serverUrl}. Actions are disabled.`}
        </Strip>
      )}
      {pause.error && (
        <Strip tone="danger" icon={<CircleAlert size={14} aria-hidden />}>
          Automation could not be {pause.paused ? 'resumed' : 'paused'}: {pause.error}
        </Strip>
      )}
      {pause.paused && (
        <Strip
          tone="warning"
          icon={<Pause size={14} aria-hidden />}
          action={
            <Button variant="ghost" icon={<Play size={14} aria-hidden />} pending={pause.pending === 'resume'} disabledReason={pause.gate} onClick={pause.toggle}>
              Resume
            </Button>
          }
        >
          Automation is paused — nothing runs, including tasks you started{pause.reason ? ` (${pause.reason})` : ''}.
        </Strip>
      )}
    </>
  );
}

/** Screens that render the snapshot: skeleton until it arrives, the real connection error if it cannot. */
export function SnapshotGate({ children }: { children: ReactNode }) {
  const { client } = useSession();
  const has = useHasSnapshot();
  const status = useConnection();
  const error = useRealtime((s) => s.error);
  if (has) return children;
  if (status === 'offline' || status === 'unauthorized') return <ErrorState error={error ?? 'The server cannot be reached'} onRetry={() => client.realtime.retryNow()} />;
  return <SkeletonRows rows={8} />;
}

/* ───────────── background: tray status + desktop notifications ───────────── */

function Background() {
  const tasks = useTasks();
  const server = useServer();
  const paused = server?.paused ?? false;
  const running = server?.slots.aiActive ?? 0;
  const attention = useMemo(() => tasks.filter((t) => (ATTENTION_STATES as readonly TaskState[]).includes(t.state)).length, [tasks]);
  useEffect(() => platform.setTray({ paused, attention, running }), [paused, attention, running]);

  const seen = useRef<Map<string, TaskState> | null>(null);
  useEffect(() => {
    const prefs = withNotifyDefaults(readPref<NotifyPrefs>(PREF.notify, DEFAULT_NOTIFY));
    const previous = seen.current;
    seen.current = new Map(tasks.map((t) => [t.id, t.state]));
    // the first snapshot is existing state, not news
    if (!previous || previous.size === 0) return;
    for (const t of tasks) {
      if (previous.get(t.id) !== t.state && t.state in prefs && prefs[t.state as keyof NotifyPrefs]) {
        void platform.notify(STATE_META[t.state].label, `${taskRef(t)} ${t.title}${t.stateReason ? ` — ${t.stateReason}` : ''}`).catch(() => {});
      }
    }
  }, [tasks]);
  return null;
}

/* ───────────── shortcuts sheet ───────────── */

function ShortcutSheet({ open, onOpenChange, workspace }: { open: boolean; onOpenChange: (open: boolean) => void; workspace: boolean }) {
  // focus starts on the title: on the Close button its tooltip would open and swallow the first Esc
  const title = useRef<HTMLHeadingElement>(null);
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-40 bg-overlay transition-opacity duration-100 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0" />
        <Dialog.Popup initialFocus={title} className={cn(FLOAT, BELOW_TITLE_BAR, 'fixed right-0 bottom-0 z-50 flex w-80 max-w-full flex-col rounded-none')}>
          <div className="flex h-11 shrink-0 items-center justify-between border-b border-line px-4">
            <Dialog.Title ref={title} tabIndex={-1} className="font-semibold outline-none">
              Keyboard shortcuts
            </Dialog.Title>
            <Dialog.Close render={<IconButton label="Close" />}>
              <X size={15} aria-hidden />
            </Dialog.Close>
          </div>
          <dl className="min-h-0 flex-1 overflow-y-auto px-4 py-2">
            {[...(workspace ? FLOW_KEYS : LIST_KEYS), ...GLOBAL_KEYS].map(([keys, label]) => (
              <div key={keys + label} className="flex h-8 items-center justify-between gap-3 border-b border-line">
                <dt className="truncate">{label}</dt>
                <dd>
                  <Kbd keys={keys} />
                </dd>
              </div>
            ))}
          </dl>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/* ───────────── shell ───────────── */

/** Both the task detail pane and workspace inspector feed the palette's context actions. */
function useSelectedTask(path: string, search: string): Task | null {
  const [, params] = useRoute('/tasks/:id');
  let id = params?.id ?? null;
  if (path === WORKSPACE_PATH) {
    const workspace = new URLSearchParams(search);
    const task = workspace.get('task');
    if (task && workspace.get('new') !== '1') id = workspace.get('focus') || task;
  }
  return useTask(id);
}

export function Shell() {
  const [path] = useLocation();
  const search = useHashSearch();
  const pause = usePause();
  const selectedTask = useSelectedTask(path, search);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);

  const act = (action: string, e?: KeyboardEvent): boolean => {
    if (action.startsWith('navigate:')) {
      const target = NAV.find((n) => n.id === action.slice('navigate:'.length));
      if (target) navigate(target.path);
    } else if (action === 'palette' || action === 'command-palette') setPaletteOpen(true);
    else if (action === 'shortcuts') setSheetOpen(true);
    else if (action === 'settings') navigate('/settings');
    else if (action === 'workflow') navigate(TREE_PATH);
    else if (action === 'pause-toggle') pause.toggle();
    else if (action === 'search') {
      const input = document.querySelector<HTMLInputElement>('main input[type="search"]');
      if (input) input.focus();
      else setPaletteOpen(true);
    } else if (action === 'new-task') openNewTask();
    else if (action === 'escape') {
      // a task being written is not thrown away by a stray Esc in one of its fields: its Close and Cancel buttons do that
      if (!path.startsWith('/tasks/') || inFloatingLayer(e?.target ?? null) || (path === taskPath(NEW_TASK_ID) && isEditable(e?.target))) return false;
      navigate(taskBackPath(search));
    } else if (action === 'list' || action === 'list-arrow') {
      // a focused list handles its own keys; this only moves focus into the page's main list
      const list = document.querySelector<HTMLElement>('[data-primary-list]');
      const elsewhere = action === 'list' ? !inFloatingLayer(e?.target ?? null) : e?.target === document.body;
      if (!list || !e || !elsewhere || e.target === list) return false;
      list.focus();
      list.dispatchEvent(new KeyboardEvent('keydown', { key: e.key, bubbles: true, cancelable: true }));
    } else return false;
    return true;
  };
  const actRef = useRef(act);
  actRef.current = act;

  // a new screen is announced by the window title and takes focus; moving within a screen (list → detail) keeps focus where it is
  const nav = navForPath(path);
  const firstScreen = useRef(true);
  useEffect(() => {
    document.title = `${nav.label} · CraftOps`;
    if (!firstScreen.current) document.getElementById('main')?.focus();
    firstScreen.current = false;
  }, [nav]);

  // one subscription for the keyboard and the native menu; the handlers always see the latest state through the ref
  useEffect(() => {
    // bound in JS everywhere except under the macOS native menu, where they would fire twice
    const resolve = createShortcutHandler(platform.isTauri && platform.isMac ? SHORTCUTS.filter((s) => !MENU_SHORTCUTS.includes(s)) : SHORTCUTS);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const action = resolve(e);
      if (action && actRef.current(action, e)) e.preventDefault();
    };
    addEventListener('keydown', onKeyDown);
    const offMenu = platform.onMenu((action) => void actRef.current(action));
    return () => {
      removeEventListener('keydown', onKeyDown);
      offMenu();
    };
  }, []);

  return (
    <div className="flex h-full">
      <a href="#main" onClick={(e) => (e.preventDefault(), document.getElementById('main')?.focus())} className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:rounded-md focus:bg-surface focus:px-3 focus:py-1">
        Skip to content
      </a>
      <Sidebar path={path} />
      <div className="glow flex min-w-0 flex-1 flex-col">
        <TopBar title={nav.label} pause={pause} onOpenPalette={() => setPaletteOpen(true)} />
        <StatusStrips pause={pause} />
        <main id="main" tabIndex={-1} className="flex min-h-0 flex-1 flex-col outline-none">
          {/* keyed by screen: each one arrives with the enter motion; moving within a screen (list → detail) does not replay it */}
          <div key={nav.id} className="flex min-h-0 flex-1 animate-in flex-col">
            <Suspense fallback={<SkeletonRows rows={8} />}>
              <Switch>
                <Route path="/" component={Overview} />
                <Route path={WORKSPACE_PATH} component={Workspace} />
                <Route path="/inbox" component={Inbox} />
                <Route path="/tasks/:id?">{(params) => <Tasks taskId={params.id ?? null} />}</Route>
                <Route path="/pull-requests" component={PullRequests} />
                <Route path="/agents" component={Agents} />
                <Route path={COMPARE_PATH} component={Compare} />
                <Route path="/repositories" component={Repositories} />
                <Route path="/activity" component={Activity} />
                <Route path="/usage" component={Usage} />
                <Route path="/rules" component={Rules} />
                <Route path="/settings" component={Settings} />
                <Route>
                  <ErrorState error={`There is no page at ${path}.`} onRetry={() => navigate('/')} />
                </Route>
              </Switch>
            </Suspense>
          </div>
        </main>
      </div>
      <Background />
      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} pause={pause} selectedTask={selectedTask} onShowShortcuts={() => setSheetOpen(true)} />
      <ShortcutSheet open={sheetOpen} onOpenChange={setSheetOpen} workspace={path === WORKSPACE_PATH} />
      {pause.dialog}
    </div>
  );
}
