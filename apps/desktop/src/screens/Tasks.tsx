import { KIND_LABELS, openedAtOf, PRIORITY_LABELS, roadmapDraft, TASK_STATES, TaskKind, taskRef, type Task } from '@craftops/contracts';
import { STATE_GROUPS, STATE_META, statusMeta } from '@craftops/design-tokens';
import { ArrowDownWideNarrow, ArrowUpNarrowWide, Bookmark, ExternalLink as ExternalIcon, ListTree, PanelRight, Plus, SlidersHorizontal, SquareKanban, Table2, Trash2, Workflow, X } from 'lucide-react';
import { createContext, memo, use, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { PREF, readPref, usePref, writePref } from '../app/prefs';
import { navigate, NEW_TASK_ID, relatedTaskPath, taskBackPath, taskOrigin, taskPath, useHashSearch, workspacePath } from '../app/router';
import { SnapshotGate } from '../app/Shell';
import { useGate, useQuery, useRepoMap, useRepoNames, useRunningRun, useRunningRunId, useRunningTasks, useTask, useTasks, useTaskWait } from '../app/store';
import { formatAge, formatDateTime, useNow } from '../lib/format';
import { DEFAULT_DIR, DEFAULT_VIEW, filterTasks, fullText, groupOf, NEEDS_YOU, NOT_STARTED, parseView, RUNNING, serializeView, sortTasks, toggleSelection, type SortKey, type TaskView } from '../lib/tasks';
import { Button, Checkbox, cn, EmptyState, IconButton, Money, openLink, Popover, RelativeTime, ROW_SELECTED, RowContextMenu, SearchInput, Select, StateIcon, StatusBadge, TextField, VirtualList, VirtualTable, type Column, type MenuItemDef, type SelectOption } from '../ui';
import { NewTask } from './NewTask';
import { ActionOutcomeLine, TaskActionButtons, taskMenuItems, useTaskActions } from './taskActions';
import { TaskDetail } from './TaskDetail';
import { WorkflowTree } from './WorkflowTree';

const EMPTY_SET: ReadonlySet<string> = new Set();
const NO_SAVED: ReadonlyArray<{ name: string; search: string }> = [];

/* ───────────── cells ───────────── */

const RepoName = memo(function RepoName({ repoId }: { repoId: string }) {
  return <span className="truncate">{useRepoNames().get(repoId) ?? repoId}</span>;
});

function TaskStatus({ task }: { task: Task }) {
  return <StatusBadge state={task.state} wait={useTaskWait(task)} plan={!!task.planRequest} />;
}

/** The agent working on the task right now, if any. */
const AgentCell = memo(function AgentCell({ taskId }: { taskId: string }) {
  const run = useRunningRun(taskId);
  return run ? <span className="truncate">{`${run.role} · ${run.model ?? run.provider}`}</span> : <span className="text-faint">—</span>;
});

const Age = memo(function Age({ iso }: { iso: string }) {
  return (
    <time dateTime={iso} title={`Opened ${formatDateTime(iso)}`}>
      {formatAge(iso, useNow())}
    </time>
  );
});

/** Header checkbox state travels by context so toggling selection never rebuilds the columns. */
const SelectAllContext = createContext<{ all: boolean; some: boolean; toggle: () => void }>({ all: false, some: false, toggle: () => {} });
function SelectAll() {
  const { all, some, toggle } = use(SelectAllContext);
  return <Checkbox hideLabel label="Select all visible tasks" checked={all} indeterminate={some && !all} onChange={toggle} />;
}

const makeColumns = (toggle: (id: string, shift: boolean) => void): ReadonlyArray<Column<Task>> => [
  {
    id: 'select',
    header: <SelectAll />,
    className: 'w-6 shrink-0',
    cell: (t, selected) => (
      // the wrapper reads shift for range selection; the checkbox itself only displays the state.
      // It fills the cell (24 × 32px), so a near miss selects instead of opening the task.
      <span
        className="flex h-8 w-full items-center"
        onClick={(e) => {
          e.stopPropagation();
          toggle(t.id, e.shiftKey);
        }}
      >
        <Checkbox hideLabel label={`Select ${taskRef(t)}`} checked={selected} onChange={() => {}} tabIndex={-1} />
      </span>
    ),
  },
  { id: 'status', header: 'Status', className: 'w-44 shrink-0 @max-3xl:w-36', cell: (t) => <TaskStatus task={t} /> },
  {
    id: 'title',
    header: 'Task',
    // on a wide window the extra width goes to the cause, which is the longer text
    className: 'flex-[3] @7xl:flex-[2]',
    cell: (t) => (
      <>
        <span className="shrink-0 text-muted">{taskRef(t)}</span>
        <span className="truncate" title={t.title}>
          {t.title}
        </span>
      </>
    ),
  },
  { id: 'repo', header: 'Repository', className: 'w-36 shrink-0 text-muted @max-5xl:hidden', cell: (t) => <RepoName repoId={t.repoId} /> },
  { id: 'priority', header: 'Priority', className: 'w-16 shrink-0 text-muted @max-2xl:hidden', cell: (t) => PRIORITY_LABELS[t.priority] },
  { id: 'agent', header: 'Agent', className: 'w-40 shrink-0 text-muted @max-6xl:hidden', cell: (t) => <AgentCell taskId={t.id} /> },
  {
    id: 'cause',
    header: 'Cause',
    className: 'flex-[2] text-muted @7xl:flex-[3]',
    // always visible: a waiting, blocked or failed row says why right here
    cell: (t) => (t.stateReason ? <span className={cn('truncate', groupOf(t.state) === 'attention' && 'text-warning')} title={t.stateReason}>{t.stateReason}</span> : <span className="text-faint">—</span>),
  },
  { id: 'age', header: 'Age', className: 'w-12 shrink-0 justify-end text-muted @max-3xl:hidden', cell: (t) => <Age iso={openedAtOf(t)} /> },
  { id: 'finished', header: 'Finished', className: 'w-16 shrink-0 justify-end text-muted @max-4xl:hidden', cell: (t) => <RelativeTime iso={t.finishedAt} /> },
  { id: 'cost', header: 'Cost', className: 'w-16 shrink-0 justify-end @max-3xl:hidden', cell: (t) => <Money value={t.usage.costUsd} estimated={t.usage.estimated} /> },
];

/* ───────────── toolbar ───────────── */

/** the column that shows what each sort key orders by; "updated" has no column */
const SORT_COLUMN: Partial<Record<SortKey, string>> = { state: 'status', priority: 'priority', age: 'age', finished: 'finished', cost: 'cost' };

const STATUS_OPTIONS: ReadonlyArray<SelectOption> = [{ value: '', label: 'All' }, { value: RUNNING, label: 'Running' }, { value: NEEDS_YOU, label: 'Needs your attention' }, { value: NOT_STARTED, label: 'Not started' }, ...STATE_GROUPS.map((g) => ({ value: `g:${g.id}`, label: `Group: ${g.label}` })), ...TASK_STATES.map((s) => ({ value: s, label: STATE_META[s].label }))];
const LAYOUTS = [['table', 'Table', Table2], ['board', 'Board', SquareKanban], ['tree', 'Tree', ListTree]] as const;
const KIND_OPTIONS: ReadonlyArray<SelectOption<TaskView['kind']>> = [{ value: '', label: 'All' }, ...TaskKind.options.map((value) => ({ value, label: KIND_LABELS[value] }))];
const PRIORITY_OPTIONS: ReadonlyArray<SelectOption> = [{ value: '', label: 'All' }, ...PRIORITY_LABELS.map((label, i) => ({ value: String(i), label }))];
const SORT_OPTIONS: ReadonlyArray<SelectOption<SortKey>> = [
  { value: 'state', label: 'Status' },
  { value: 'priority', label: 'Priority' },
  { value: 'age', label: 'Age' },
  { value: 'updated', label: 'Updated' },
  { value: 'finished', label: 'Finished' },
  { value: 'cost', label: 'Cost' },
];

function SavedViews({ current, onRestore }: { current: string; onRestore: (search: string) => void }) {
  const [saved, setSaved] = usePref(PREF.savedViews, NO_SAVED);
  const [name, setName] = useState('');
  const trimmed = name.trim();
  return (
    <Popover
      align="end"
      className="flex w-72 flex-col gap-3"
      trigger={
        <IconButton label="Saved views">
          <Bookmark size={15} aria-hidden />
        </IconButton>
      }
    >
      {saved.length === 0 ? (
        <p className="text-muted">No saved views yet. Save the current filters to return to them in one click.</p>
      ) : (
        <ul aria-label="Saved views" className="-mx-1 flex max-h-56 flex-col overflow-y-auto">
          {saved.map((v) => (
            <li key={v.name} className="flex items-center gap-1">
              <button type="button" onClick={() => onRestore(v.search)} aria-current={v.search === current || undefined} className={cn('focus-inset h-7 min-w-0 flex-1 truncate rounded-sm px-2 text-left hover:bg-raised', v.search === current && 'bg-active')}>
                {v.name}
              </button>
              <IconButton label={`Delete saved view ${v.name}`} onClick={() => setSaved(saved.filter((s) => s.name !== v.name))}>
                <Trash2 size={14} aria-hidden />
              </IconButton>
            </li>
          ))}
        </ul>
      )}
      <form
        className="flex items-end gap-2 border-t border-line pt-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!trimmed) return;
          // saving under an existing name replaces it
          setSaved([...saved.filter((s) => s.name !== trimmed), { name: trimmed, search: current }]);
          setName('');
        }}
      >
        <TextField label="Save current view as" value={name} onChange={setName} className="flex-1" />
        <Button type="submit" disabled={!trimmed}>
          Save
        </Button>
      </form>
    </Popover>
  );
}

