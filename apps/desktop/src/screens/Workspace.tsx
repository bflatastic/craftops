import { taskRef, type Run } from '@craftops/contracts';
import { ArrowLeft, CircleHelp, GitCompareArrows, LocateFixed, Plus } from 'lucide-react';
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { navigate, openNewTask, useHashSearch, WORKSPACE_PATH } from '../app/router';
import { SnapshotGate } from '../app/Shell';
import { useGate, useQuery, useRealtime, useRepoNames, useRunningRunId, useRunningTasks, useTask, useTasks } from '../app/store';
import { isEditable } from '../lib/shortcuts';
import { FILTERS, filterKeys, filterOf, pageOf, recentByTask, workspaceTasks } from '../lib/workspace';
import { Button, cn, Count, EmptyState, ErrorState, IconButton, Popover, SearchInput, Select, SkeletonRows } from '../ui';
import { NewTask } from './NewTask';
import { Pager, RepositoryFlow, TaskFlow } from './WorkspaceFlow';
import { WorkspaceInspector } from './WorkspaceInspector';
import './Workspace.css';

const NO_RUNS: ReadonlySet<string> = new Set();
const noSelection = { task: '', focus: '', run: '', via: '' };
const reset = { ...noSelection, page: '', repo: '', q: '', filter: '' };
// Heartbeats should repaint only the running card, not move the other branches.
function useRecentByTask() {
  const select = useMemo(() => {
    let previous: readonly Run[] | undefined;
    let map = new Map<string, Run>();
    return (runs?: readonly Run[]) => {
      if (previous !== runs) {
        const next = recentByTask(runs ?? []);
        if (map.size !== next.size || [...next].some(([id, run]) => map.get(id) !== run)) map = next;
        previous = runs;
      }
      return map;
    };
  }, []);
  return useRealtime((state) => select(state.snapshot?.runs));
}

function Help() {
  return (
    <Popover align="end" className="w-72 text-sm" trigger={<IconButton label="How to use the diagram"><CircleHelp size={16} /></IconButton>}>
      <div className="flex flex-col gap-2">
        <h2 className="font-semibold">Explore the workspace</h2>
        <p>Select a task for chat and controls. Select an agent to read its output.</p>
        <p className="text-muted"><LocateFixed className="mr-1 inline" size={14} />Focus a task to trace its dependencies and run history. Amber connections mark confirmed blockers.</p>
        <p className="text-muted">Drag the canvas to pan or a card to move it. Scroll to zoom. Layout changes only affect this view.</p>
        <p className="text-muted">Arrow keys move between cards. Enter opens a card. Press 0 to fit or Esc to go back.</p>
      </div>
    </Popover>
  );
}

type Update = (changes: Record<string, string>, replace?: boolean) => void;
const change: Update = (changes, replace = false) => {
  const params = new URLSearchParams(location.hash.split('?')[1]);
  for (const [key, value] of Object.entries(changes)) {
    if (value) params.set(key, value);
    else params.delete(key);
  }
  navigate(WORKSPACE_PATH + (params.size ? '?' + params : ''), { replace });
};

