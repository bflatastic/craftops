import { Dialog } from '@base-ui/react/dialog';
import { ATTENTION_STATES, type Task, type TaskState } from '@craftops/contracts';
import { STATE_META } from '@craftops/design-tokens';
import { CircleAlert, FlaskConical, Loader, Pause, Play, RefreshCw, Search, Wifi, WifiOff, X } from 'lucide-react';
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, Route, Switch, useLocation, useRoute, useSearch } from 'wouter';
import { formatClock } from '../lib/format';
import { createShortcutHandler, type Shortcut } from '../lib/shortcuts';
import { platform } from '../platform';
import { Activity } from '../screens/Activity';
import { Agents } from '../screens/Agents';
import { Overview } from '../screens/Overview';
import { PullRequests } from '../screens/PullRequests';
import { Repositories } from '../screens/Repositories';
import { Rules } from '../screens/Rules';
import { Settings } from '../screens/Settings';
import { Tasks } from '../screens/Tasks';
import { Usage } from '../screens/Usage';
import { ActionError, Badge, Button, cn, Count, ErrorState, FLOAT, IconButton, Kbd, Money, SkeletonRows, Strip, Tooltip } from '../ui';
import { CommandPalette } from './CommandPalette';
import { usePause, type PauseState } from './pause';
import { DEFAULT_NOTIFY, PREF, readPref, type NotifyPrefs } from './prefs';
import { NAV, navForPath, navigate } from './router';
import { useSession } from './session';
import { useConnection, useHasSnapshot, useRealtime, useServer, useTask, useTasks, useUsageSummary } from './store';

/** macOS has a native menu that emits these three through the `menu` event; Windows and Linux have no menu bar. */
const MENU_SHORTCUTS: readonly Shortcut[] = [
  { keys: 'mod+k', action: 'palette', label: 'Open the command palette' },
  { keys: 'mod+,', action: 'settings', label: 'Open settings' },
  { keys: 'mod+shift+p', action: 'pause-toggle', label: 'Pause or resume automation' },
];

export const SHORTCUTS: readonly Shortcut[] = [
  ...MENU_SHORTCUTS,
  { keys: '/', action: 'search', label: 'Focus search' },
  { keys: '?', action: 'shortcuts', label: 'Show keyboard shortcuts' },
  { keys: 'Escape', action: 'escape', label: 'Close the detail pane' },
  { keys: 'j', action: 'list', label: 'Next row' },
  { keys: 'k', action: 'list', label: 'Previous row' },
  { keys: 'ArrowDown', action: 'list-arrow', label: 'Next row' },
  { keys: 'ArrowUp', action: 'list-arrow', label: 'Previous row' },
  ...NAV.map((n) => ({ keys: `g ${n.key}`, action: `navigate:${n.id}`, label: `Go to ${n.label}` })),
];
/** handled by the focused list itself, listed here for the sheet */
const LIST_KEYS: ReadonlyArray<readonly [string, string]> = [
  ['j', 'Next row (also ↓)'],
  ['k', 'Previous row (also ↑)'],
  ['Enter', 'Open the selected row'],
  ['x', 'Select the row'],
  ['Shift x', 'Select a range'],
  ['Esc', 'Close the detail pane'],
];

const inFloatingLayer = (target: EventTarget | null) => !!(target as Element | null)?.closest?.('[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"]');

/* ───────────── sidebar ───────────── */