/** The filters that are not `done` or `backlog`: showing what is done, set aside or not started is a view choice and survives Clear. */
const SHOW_SHELVED = 'Show done and set aside';
const SHOW_BACKLOG = 'Show not started';
const clearFilters = (view: TaskView): TaskView => ({ ...DEFAULT_VIEW, view: view.view, done: view.done, backlog: view.backlog, sort: view.sort, dir: view.dir });
const withCount = (label: string, count: number) => (count ? `${label} (${count})` : label);

/**
 * The repositories of the listed work, each with how much of it is theirs: the first cut of the list, one click away.
 * Not shown while everything listed is in one repository.
 */
const RepoStrip = memo(function RepoStrip({ counts, repo, onPick, compact }: { counts: ReadonlyMap<string, number>; repo: string; onPick: (repo: string) => void; compact?: boolean }) {
  const names = useRepoNames();
  const repos = useMemo(() => [...counts].map(([id, count]) => ({ id, count, name: names.get(id) ?? id })).sort((a, b) => a.name.localeCompare(b.name)), [counts, names]);
  if (repos.length < 2 && !repo) return null;
  const total = repos.reduce((sum, r) => sum + r.count, 0);
  if (compact) {
    const options = [{ value: '', label: `All (${total})` }, ...repos.map((r) => ({ value: r.id, label: `${r.name} (${r.count})` }))];
    return <Select inline searchable label="Repo" value={repo} onChange={onPick} options={options} className="mr-1 max-w-64 @max-xl:max-w-32" />;
  }
  const chip = (id: string, name: string, count: number) => (
    <Button key={id} variant={repo === id ? 'secondary' : 'ghost'} aria-pressed={repo === id} onClick={() => onPick(id)}>
      {name} <span className="font-normal text-muted">{count}</span>
    </Button>
  );
  return (
    <div role="group" aria-label="Repositories" className="flex shrink-0 gap-1 overflow-x-auto border-b border-line px-4 py-1.5">
      {chip('', 'All repositories', total)}
      {repos.map((r) => chip(r.id, r.name, r.count))}
    </div>
  );
});

