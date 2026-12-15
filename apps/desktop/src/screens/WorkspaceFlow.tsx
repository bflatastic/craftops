import { KIND_LABELS, taskRef, type Run, type Task, type TaskDetail } from '@craftops/contracts';
import { STATE_META } from '@craftops/design-tokens';
import { Bot, ChevronDown, ChevronLeft, ChevronRight, CircleDot, Cpu, FlaskConical, FolderGit2, GitBranch, GitPullRequest, Link2, LocateFixed, Lock, Route, Terminal } from 'lucide-react';
import { memo, useMemo, useState, type ReactNode } from 'react';
import { RUN_STATUS, RunDuration, RunStatus, runModel, runNote, runRole } from '../app/RunStatus';
import { useConnection, useRepoNames, useRunningRun, useRunningRunId, useServer, useTasks } from '../app/store';
import { toggleSelection } from '../lib/tasks';
import { handoffs, pageOf, taskBranches, type RelatedBranch, type Relation } from '../lib/workspace';
import type { FlowEdge } from '../lib/flowGeometry';
import { Button, cn, IconButton, RelativeTime, StatusBadge, TONE_TEXT, type QueryLike } from '../ui';
import { FlowCanvas, type FlowNode } from './FlowCanvas';

const WIDTH = 244;
const STEP = WIDTH + 32;
const taskSize = { width: WIDTH, height: 128 };
const runSize = { width: WIDTH, height: 104 };
const centered = (index: number, count: number) => (index - (count - 1) / 2) * STEP;

type Page = Omit<ReturnType<typeof pageOf>, 'items'>;
export function Pager({ page, size, label, onPage }: { page: Page; size: number; label: string; onPage: (index: number) => void }) {
  const { current, start, total, pages } = page;
  const range = total > size ? `${start + 1}–${Math.min(start + size, total)} of ${total}` : String(total);
  return (
    <div className="flex items-center gap-1 text-sm text-muted" role="group" aria-label={label} data-flow-action>
      {pages > 1 && <IconButton label={`Previous ${label}`} disabled={!current} onClick={() => onPage(current - 1)}><ChevronLeft size={15} /></IconButton>}
      <span aria-live="polite" className="whitespace-nowrap">{range} {total === 1 ? label.replace(/s$/, '') : label}</span>
      {pages > 1 && <IconButton label={`Next ${label}`} disabled={current + 1 >= pages} onClick={() => onPage(current + 1)}><ChevronRight size={15} /></IconButton>}
    </div>
  );
}

interface Selection {
  taskId: string;
  runId: string;
  onSelect: (id: string, runId?: string) => void;
  onFocus: (id: string) => void;
}

const Scheduler = memo(function Scheduler({ onActive }: { onActive: () => void }) {
  const server = useServer();
  const live = useConnection() === 'live';
  if (!server) return null;
  const { slots } = server;
  const occupied = slots.aiActive / Math.max(slots.aiLimit, 1);
  return (
    <button type="button" className="flow-card flow-scheduler" onClick={onActive} title="Show running tasks across repositories">
      <span className="flow-icon bg-accent-subtle text-accent-text"><Cpu size={19} /></span>
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex items-center justify-between font-semibold">
          Orchestrator
          <span className={cn('text-sm font-medium', live && !server.paused ? 'text-success' : 'text-warning')}>{!live ? 'Offline' : server.paused ? 'Paused' : 'Running'}</span>
        </span>
        <span className="flex items-center justify-between text-sm text-muted">
          <span>{slots.aiActive} of {slots.aiLimit} agents</span>
          <span>{slots.validationActive} of {slots.validationLimit} validations</span>
        </span>
        <span className="h-1 overflow-hidden rounded-full bg-active"><span className="block h-full rounded-full bg-accent" style={{ width: `${Math.min(1, occupied) * 100}%` }} /></span>
      </span>
    </button>
  );
});