function WorkspaceBody() {
  const search = useHashSearch();
  const params = new URLSearchParams(search);
  const repo = params.get('repo') ?? '';
  const query = params.get('q') ?? '';
  const filter = filterOf(params.get('filter'));
  const taskId = params.get('task') || '';
  const runId = taskId && (params.get('run') || '');
  const creating = params.get('new') === '1';
  const gate = useGate();
  const names = useRepoNames();
  const tasks = useTasks();
  const running = useRunningTasks(true) ?? NO_RUNS;
  const recent = useRecentByTask();
  const root = useRef<HTMLDivElement>(null);
  const [columns, setColumns] = useState(4);
  useLayoutEffect(() => {
    const element = root.current!;
    const resize = () => setColumns(Math.max(3, Math.min(7, Math.round(element.clientWidth / 272))));
    const observer = new ResizeObserver(resize);
    resize();
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const options = useMemo(() => [{ value: '', label: 'All repositories' }, ...[...names].map(([value, label]) => ({ value, label }))], [names]);
  const { rows, counts } = useMemo(() => workspaceTasks(tasks, names, running, repo, query, filter, recent), [tasks, names, running, repo, query, filter, recent]);
  const size = filter === 'running' ? Math.max(columns, 24) : columns;
  const page = pageOf(rows, Number(params.get('page') || 1) - 1, size);
  // Keep the user's selection reachable even if a live update moves it out of this filter.
  const focus = params.get('focus') || (taskId && !page.items.some((t) => t.id === taskId) ? taskId : '');
  const selected = focus || taskId;
  const current = useTask(selected || null);
  const runningId = useRunningRunId(selected || null);
  const detail = useQuery((api) => api.task(selected), [current?.version, runningId], selected || null);
  const task = current ?? detail.data?.task;
  const trail = params.get('via')?.split(',').filter(Boolean) ?? [];
  const back = () => {
    const last = trail.at(-1);
    if (last) change({ task: last, run: '', focus: last, via: trail.slice(0, -1).join(',') });
    else change(noSelection);
  };
  const close = () => change({ task: '', run: '', focus }, true);
  const showTask = (id: string) => {
    const via = focus && focus !== id ? [...trail, focus].slice(-20) : trail;
    change({ task: id, focus: id, run: id === taskId ? runId : '', via: via.join(',') });
  };
  const select = (id: string, run = '') => {
    if (id !== selected && (focus || !page.items.some((item) => item.id === id))) showTask(id);
    else change({ task: id, run, focus }, !!taskId && taskId === id);
  };
  const onRepo = (id: string) => change({ ...noSelection, repo: id, page: '' });
  const selectedProps = { taskId, runId, onSelect: select, onFocus: showTask };
  const newTask = <Button variant="primary" icon={<Plus size={15} />} disabledReason={gate} onClick={openNewTask}>New task</Button>;

  useEffect(() => {
    if (creating || !selected) return;
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || isEditable(e.target)) return;
      if ((e.target as Element | null)?.closest?.('[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"],[aria-expanded="true"][aria-haspopup]')) return;
      if (taskId) close();
      else back();
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [search, focus]);

  return (
    <div ref={root} className="workspace flex min-h-0 flex-1 flex-col">
      <div inert={creating} className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-4 py-2">
        {focus ? (
          <>
            <Button variant="ghost" icon={<ArrowLeft size={15} />} onClick={back}>{trail.length ? 'Previous task' : 'All branches'}</Button>
            <span className="h-4 w-px bg-line" />
            <span className="min-w-0 flex-1 truncate font-medium" title={task?.title}>
              {task && <span className="mr-2 text-muted">{names.get(task.repoId)} · {taskRef(task)}</span>}{task?.title ?? 'Task flow'}
            </span>
            {!taskId && task && <Button onClick={() => select(task.id)}>Inspect task</Button>}
          </>
        ) : (
          <>
            <SearchInput label="Search workspace" placeholder="Search tasks, branches, #PR" className="max-w-80 min-w-44 flex-1" value={query}
              onChange={(q) => change({ ...noSelection, q, page: '', filter: filter === 'open' && q ? 'all' : filter === 'all' && !q ? '' : filter }, true)} />
            <Select inline label="Repo" className="max-w-64" searchable={names.size > 8} value={repo} options={options} onChange={onRepo} />
            <span className="flex-1" />
            <Button variant="ghost" icon={<GitCompareArrows size={15} />} onClick={() => navigate('/repositories/compare')}>Compare reference app</Button>
          </>
        )}
        <Help />
        {newTask}
      </div>
      {!focus && (
        <div inert={creating} className="flex shrink-0 flex-wrap items-center gap-1 border-b border-line px-3 py-1.5" role="group" aria-label="Filter workspace">
          {filterKeys.map((key) => (
            <Button key={key} variant="ghost" aria-pressed={filter === key} className={cn('px-2!', filter === key && 'bg-active text-fg!')}
              onClick={() => change({ ...noSelection, filter: key === 'open' ? '' : key, page: '' })}>
              {FILTERS[key]} <Count value={counts[key]} tone={filter === key ? 'accent' : 'neutral'} />
            </Button>
          ))}
          {(query || repo || filter !== 'open') && <Button variant="ghost" className="ml-auto" onClick={() => change(reset)}>Reset</Button>}
        </div>
      )}
      <div className={cn('workspace-body', (creating || !!taskId) && 'has-inspector')}>
        <div inert={creating} className="flex min-h-0 min-w-0 flex-col">
          {focus ? (
            task ? <TaskFlow key={focus} {...selectedProps} task={task} query={detail} size={Math.max(2, columns - 1)} /> :
              detail.error ? <ErrorState error={detail.error} onRetry={detail.reload} /> : <SkeletonRows rows={4} />
          ) : rows.length ? (
            <RepositoryFlow key={JSON.stringify([repo, filter, query, page.current])}
              {...selectedProps} tasks={rows} page={page} running={running} recent={recent} repo={repo} onRepo={onRepo}
              onActive={() => change({ ...reset, filter: 'running' })}
              footer={
                <>
                  <span className="flow-hint text-sm text-muted">Drag to pan · Scroll to zoom · Double-click a task to focus</span>
                  <Pager page={page} size={size} label="tasks" onPage={(n) => change({ ...noSelection, page: String(n + 1) })} />
                </>
              }
            />
          ) : (
            <div className="grid min-h-0 flex-1 place-items-center">
              {!names.size ? <EmptyState title="Connect a repository to see work here." action={<Button onClick={() => navigate('/repositories')}>Manage repositories</Button>} />
                : <EmptyState title={!tasks.length ? 'No tasks yet.' : !query && filter === 'running' ? 'No agents or tests running right now.' : 'No tasks match this view.'}
                  action={tasks.length > 0 ? <Button onClick={() => change({ ...reset, filter: 'all' })}>Show all tasks</Button> : undefined} />}
            </div>
          )}
        </div>
        {creating ? (
          <aside aria-label="New workspace task" className="flex min-h-0 flex-col border-l border-line bg-surface">
            <NewTask repoId={task?.repoId ?? repo} onClose={() => change({ new: '' }, true)}
              onCreated={(id) => change({ ...noSelection, new: '', task: id, focus: id }, true)} />
          </aside>
        ) : taskId ? (
          <WorkspaceInspector key={selected} taskId={selected} runId={runId || null} query={detail} focused={!!focus} onSelect={select} onClose={close} onFocusTask={showTask} />
        ) : null}
      </div>
    </div>
  );
}

export const Workspace = memo(function Workspace() {
  return <SnapshotGate><WorkspaceBody /></SnapshotGate>;
});