function Toolbar({ view, search, setView, restore, onNew, shown, total, hidden }: { view: TaskView; search: string; setView: (patch: Partial<TaskView>) => void; restore: (search: string) => void; onNew: () => void; shown: number; total: number; hidden: { done: number; backlog: number } }) {
  const gate = useGate('operator');
  const filtered = serializeView({ ...clearFilters(DEFAULT_VIEW), q: view.q, repo: view.repo, status: view.status, kind: view.kind, priority: view.priority, blocker: view.blocker }) !== '';
  const tree = view.view === 'tree';
  const fewer = Number(!!view.kind) + Number(!!view.priority) + Number(view.blocker) + (tree ? Number(view.backlog) + Number(view.done) : 0);
  const visibility = (
    <>
      <Checkbox label={withCount(SHOW_BACKLOG, hidden.backlog)} checked={view.backlog} onChange={(backlog) => setView({ backlog })} />
      <Checkbox label={withCount(SHOW_SHELVED, hidden.done)} checked={view.done} onChange={(done) => setView({ done })} />
    </>
  );
  // the less used filters: inline when the list is wide, behind one button when it is not, so the toolbar stays one row at the default window
  const more = (
    <>
      <Select inline label="Kind" value={view.kind} onChange={(kind) => setView({ kind })} options={KIND_OPTIONS} />
      <Select inline label="Priority" value={view.priority} onChange={(priority) => setView({ priority })} options={PRIORITY_OPTIONS} />
      <Checkbox label="Has blocker" checked={view.blocker} onChange={(blocker) => setView({ blocker })} />
      {tree && visibility}
    </>
  );
  return (
    <div className="flex shrink-0 flex-wrap items-start gap-2 border-b border-line px-4 py-2">
      {/* Beside the inspector the filters and layout controls can each take a row. */}
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 @max-5xl:basis-full">
        <SearchInput label="Search tasks" value={view.q} onChange={(q) => setView({ q })} className="w-48! @max-4xl:w-36!" />
        <Select inline label="Status" value={view.status} onChange={(status) => setView({ status })} options={STATUS_OPTIONS} className="max-w-56" />
        {!tree && <div className="contents @max-6xl:hidden">{more}</div>}
        <div className={tree ? 'contents' : 'hidden @max-6xl:block'}>
          <Popover className="flex flex-col items-start gap-3" trigger={<Button icon={<SlidersHorizontal size={14} aria-hidden />}>{fewer ? `Filters (${fewer})` : 'Filters'}</Button>}>
            {more}
          </Popover>
        </div>
        {!tree && visibility}
        {filtered && (
          <Button variant="ghost" icon={<X size={14} aria-hidden />} onClick={() => setView(clearFilters(view))}>
            Clear
          </Button>
        )}
      </div>
      <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
        <span aria-live="polite" className="whitespace-nowrap text-muted @max-lg:sr-only">
          {shown === total ? `${total} tasks` : `${shown} of ${total} tasks`}
        </span>
        <Select inline label="Sort" value={view.sort} onChange={(sort) => setView({ sort, dir: DEFAULT_DIR[sort] })} options={SORT_OPTIONS} />
        <IconButton label={view.dir === 'asc' ? 'Ascending — switch to descending' : 'Descending — switch to ascending'} onClick={() => setView({ dir: view.dir === 'asc' ? 'desc' : 'asc' })}>
          {view.dir === 'asc' ? <ArrowUpNarrowWide size={15} aria-hidden /> : <ArrowDownWideNarrow size={15} aria-hidden />}
        </IconButton>
        <SavedViews current={search} onRestore={restore} />
        <span role="group" aria-label="Layout" className="flex rounded-md border border-line">
          {LAYOUTS.map(([layout, label, Icon]) => (
            <IconButton key={layout} label={label} aria-pressed={view.view === layout} onClick={() => setView({ view: layout })} className={cn('h-[26px]! not-first:rounded-l-none not-last:rounded-r-none', view.view === layout && 'bg-active text-fg')}>
              <Icon size={15} aria-hidden />
            </IconButton>
          ))}
        </span>
        <Button variant="primary" icon={<Plus size={14} aria-hidden />} disabledReason={gate} onClick={onNew}>
          New task
        </Button>
      </div>
    </div>
  );
}

