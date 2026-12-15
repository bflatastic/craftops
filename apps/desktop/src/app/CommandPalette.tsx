import { Dialog } from '@base-ui/react/dialog';
import { isTerminal, taskRef, type Task } from '@craftops/contracts';
import { STATE_META } from '@craftops/design-tokens';
import { Check, ExternalLink, GitPullRequest, Globe, Keyboard, ListTree, type LucideIcon, Pause, Play, Plus, RotateCcw, SunMoon, X, Zap } from 'lucide-react';
import { useMemo, useState, type KeyboardEvent } from 'react';
import { useRoute } from 'wouter';
import { fuzzyFilter } from '../lib/fuzzy';
import { ACTION_DONE, ACTION_LABEL, isLegal, searchText, type TaskActionName } from '../lib/tasks';
import { platform } from '../platform';
import { cn, ConfirmDialog, FLOAT, Kbd, StateIcon, toast } from '../ui';
import type { PauseState } from './pause';
import { COMPARE_PATH, NAV, navigate, openNewTask, PR_REVIEW_PATH, taskPath, TREE_PATH, WORKSPACE_PATH, workspacePath } from './router';
import { useSession } from './session';
import { errorMessage, sendTaskAction, useGate, useRepoMap, useRepoNames, useTasks } from './store';
import { nextTheme, setTheme, useTheme } from './theme';

interface Command {
  id: string;
  label: string;
  /** secondary text: repo, group, state */
  hint?: string;
  icon: React.ReactNode;
  keys?: string;
  /** unavailable right now, with the reason shown in place of the hint */
  blocked?: string | null;
  run: () => void | Promise<unknown>;
}

const TASK_ACTION_ICON: Record<Exclude<TaskActionName, 'reprioritize' | 'delete' | 'skip_ci' | 'take_over' | 'follow_up'>, LucideIcon> = { start: Play, run_now: Zap, approve: Check, pause: Pause, resume: Play, cancel: X, retry: RotateCcw };
const icon = (Icon: LucideIcon) => <Icon size={14} aria-hidden className="shrink-0 text-muted" />;