function Repository({ name, count, running, collapsed, scoped, onScope, onToggle }: {
  name: string; count: number; running: number; collapsed: boolean; scoped: boolean; onScope: () => void; onToggle: () => void;
}) {
  return (
    <div className="flow-card flow-repo">
      <button type="button" className="flex h-full min-w-0 flex-1 items-center gap-2.5 px-3 text-left" onClick={onScope} title={scoped ? 'Show all repositories' : `Only show ${name}`}>
        <span className="flow-icon bg-active text-muted"><FolderGit2 size={18} /></span>
        <span className="min-w-0">
          <span className="block truncate font-semibold">{name}</span>
          <span className="block text-sm text-muted">{count} {count === 1 ? 'task' : 'tasks'} · {running} running</span>
        </span>
      </button>
      <span className="mr-2" data-flow-action>
        <IconButton label={`${collapsed ? 'Expand' : 'Collapse'} ${name}`} onClick={onToggle} aria-expanded={!collapsed}>
          {collapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
        </IconButton>
      </span>
    </div>
  );
}

function TaskCard({ task, active, relation, central, onOpen, onFocus }: {
  task: Task; active: boolean; relation?: Relation; central?: boolean; onOpen: () => void; onFocus?: () => void;
}) {
  const ref = taskRef(task);
  const Icon = task.kind === 'pr_review' ? GitPullRequest : task.kind === 'roadmap' ? Route : CircleDot;
  const tone = TONE_TEXT[STATE_META[task.state].tone];
  const caption = task.stateReason || task.branch || KIND_LABELS[task.kind];
  return (
    <div className={cn('flow-card flow-task', active && 'flow-active', central && 'flow-central')}>
      <button type="button" className="flex h-full w-full min-w-0 flex-col justify-between gap-1 px-3 py-2.5 text-left" onClick={onOpen} onDoubleClick={onFocus} title={task.title}>
        <span className="flex w-full min-w-0 items-center gap-1.5 pr-6 text-sm text-muted">
          <Icon size={14} className="shrink-0" />
          <span className="shrink-0 font-medium">{ref}</span>
          {relation && <span className={cn('ml-auto flex truncate items-center gap-1 text-xs', relation === 'Blocked by' && 'text-warning')}>{relation === 'Blocked by' && <Lock size={12} />}{relation}</span>}
          {!relation && task.dependsOn.length > 0 && <span className="ml-auto flex items-center gap-1" title="Dependencies"><Link2 size={13} />{task.dependsOn.length}</span>}
        </span>
        <span className="line-clamp-2 w-full flex-1 text-md leading-snug font-semibold break-words">{task.title}</span>
        <span className="flex w-full items-center gap-1.5 text-sm text-muted" title={caption}>
          {task.branch && !task.stateReason && <GitBranch size={12} className="shrink-0" />}
          <span className="truncate">{caption}</span>
        </span>
        <StatusBadge state={task.state} className={cn('w-full text-sm font-medium', tone)} />
      </button>
      {onFocus && <span data-flow-action className="absolute top-1 right-1"><IconButton label={`Focus ${ref}`} onClick={onFocus}><LocateFixed size={15} /></IconButton></span>}
    </div>
  );
}

const RunCard = memo(function RunCard({ task, run, onSelect, ordinal }: { task: Task; run?: Run; onSelect: Selection['onSelect']; ordinal?: number }) {
  const active = useRunningRun(run ? null : task.id);
  const current = run ?? active;
  if (!current) return null;
  const Icon = current.role === 'validate' ? Terminal : Bot;
  const role = runRole(current);
  const status = RUN_STATUS[current.status];
  const live = current.status === 'running';
  const note = runNote(current) ?? (current.role === 'validate' ? 'Build and test commands' : 'View run output');
  return (
    <button type="button" className={cn('flow-card flow-run', live && 'flow-active')} onClick={() => onSelect(task.id, current.id)}
      aria-label={`${role} · ${runModel(current)} · ${status.label} · ${taskRef(task)}${ordinal ? ' · Run ' + ordinal : ''}`} title={note}>
      <span className="flex w-full min-w-0 items-center gap-2">
        <span className={cn('flow-icon', live ? 'bg-accent-subtle text-accent-text' : 'bg-active text-muted')}><Icon size={17} /></span>
        <span className="min-w-0 flex-1">
          <span className="block truncate font-semibold">{ordinal && <span className="mr-1.5 text-muted">{ordinal}.</span>}{role}</span>
          <span className="block truncate text-sm text-muted" title={runModel(current)}>{current.model ?? (current.provider === 'none' ? 'Build & tests' : current.provider)}</span>
        </span>
        <span className="shrink-0 text-sm text-muted"><RunDuration run={current} /></span>
      </span>
      <span className="block w-full truncate text-sm text-muted">{note}</span>
      <span className={cn('flex w-full items-center gap-1.5 text-sm', status.tone)}>
        <RunStatus run={current} />
        {!live && <span className="ml-auto truncate text-muted"><RelativeTime iso={current.endedAt ?? current.heartbeatAt} /></span>}
      </span>
    </button>
  );
});

interface OverviewProps extends Selection {
  tasks: Task[];
  page: ReturnType<typeof pageOf<Task>>;
  running: ReadonlySet<string>;
  recent: ReadonlyMap<string, Run>;
  repo: string;
  onRepo: (id: string) => void;
  onActive: () => void;
  footer: ReactNode;
}

/** Build only the visible branches. Collapsing a repository leaves its peers in place. */
export function RepositoryFlow({ tasks, page, running, recent, repo, taskId, runId, onSelect, onFocus, onRepo, onActive, footer }: OverviewProps) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const names = useRepoNames();
  const groups = new Map<string, Task[]>();
  for (const task of page.items) {
    const children = groups.get(task.repoId);
    if (children) children.push(task);
    else groups.set(task.repoId, [task]);
  }
  const nodes: FlowNode[] = [{ id: 'scheduler', x: 0, y: 0, width: 296, height: 78, content: <Scheduler onActive={onActive} /> }];
  const edges: FlowEdge[] = [];
  let column = 0;
  for (const [id, children] of groups) {
    const key = 'repo:' + id;
    const x = centered(column + (children.length - 1) / 2, page.items.length);
    const all = tasks.filter((t) => t.repoId === id);
    const count = all.filter((t) => running.has(t.id)).length;
    const folded = collapsed.has(id);
    nodes.push({
      id: key, x, y: 122, width: WIDTH, height: 68,
      content: <Repository name={names.get(id) ?? id} count={all.length} running={count} collapsed={folded} scoped={repo === id}
        onScope={() => onRepo(repo === id ? '' : id)} onToggle={() => setCollapsed(toggleSelection(collapsed, [], id, null, false))} />,
    });
    edges.push({ from: 'scheduler', to: key, kind: count ? 'active' : undefined });
    for (const task of children) {
      const cx = centered(column++, page.items.length);
      if (folded) continue;
      const active = running.has(task.id);
      const last = active ? undefined : recent.get(task.id);
      const pinned = task.id === taskId && !!runId && (active || last?.id === runId);
      const tid = 'task:' + task.id;
      nodes.push({ ...taskSize, id: tid, x: cx, y: 268, active, selected: task.id === taskId && !pinned,
        content: <TaskCard task={task} active={active} onOpen={() => onSelect(task.id)} onFocus={() => onFocus(task.id)} /> });
      edges.push({ from: key, to: tid, kind: active ? 'active' : undefined });
      if (active || last) {
        const rid = 'agent:' + task.id;
        nodes.push({ ...runSize, id: rid, x: cx, y: 430, active, selected: pinned,
          content: <RunCard task={task} run={last} onSelect={onSelect} /> });
        edges.push({ from: tid, to: rid, kind: active ? 'active' : 'handoff' });
      }
    }
  }
  return <FlowCanvas nodes={nodes} edges={edges} label="Repository and agent flow" footer={footer} />;
}