const Sidebar = memo(function Sidebar({ path }: { path: string }) {
  const tasks = useTasks();
  const counts = useMemo(() => {
    let attention = 0;
    let ready = 0;
    for (const t of tasks) {
      if (t.state === 'blocked' || t.state === 'failed') attention++;
      else if (t.state === 'ready_for_merge') ready++;
    }
    return { attention, ready };
  }, [tasks]);
  const current = navForPath(path);
  return (
    <nav aria-label="Main" className="flex w-(--co-layout-sidebar-width) shrink-0 flex-col gap-0.5 border-r border-line bg-surface p-2 max-[1100px]:w-12">
      <div className="flex h-9 items-center gap-2 px-2 font-semibold max-[1100px]:justify-center max-[1100px]:px-0">
        <span aria-hidden className="flex size-5 items-center justify-center rounded-sm bg-accent text-xs text-on-accent">
          C
        </span>
        <span className="max-[1100px]:sr-only">CraftOps</span>
      </div>
      {NAV.map((n) => {
        const active = n === current;
        const count = n.id === 'tasks' ? counts.attention : n.id === 'pull-requests' ? counts.ready : 0;
        const countLabel = n.id === 'tasks' ? 'need attention' : 'ready for merge review';
        return (
          <Link
            key={n.id}
            href={n.path}
            title={n.label}
            aria-current={active ? 'page' : undefined}
            className={cn('focus-inset relative flex h-7 items-center gap-2 rounded-md px-2 max-[1100px]:justify-center max-[1100px]:px-0', active ? 'bg-active font-medium text-fg' : 'text-muted hover:bg-raised hover:text-fg')}
          >
            <n.icon size={15} aria-hidden className="shrink-0" />
            <span className="flex-1 truncate max-[1100px]:sr-only">{n.label}</span>
            {count > 0 && (
              <span className="max-[1100px]:absolute max-[1100px]:top-0 max-[1100px]:right-0 max-[1100px]:scale-75">
                <Count value={count} tone={n.id === 'tasks' ? 'warning' : 'success'} />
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
    <Tooltip label={error ?? (syncedAt ? `Last sync ${formatClock(syncedAt)}` : null)}>
      <span aria-live="polite" tabIndex={0} className="flex shrink-0 items-center gap-1.5 rounded-sm text-muted">
        {view.icon}
        <span className="max-[1180px]:sr-only">{view.text}</span>
      </span>
    </Tooltip>
  );
}

/** Always visible, one click each way. Shows the confirmed state and "pending" while the server is asked. */
export function PauseControl({ pause }: { pause: PauseState }) {
  return (
    <span className="flex shrink-0 items-center gap-2">
      <ActionError error={pause.error} className="sr-only" />
      {pause.paused && (
        <Badge tone="warning">
          <Pause size={12} aria-hidden />
          Paused
        </Badge>
      )}
      <Button
        variant={pause.paused ? 'primary' : 'secondary'}
        icon={pause.paused ? <Play size={14} aria-hidden /> : <Pause size={14} aria-hidden />}
        pending={pause.pending}
        disabled={!pause.ready}
        disabledReason={pause.gate}
        onClick={pause.toggle}
      >
        {pause.pending ? (pause.paused ? 'Resuming…' : 'Pausing…') : pause.paused ? 'Resume' : 'Pause'}
      </Button>
    </span>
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
          <Link href="/usage" className="shrink-0 rounded-sm text-muted hover:text-fg max-[1100px]:hidden">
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
        <Strip tone="info" icon={<FlaskConical size={14} aria-hidden />}>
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
      {pause.paused && (
        <Strip tone="warning" icon={<Pause size={14} aria-hidden />}>
          Automation is paused — no new agent runs will start{pause.reason ? ` (${pause.reason})` : ''}. Resume from the top bar.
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
    const prefs = readPref<NotifyPrefs>(PREF.notify, DEFAULT_NOTIFY);
    const previous = seen.current;
    seen.current = new Map(tasks.map((t) => [t.id, t.state]));
    // the first snapshot is existing state, not news
    if (!previous || previous.size === 0) return;
    for (const t of tasks) {
      if (previous.get(t.id) !== t.state && t.state in prefs && prefs[t.state as keyof NotifyPrefs]) {
        void platform.notify(STATE_META[t.state].label, `#${t.number} ${t.title}${t.stateReason ? ` — ${t.stateReason}` : ''}`).catch(() => {});
      }
    }
  }, [tasks]);
  return null;
}

/* ───────────── shortcuts sheet ───────────── */

function ShortcutSheet({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const rows: Array<readonly [string, string]> = [...SHORTCUTS.filter((s) => !s.action.startsWith('list') && s.action !== 'escape').map((s) => [s.keys.replaceAll('+', ' '), s.label] as const), ...LIST_KEYS];
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-40 bg-overlay transition-opacity duration-100 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0" />
        <Dialog.Popup className={cn(FLOAT, 'fixed top-0 right-0 z-50 flex h-full w-80 max-w-full flex-col rounded-none')}>
          <div className="flex h-11 shrink-0 items-center justify-between border-b border-line px-4">
            <Dialog.Title className="font-semibold">Keyboard shortcuts</Dialog.Title>
            <Dialog.Close render={<IconButton label="Close" />}>
              <X size={15} aria-hidden />
            </Dialog.Close>
          </div>
          <dl className="min-h-0 flex-1 overflow-y-auto px-4 py-2">
            {rows.map(([keys, label]) => (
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

/** The selected task (route `/tasks/:id`) feeds the palette's context actions. */
function useSelectedTask(): Task | null {
  const [, params] = useRoute('/tasks/:id');
  return useTask(params?.id ?? null);
}

export function Shell() {
  const [path] = useLocation();
  const search = useSearch();
  const pause = usePause();
  const selectedTask = useSelectedTask();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);

  const act = (action: string, e?: KeyboardEvent): boolean => {
    if (action.startsWith('navigate:')) {
      const target = NAV.find((n) => n.id === action.slice('navigate:'.length));
      if (target) navigate(target.path);
    } else if (action === 'palette' || action === 'command-palette') setPaletteOpen(true);
    else if (action === 'shortcuts') setSheetOpen(true);
    else if (action === 'settings') navigate('/settings');
    else if (action === 'pause-toggle') void pause.toggle();
    else if (action === 'search') {
      const input = document.querySelector<HTMLInputElement>('main input[type="search"]');
      if (input) input.focus();
      else setPaletteOpen(true);
    } else if (action === 'escape') {
      if (!path.startsWith('/tasks/') || inFloatingLayer(e?.target ?? null)) return false;
      navigate(`/tasks${search ? `?${search}` : ''}`);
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
      <div className="flex min-w-0 flex-1 flex-col">
        <TopBar title={navForPath(path).label} pause={pause} onOpenPalette={() => setPaletteOpen(true)} />
        <StatusStrips pause={pause} />
        <main id="main" tabIndex={-1} className="flex min-h-0 flex-1 flex-col outline-none">
          <Switch>
            <Route path="/" component={Overview} />
            <Route path="/tasks/:id?">{(params) => <Tasks taskId={params.id ?? null} />}</Route>
            <Route path="/pull-requests" component={PullRequests} />
            <Route path="/agents" component={Agents} />
            <Route path="/repositories" component={Repositories} />
            <Route path="/activity" component={Activity} />
            <Route path="/usage" component={Usage} />
            <Route path="/rules" component={Rules} />
            <Route path="/settings" component={Settings} />
            <Route>
              <ErrorState error={`There is no page at ${path}.`} onRetry={() => navigate('/')} />
            </Route>
          </Switch>
        </main>
      </div>
      <Background />
      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} pause={pause} selectedTask={selectedTask} onShowShortcuts={() => setSheetOpen(true)} />
      <ShortcutSheet open={sheetOpen} onOpenChange={setSheetOpen} />
    </div>
  );
}