export function CommandPalette({ open, onOpenChange, pause, selectedTask, onShowShortcuts }: { open: boolean; onOpenChange: (open: boolean) => void; pause: PauseState; selectedTask: Task | null; onShowShortcuts: () => void }) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-40 bg-overlay transition-opacity duration-100 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0" />
        <Dialog.Popup aria-label="Command palette" className={cn(FLOAT, 'fixed top-[12vh] left-1/2 z-50 flex max-h-[70vh] w-[min(36rem,calc(100vw-2rem))] -translate-x-1/2 flex-col overflow-hidden')}>
          {/* mounted only while open, so the query and cursor reset on every open */}
          <PaletteBody close={() => onOpenChange(false)} pause={pause} selectedTask={selectedTask} onShowShortcuts={onShowShortcuts} />
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function PaletteBody({ close, pause, selectedTask, onShowShortcuts }: { close: () => void; pause: PauseState; selectedTask: Task | null; onShowShortcuts: () => void }) {
  const { api } = useSession().client;
  const [inWorkspace] = useRoute(WORKSPACE_PATH);
  const tasks = useTasks();
  const repoNames = useRepoNames();
  const repos = useRepoMap();
  const theme = useTheme();
  const gate = useGate();
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);

  const commands = useMemo<Command[]>(() => {
    const list: Command[] = [];
    if (selectedTask) {
      const name = taskRef(selectedTask);
      for (const action of ['start', 'run_now', 'approve', 'pause', 'resume', 'retry', 'cancel'] as const) {
        if (!isLegal(selectedTask, action, repos)) continue;
        list.push({
          id: `task:${action}`,
          label: `${ACTION_LABEL[action]} task ${name}`,
          hint: selectedTask.title,
          icon: icon(TASK_ACTION_ICON[action]),
          blocked: gate,
          // cancelling is consequential: it goes through the same confirmation as everywhere else
          run: action === 'cancel' ? () => setConfirmCancel(true) : () => sendTaskAction(api, selectedTask.id, { action }).then(() => toast.success(`${name} ${ACTION_DONE[action]}`)),
        });
      }
      const url = selectedTask.prUrl ?? selectedTask.url;
      list.push({ id: 'task:github', label: `Open ${name} on GitHub`, hint: selectedTask.title, icon: icon(ExternalLink), run: () => platform.openExternal(url) });
    }
    list.push({ id: 'new-task', label: 'New task', hint: 'A feature, a bug fix or an issue, in your own words', icon: icon(Plus), keys: 'n', blocked: gate, run: openNewTask });
    list.push({ id: 'tree', label: 'Open workflow tree', hint: 'Tasks, agents and dependencies by repository', icon: icon(ListTree), keys: 'g w', run: () => navigate(TREE_PATH) });
    list.push({ id: 'pr-queue', label: 'Review pull requests that need me', hint: 'Check changes, CI and merge readiness', icon: icon(GitPullRequest), run: () => navigate(PR_REVIEW_PATH) });
    list.push({ id: 'compare', label: 'Compare reference app', hint: 'Research feature gaps and update the roadmap', icon: icon(Globe), run: () => navigate(COMPARE_PATH) });
    list.push({
      id: 'pause-toggle',
      label: pause.paused ? 'Resume automation' : 'Pause automation',
      hint: pause.paused ? 'Agents may start new runs again' : 'No new agent runs will start',
      icon: icon(pause.paused ? Play : Pause),
      blocked: pause.gate,
      run: pause.toggle,
    });
    for (const n of NAV) list.push({ id: `nav:${n.id}`, label: n.id === 'workspace' ? 'Go to Workspace flow diagram' : `Go to ${n.label}`, icon: icon(n.icon), keys: `g ${n.key}`, run: () => navigate(n.path) });
    list.push({ id: 'theme', label: `Switch theme to ${nextTheme(theme)}`, hint: `Currently ${theme}`, icon: icon(SunMoon), run: () => setTheme(nextTheme(theme)) });
    list.push({ id: 'shortcuts', label: 'Show keyboard shortcuts', icon: icon(Keyboard), keys: '?', run: onShowShortcuts });
    return list;
  }, [api, gate, onShowShortcuts, pause, repos, selectedTask, theme]);

  const results = useMemo<Command[]>(() => {
    const matched = fuzzyFilter(query, commands, (c) => c.label, 20);
    // tasks are only searched once there is a query: an empty palette stays a short list of commands
    if (!query.trim()) return matched;
    // open work before finished work, best match first within each (the sort is stable)
    const found = fuzzyFilter(query, tasks, (t) => searchText(t, repoNames), 30).sort((a, b) => Number(isTerminal(a.state)) - Number(isTerminal(b.state)));
    const hint = (t: Task) => [inWorkspace && 'Focus in workspace', STATE_META[t.state].label, repoNames.get(t.repoId)].filter(Boolean).join(' · ');
    return [...matched, ...found.map((t): Command => ({
      id: `open:${t.id}`,
      label: `${taskRef(t)} ${t.title}`,
      hint: hint(t),
      icon: <StateIcon state={t.state} />,
      run: () => navigate(inWorkspace ? workspacePath({ task: t.id }) : taskPath(t.id)),
    }))];
  }, [commands, inWorkspace, query, repoNames, tasks]);

  const active = Math.min(cursor, results.length - 1);

  const execute = async (command: Command | undefined) => {
    if (!command || command.blocked || pending) return;
    setError(null);
    setPending(command.id);
    try {
      await command.run();
      // the confirmation dialog takes over; everything else is done
      if (command.id !== 'task:cancel') close();
    } catch (err) {
      // stay open and show the real error here, not only in a toast
      setError(errorMessage(err));
    } finally {
      setPending(null);
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown') setCursor(Math.min(results.length - 1, active + 1));
    else if (e.key === 'ArrowUp') setCursor(Math.max(0, active - 1));
    else if (e.key === 'Enter') void execute(results[active]);
    else return;
    e.preventDefault();
  };

  return (
    <>
      <input
        role="combobox"
        aria-label="Search commands and tasks"
        aria-expanded="true"
        aria-controls="palette-list"
        aria-activedescendant={results[active] ? `palette-${results[active].id}` : undefined}
        placeholder="Search commands and tasks…"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setCursor(0);
        }}
        onKeyDown={onKeyDown}
        className="h-11 shrink-0 border-b border-line bg-transparent px-4 text-md outline-none placeholder:text-faint"
      />
      <div id="palette-list" role="listbox" aria-label="Results" className="min-h-0 flex-1 overflow-y-auto p-1">
        {results.length === 0 && <p className="px-3 py-2 text-muted">No commands or tasks match “{query}”.</p>}
        {results.map((c, i) => (
          <div
            key={c.id}
            id={`palette-${c.id}`}
            role="option"
            aria-selected={i === active}
            aria-disabled={!!c.blocked}
            ref={i === active ? (el) => el?.scrollIntoView({ block: 'nearest' }) : undefined}
            onMouseMove={() => i !== active && setCursor(i)}
            onClick={() => void execute(c)}
            className={cn('flex h-8 items-center gap-2 rounded-sm px-3', i === active && 'bg-active', c.blocked ? 'cursor-not-allowed opacity-55' : 'cursor-pointer')}
          >
            {c.icon}
            <span className="min-w-0 truncate">{c.label}</span>
            <span className="min-w-0 flex-1 truncate text-muted">{pending === c.id ? 'Working…' : (c.blocked ?? c.hint)}</span>
            {c.keys && <Kbd keys={c.keys} />}
          </div>
        ))}
      </div>
      {error && (
        <p role="alert" className="shrink-0 border-t border-line px-4 py-2 text-danger">
          {error}
        </p>
      )}
      {selectedTask && (
        <ConfirmDialog
          open={confirmCancel}
          onOpenChange={setConfirmCancel}
          title={`Cancel task ${taskRef(selectedTask)}?`}
          description="Any running agent is stopped and the task will not be picked up again. Nothing already on GitHub is changed."
          confirmLabel="Cancel task"
          danger
          onConfirm={async () => {
            await sendTaskAction(api, selectedTask.id, { action: 'cancel' });
            toast.success(`Cancelled ${taskRef(selectedTask)}`);
            close();
          }}
        />
      )}
    </>
  );
}