interface FocusProps extends Selection {
  task: Task;
  query: QueryLike<TaskDetail>;
  size: number;
}

export function TaskFlow({ task, taskId, runId, query, size, onSelect, onFocus }: FocusProps) {
  const tasks = useTasks();
  const runningId = useRunningRunId(task.id);
  const { data, error } = query;
  const { before, after } = useMemo(() => taskBranches(task, tasks, data), [task, tasks, data]);
  const history = useMemo(() => handoffs(task.id, data, runningId), [task.id, data, runningId]);
  const [browse, setBrowse] = useState<{ runId: string; index: number }>();
  const setEarlier = (index: number) => setBrowse({ runId, index });
  const [up, setUp] = useState(0);
  const [down, setDown] = useState(0);
  const selected = history.findIndex((r) => r.id === runId);
  // Pages count back from the newest run, but the visible chain always reads left to right.
  const offset = selected < 0 ? 0 : Math.floor((history.length - 1 - selected) / size);
  const page = pageOf([...history].reverse(), browse?.runId === runId ? browse.index : offset, size);
  const steps = page.items.reverse();
  const nodes: FlowNode[] = [];
  const edges: FlowEdge[] = [];
  const height = 152;
  const relatedCount = Math.max(1, Math.min(3, Math.max(before.length, after.length)));
  const centerY = (relatedCount - 1) * height / 2;
  nodes.push({
    id: 'task', x: 0, y: centerY, ...taskSize, active: !!runningId, selected: task.id === taskId && !runId,
    content: <TaskCard central task={task} active={!!runningId} onOpen={() => onSelect(task.id)} />,
  });
  const branches = (items: RelatedBranch[], side: 'before' | 'after', index: number, set: (n: number) => void) => {
    const left = side === 'before';
    const branch = pageOf(items, index, 3);
    const x = (left ? -1 : 1) * (WIDTH + 72);
    if (branch.pages > 1) nodes.push({ id: side, x, y: -92, width: WIDTH, height: 32, fixed: true,
      content: <div className="flex justify-center"><Pager page={branch} size={3} label={left ? 'inputs' : 'outputs'} onPage={set} /></div> });
    branch.items.forEach(({ task: item, id, relation }, i) => {
      const key = side + ':' + id;
      nodes.push({ id: key, ...taskSize, x, y: centerY + (i - (branch.items.length - 1) / 2) * height,
        content: item ? <TaskCard task={item} relation={relation} active={false} onOpen={() => onFocus(id)} /> :
          <button type="button" className="flow-card flex-col justify-center gap-2 px-3" onClick={() => onFocus(id)}>
            <Link2 size={16} /><span>{relation}</span><span className="w-full truncate text-sm text-muted">{id}</span>
          </button> });
      edges.push({ from: left ? key : 'task', to: left ? 'task' : key, horizontal: true, kind: relation === 'Blocked by' ? 'blocker' : 'dependency' });
    });
  };
  branches(before, 'before', up, setUp);
  branches(after, 'after', down, setDown);

  const runY = (relatedCount - 1) * height + 196;
  const start = history.length - page.start - steps.length;
  steps.forEach(({ id, run }, i) => {
    const key = 'run:' + id;
    nodes.push({ id: key, ...runSize, x: centered(i, steps.length), y: runY, active: !run, selected: id === runId,
      content: <RunCard run={run} task={task} onSelect={onSelect} ordinal={start + i + 1} /> });
    edges.push({ from: i ? 'run:' + steps[i - 1]!.id : 'task', to: key, horizontal: i > 0, kind: !run ? 'active' : 'handoff' });
  });
  if (!steps.length) {
    nodes.push({ id: 'waiting', x: 0, y: runY, width: WIDTH, height: 70,
      content: <div className="flow-card items-center justify-center gap-2 text-muted"><FlaskConical size={16} />
        {error ? <Button onClick={query.reload}>Retry loading runs</Button> : data ? 'No runs yet' : 'Loading runs…'}</div> });
    edges.push({ from: 'task', to: 'waiting' });
  }
  return <FlowCanvas nodes={nodes} edges={edges} label="Task dependencies and agent handoffs" footer={
    <div className="flex items-center gap-2 text-sm text-muted">
      {page.pages > 1 && <IconButton label="Earlier runs" disabled={page.current + 1 >= page.pages} onClick={() => setEarlier(page.current + 1)}><ChevronLeft size={15} /></IconButton>}
      {history.length > size ? `Runs ${start + 1}–${start + steps.length} of ${history.length}` : `${history.length} ${history.length === 1 ? 'run' : 'runs'}`}
      {page.pages > 1 && <IconButton label="Later runs" disabled={!page.current} onClick={() => setEarlier(page.current - 1)}><ChevronRight size={15} /></IconButton>}
    </div>
  } />;
}