/* ───────────── board ───────────── */

const BoardCard = memo(function BoardCard({ task, open, onOpen }: { task: Task; open: boolean; onOpen: (task: Task) => void }) {
  const wait = useTaskWait(task);
  return (
    <div onClick={() => onOpen(task)} className={cn('mx-2 flex h-[74px] cursor-pointer flex-col justify-center gap-0.5 rounded-md border border-line bg-surface px-2.5 transition-colors duration-100', open ? ROW_SELECTED : 'lit inset-shadow-edge hover:border-line-strong')}>
      <div className="flex items-center gap-1.5">
        <StateIcon state={task.state} wait={wait} plan={!!task.planRequest} />
        <span className="shrink-0 text-muted">{taskRef(task)}</span>
        <span className="truncate" title={task.title}>
          {task.title}
        </span>
      </div>
      {/* a column holds several states, so the card names its own; the cause gets the two lines */}
      <div className="line-clamp-2 text-sm text-muted" title={task.stateReason ?? undefined}>
        {statusMeta(task.state, wait, !!task.planRequest).label}
        {task.stateReason && ` — ${task.stateReason}`}
      </div>
    </div>
  );
});

function Board({ tasks, openId, onOpen }: { tasks: readonly Task[]; openId: string | null; onOpen: (task: Task) => void }) {
  const columns = useMemo(() => STATE_GROUPS.map((g) => ({ ...g, tasks: tasks.filter((t) => groupOf(t.state) === g.id) })), [tasks]);
  const firstFilled = columns.findIndex((c) => c.tasks.length);
  return (
    <div className="flex min-h-0 flex-1 gap-3 overflow-x-auto px-4 py-3">
      {columns.map((col, i) => (
        // an empty column keeps its place in the order but only the width of its heading
        <section key={col.id} aria-label={col.label} className={cn('flex shrink-0 flex-col rounded-lg bg-raised/50', col.tasks.length ? 'w-72' : 'w-36')}>
          <h2 className="flex h-9 shrink-0 items-center gap-2 px-3 font-semibold">
            <span className="truncate">{col.label}</span> <span className="font-normal text-muted">{col.tasks.length}</span>
          </h2>
          {col.tasks.length > 0 && (
            <VirtualList
              role="listbox"
              items={col.tasks}
              getKey={(t) => t.id}
              rowHeight={80}
              label={col.label}
              scrollKey={`board-${col.id}`}
              primary={i === firstFilled}
              isSelected={(t) => t.id === openId}
              onOpen={onOpen}
              activeDetail={fullText}
              renderRow={(t) => <BoardCard task={t} open={t.id === openId} onOpen={onOpen} />}
            />
          )}
        </section>
      ))}
    </div>
  );
}

/* ───────────── screen ───────────── */

export const Tasks = memo(function Tasks({ taskId }: { taskId: string | null }) {
  const urlSearch = useHashSearch();
  const tasks = useTasks();
  const repoNames = useRepoNames();
  const repos = useRepoMap();
  const gate = useGate();
  const actions = useTaskActions((ids) => taskId && ids.includes(taskId) && go(null, search));
  const creating = taskId === NEW_TASK_ID;

  // the URL is the source of truth; a bare #/tasks restores the last used view
  const search = urlSearch || (taskId ? '' : readPref(PREF.taskView, ''));
  const view = useMemo(() => parseView(search), [search]);
  const params = useMemo(() => new URLSearchParams(search), [search]);
  const report = useTask(creating ? params.get('report') : null);
  const draft = useMemo(() => report && repos.get(report.repoId)?.enabled ? roadmapDraft(report) : null, [report, repos]);
  const focused = !!taskId && !creating && (params.has('via') || !!taskOrigin(params));
  const tree = focused || view.view === 'tree';
  const running = useRunningTasks(tree || view.status === RUNNING);
  const inspected = useTask(taskId);
  const runningId = useRunningRunId(taskId);
  // One request for both the workflow and the inspector. A handoff can occur without a state change.
  const query = useQuery((api) => api.task(taskId!), [inspected?.version, runningId], creating ? null : taskId);
  const [pickedRun, setPickedRun] = useState<{ taskId: string; id: string } | null>(null);
  const runId = pickedRun?.taskId === taskId ? pickedRun.id : null;
  if (pickedRun && !runId) setPickedRun(null);
  const close = () => navigate(taskBackPath(search));
  useEffect(() => {
    if (!urlSearch && search) navigate(`/tasks?${search}`, { replace: true });
  }, [urlSearch, search]);

  const go = useCallback((id: string | null, nextSearch: string, replace = false) => navigate(id ? taskPath(id, nextSearch) : `/tasks${nextSearch ? `?${nextSearch}` : ''}`, { replace }), []);
  const restore = (nextSearch: string) => {
    writePref(PREF.taskView, nextSearch);
    go(taskId, nextSearch, true);
  };
  const setView = (patch: Partial<TaskView>) => restore(serializeView({ ...view, ...patch }));

  // every filter but the repository: what the repository strip counts, and the rows once it is cut to one
  const runningFilter = view.status === RUNNING ? running : undefined;
  const scoped = useMemo(() => filterTasks(tasks, { ...view, repo: '' }, repoNames, repos, runningFilter), [tasks, view, repoNames, repos, runningFilter]);
  const rows = useMemo(() => sortTasks(view.repo ? scoped.filter((t) => t.repoId === view.repo) : scoped, view.sort, view.dir), [scoped, view.repo, view.sort, view.dir]);
  const target = inspected ?? query.data?.task;
  const visible = useMemo(() => focused ? (target ? [target] : []) : rows, [focused, target, rows]);
  const repoCounts = useMemo(() => {
    // every enabled repository, and the one the list is cut to, stays in the strip when nothing of it is listed
    const counts = new Map<string, number>(view.repo ? [[view.repo, 0]] : []);
    for (const [id, repo] of repos) if (repo.enabled) counts.set(id, 0);
    for (const t of scoped) counts.set(t.repoId, (counts.get(t.repoId) ?? 0) + 1);
    return counts;
  }, [scoped, view.repo, repos]);
  // how much the default view leaves out (finished work, and what waits to be started), so an empty or short list is never a surprise
  const hidden = useMemo(() => {
    const more = (patch: Partial<TaskView>) => filterTasks(tasks, { ...view, ...patch }, repoNames, repos).length - rows.length;
    return { done: view.done || view.status ? 0 : more({ done: true }), backlog: view.backlog || view.status ? 0 : more({ backlog: true }) };
  }, [tasks, view, repoNames, repos, rows.length]);

  /* selection: kept as ids, applied to what is visible */
  const [selected, setSelected] = useState<ReadonlySet<string>>(EMPTY_SET);
  const anchor = useRef<string | null>(null);
  const order = useRef<string[]>([]);
  order.current = useMemo(() => rows.map((t) => t.id), [rows]);
  const toggle = useCallback((id: string, shift: boolean) => {
    setSelected((prev) => toggleSelection(prev, order.current, id, anchor.current, shift));
    anchor.current = id;
  }, []);
  const selectedTasks = useMemo(() => (selected.size ? rows.filter((t) => selected.has(t.id)) : []), [rows, selected]);
  const selectAll = useMemo(
    () => ({ all: rows.length > 0 && selectedTasks.length === rows.length, some: selectedTasks.length > 0, toggle: () => setSelected((prev) => (prev.size ? EMPTY_SET : new Set(order.current))) }),
    [rows.length, selectedTasks.length],
  );
  const columns = useMemo(
    () => makeColumns(toggle).map((c) => (c.id === SORT_COLUMN[view.sort] ? { ...c, sort: view.dir === 'asc' ? ('ascending' as const) : ('descending' as const) } : c)),
    [toggle, view.sort, view.dir],
  );

  const searchRef = useRef(search);
  searchRef.current = search;
  const open = useCallback((task: Task) => go(task.id, searchRef.current), [go]);
  const onRowClick = useCallback((task: Task, _index: number, e: MouseEvent) => (e.shiftKey || e.ctrlKey || e.metaKey ? toggle(task.id, e.shiftKey) : open(task)), [open, toggle]);

  /* context menu: one menu for the whole list, aimed at the row under the pointer (or the keyboard cursor) */
  const [menuTaskId, setMenuTaskId] = useState<string | null>(null);
  const menuTask = menuTaskId ? tasks.find((t) => t.id === menuTaskId) : undefined;
  const menuItems: MenuItemDef[] = menuTask
    ? [
        { id: 'open', label: `Open ${taskRef(menuTask)}`, icon: <PanelRight size={14} aria-hidden />, onSelect: () => open(menuTask) },
        { id: 'workspace', label: 'Show in workspace', icon: <Workflow size={14} aria-hidden />, onSelect: () => navigate(workspacePath({ task: menuTask.id })) },
        { id: 'tree', label: 'Show in workflow tree', icon: <ListTree size={14} aria-hidden />, onSelect: () => go(menuTask.id, serializeView({ ...view, view: 'tree' })) },
        { id: 'github', label: 'Open on GitHub', icon: <ExternalIcon size={14} aria-hidden />, onSelect: () => openLink(menuTask.prUrl ?? menuTask.url) },
        'separator',
        ...taskMenuItems(menuTask, actions, gate),
      ]
    : [];

  const [expanded, setExpanded] = useState(false);
  const showList = !taskId || !expanded || creating;
  const splitTree = tree && !creating;
  const repoPicker = <RepoStrip counts={repoCounts} repo={view.repo} compact={tree} onPick={(repo) => setView({ repo })} />;

  return (
    <div className="flex min-h-0 flex-1">
      {showList && (
        <div className={cn('@container flex min-w-0 flex-1 flex-col', taskId && (splitTree ? 'max-[1023px]:hidden' : 'max-[1279px]:hidden'))}>
          {!focused && (
            <>
              <Toolbar view={view} search={search} setView={setView} restore={restore} onNew={() => go(NEW_TASK_ID, search)} shown={rows.length} total={tasks.length} hidden={hidden} />
              {!tree && repoPicker}
            </>
          )}
          <SnapshotGate>
            {tree && running ? (
              <WorkflowTree
                tasks={visible}
                running={running}
                openId={taskId}
                detail={query.data}
                error={query.error}
                runId={runId}
                status={view.status}
                repoPicker={repoPicker}
                focused={focused}
                onStatus={(status) => setView({ status })}
                onOpen={open}
                onClose={close}
                onRun={({ id, taskId }) => setPickedRun({ id, taskId })}
                onRelated={(id) => taskId && navigate(relatedTaskPath(id, taskId, search))}
              />
            ) : null}
            {focused ? null : rows.length === 0 ? (
              tasks.length === 0 ? (
                <EmptyState title="No tasks yet. Tasks appear when an enabled repository has eligible issues or pull requests." action={<Button onClick={() => navigate('/repositories')}>Go to Repositories</Button>} />
              ) : (
                <EmptyState
                  title={
                    hidden.backlog
                      ? `No task that was started matches these filters. ${hidden.backlog} that ${hidden.backlog === 1 ? 'waits to be started does' : 'wait to be started do'}.`
                      : hidden.done
                        ? `No open tasks match these filters. ${hidden.done} that ${hidden.done === 1 ? 'is done or set aside does' : 'are done or set aside do'}.`
                        : 'No tasks match these filters.'
                  }
                  action={hidden.backlog ? <Button onClick={() => setView({ backlog: true })}>{SHOW_BACKLOG}</Button> : hidden.done ? <Button onClick={() => setView({ done: true })}>{SHOW_SHELVED}</Button> : <Button onClick={() => setView(clearFilters(view))}>Clear filters</Button>}
                />
              )
            ) : tree ? null : (
              <RowContextMenu items={menuItems} onTarget={setMenuTaskId}>
                {view.view === 'table' ? (
                  <SelectAllContext value={selectAll}>
                    <VirtualTable rows={rows} columns={columns} getKey={(t) => t.id} label="Tasks" scrollKey="tasks" primary selected={selected} openKey={taskId} onOpen={open} activeDetail={fullText} onToggle={(t, _i, shift) => toggle(t.id, shift)} onRowClick={onRowClick} />
                  </SelectAllContext>
                ) : (
                  <Board tasks={rows} openId={taskId} onOpen={open} />
                )}
              </RowContextMenu>
            )}
          </SnapshotGate>
          {/* docked below the list: appearing above it would move the rows under the pointer mid-selection */}
          {!focused && selectedTasks.length > 0 && (
            <div role="toolbar" aria-label="Bulk actions" className="mt-auto flex shrink-0 flex-wrap items-center gap-2 border-t border-line bg-accent-subtle px-4 py-1.5">
              <span className="font-medium">{selectedTasks.length} selected</span>
              <TaskActionButtons tasks={selectedTasks} actions={actions} />
              <Button variant="ghost" onClick={() => setSelected(EMPTY_SET)}>
                Clear selection
              </Button>
            </div>
          )}
          {/* a full success is confirmed by the toast; failures stay here until dismissed */}
          {!!actions.outcome?.failures.length && (
            <div className="mt-auto flex shrink-0 items-start gap-2 border-t border-line px-4 py-1.5">
              <ActionOutcomeLine outcome={actions.outcome} className="flex-1" />
              <IconButton label="Dismiss result" onClick={actions.clearOutcome}>
                <X size={14} aria-hidden />
              </IconButton>
            </div>
          )}
          {actions.dialog}
        </div>
      )}
      {taskId && (
        <aside aria-label={creating ? 'New task' : 'Task detail'} className={cn('flex min-h-0 min-w-0 animate-in flex-col border-line', showList ? 'w-(--co-layout-detail-pane-width) shrink-0 border-l' : 'flex-1', splitTree ? 'max-[1023px]:w-auto max-[1023px]:flex-1 max-[1023px]:border-l-0' : 'max-[1279px]:w-auto max-[1279px]:flex-1 max-[1279px]:border-l-0')}>
          {/* keyed by id: a different task starts from a clean pane, never from the previous task's data */}
          {creating ? (
            <NewTask
              key={draft ? report?.id : 'new'}
              repoId={draft && report ? report.repoId : view.repo}
              draft={draft}
              planning={!draft && params.get('type') === 'plan'}
              onClose={close}
              onCreated={(id) => go(id, serializeView(draft ? { ...DEFAULT_VIEW, view: 'tree' } : view), true)}
            />
          ) : (
            <TaskDetail key={taskId} id={taskId} query={query} runningId={runningId} runId={runId} onClearRun={() => setPickedRun(null)} expanded={expanded} onToggleExpand={() => setExpanded(!expanded)} onClose={close} />
          )}
        </aside>
      )}
    </div>
  );
});
