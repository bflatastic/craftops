import { isActive, KIND_LABELS, PRIORITY_LABELS, relatedTasks, taskRef, type Run, type Task, type TaskDetail } from '@craftops/contracts';
import { STATE_META } from '@craftops/design-tokens';
import { Bot, ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, CircleDot, FolderGit2, GitBranch, GitPullRequest, ListTree, Link2, Lock, Terminal } from 'lucide-react';
import { memo, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { RUN_STATUS, RunDuration, runModel, runRole, RunStatus } from '../app/RunStatus';
import { useRepoNames, useRunningRun, useTask } from '../app/store';
import { formatDateTime } from '../lib/format';
import { fullText, needsYou, NEEDS_YOU, RUNNING, toggleSelection } from '../lib/tasks';
import { Badge, Button, cn, Count, IconButton, Money, RelativeTime, ROW_SELECTED, StatusBadge, VirtualList, type VirtualListHandle } from '../ui';

interface TreeProps {
  tasks: readonly Task[];
  running: ReadonlySet<string>;
  openId: string | null;
  detail?: TaskDetail;
  error: string | null;
  runId: string | null;
  status: string;
  repoPicker: ReactNode;
  focused: boolean;
  onStatus: (status: string) => void;
  onOpen: (task: Task) => void;
  onClose: () => void;
  onRun: (run: Run) => void;
  onRelated: (id: string) => void;
}

type Node = { key: string; level: number; position: number; siblings: number; expanded?: boolean } & (
  | { type: 'repo'; id: string; name: string; working: number; attention: number; count: number }
  | { type: 'task'; task: Task }
  | { type: 'run'; run: Run; trunk: boolean }
  | { type: 'link'; id: string; relation: string; trunk: boolean }
  | { type: 'info'; task: Task; message: string; trunk: boolean }
);

const keyOf = (node: Node) => node.key;
const treeItem = (node: Node) => node;
const STEP_HEIGHT = 52;

function describe(node: Node) {
  switch (node.type) {
    case 'repo': return node.name;
    case 'task': return fullText(node.task);
    case 'run': return [runRole(node.run), runModel(node.run), RUN_STATUS[node.run.status].label, node.run.failureDetail ?? node.run.lastActivity].filter(Boolean).join(' · ');
    case 'info': return [node.message, node.task.branch].filter(Boolean).join(' · ');
    case 'link': return <RelatedTask id={node.id} relation={node.relation} full />;
  }
}

/** A task stays under its own repository across handoffs. Only the inspected branch loads full history. */
function treeRows({ tasks, running, openId, detail, error }: TreeProps, names: ReadonlyMap<string, string>, folded: ReadonlySet<string>, active?: Run) {
  const groups = new Map<string, Task[]>();
  for (const task of tasks) {
    const group = groups.get(task.repoId);
    if (group) group.push(task);
    else groups.set(task.repoId, [task]);
  }
  const repos = [...groups.keys()].sort((a, b) => (names.get(a) ?? a).localeCompare(names.get(b) ?? b));
  const rows: Node[] = [];
  for (const [index, id] of repos.entries()) {
    const group = groups.get(id)!;
    let working = 0;
    let attention = 0;
    for (const task of group) {
      if (running.has(task.id)) working++;
      if (needsYou(task)) attention++;
    }
    rows.push({ key: `repo:${id}`, type: 'repo', level: 1, position: index + 1, siblings: repos.length, expanded: !folded.has(id), id, name: names.get(id) ?? id, working, attention, count: group.length });
    if (folded.has(id)) continue;
    for (const [i, task] of group.entries()) {
      const expanded = task.id === openId;
      rows.push({ key: task.id, type: 'task', level: 2, position: i + 1, siblings: group.length, expanded, task });
      if (!expanded) continue;

      // The snapshot trims finished runs. Never infer completed stages from the current state.
      const history = detail?.runs.filter((r) => r.status !== 'running') ?? [];
      history.sort((a, b) => b.fencingToken - a.fencingToken);
      if (active) history.unshift(active);
      const trunk = i < group.length - 1;
      // Scope holders are server decisions. A declared dependency may already have been satisfied.
      const related = relatedTasks(task, detail);
      const links = new Map<string, string>();
      if (related) for (const id of related.ids) links.set(id, related.title === 'Blocked by' ? related.title : 'Proposed');
      for (const id of task.dependsOn) if (!links.has(id)) links.set(id, 'Depends on');
      links.delete(task.id);
      const siblings = history.length + links.size + 1;
      let position = 0;
      for (const [id, relation] of links) rows.push({ key: `link:${id}`, type: 'link', level: 3, position: ++position, siblings, id, relation, trunk });
      const message = !detail ? (error ? 'History unavailable' : 'Loading history…') : !history.length ? 'No runs yet' : `${history.length} ${history.length === 1 ? 'run' : 'runs · Latest first'}`;
      rows.push({ key: `info:${task.id}`, type: 'info', level: 3, position: ++position, siblings, task, message, trunk });
      for (const entry of history) rows.push({ key: `run:${entry.id}`, type: 'run', level: 3, position: ++position, siblings, run: entry, trunk });
    }
  }
  return { rows, repos };
}

function Branch({ last, nested, trunk }: { last: boolean; nested: boolean; trunk: boolean }) {
  return (
    <span aria-hidden className="flex h-full shrink-0 pl-2">
      {nested && <span className={cn('w-8', trunk && 'border-l border-line-strong')} />}
      <span className={cn('relative w-4', !last && 'border-l border-line-strong')}>
        <span className={cn('absolute top-0 h-1/2 w-full border-b border-line-strong', last && 'rounded-bl-md border-l')} />
      </span>
    </span>
  );
}

function RelatedTask({ id, relation, full }: { id: string; relation: string; full?: boolean }) {
  const task = useTask(id);
  const Icon = relation === 'Blocked by' ? Lock : Link2;
  if (full) return `${relation} ${task ? fullText(task) : id}`;
  return (
    <>
      <Icon size={15} aria-hidden className="shrink-0 text-muted" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-accent-text">{relation} {task ? `${taskRef(task)} ${task.title}` : id}</span>
        {task?.stateReason && <span className="truncate text-sm text-muted" title={task.stateReason}>{task.stateReason}</span>}
      </span>
      {task && <StatusBadge state={task.state} tinted />}
      <ChevronRight size={15} aria-hidden className="shrink-0 text-muted" />
    </>
  );
}

const TaskNode = memo(function TaskNode({ task }: { task: Task }) {
  const run = useRunningRun(task.id);
  const fallback = isActive(task.state) ? 'No active run' : STATE_META[task.state].description;
  const note = run ? `${runRole(run)} · ${runModel(run)}${run.lastActivity ? ` · ${run.lastActivity}` : ''}` : task.stateReason ?? fallback;
  const Icon = task.kind === 'pr_review' ? GitPullRequest : CircleDot;
  return (
    <>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-1.5">
          <Icon size={14} aria-hidden className="shrink-0 text-muted" />
          <span className="shrink-0 text-muted" title={KIND_LABELS[task.kind]}>{taskRef(task)}</span>
          <span className="truncate font-medium" title={task.title}>{task.title}</span>
        </span>
        <span title={note} className="truncate pl-5 text-sm text-muted">{note}</span>
      </span>
      <span className="w-16 shrink-0 text-sm text-muted @max-4xl:hidden">{PRIORITY_LABELS[task.priority]}</span>
      <span className="flex w-48 shrink-0 @max-2xl:w-40"><StatusBadge state={task.state} tinted /></span>
      <span className="w-20 shrink-0 text-right text-sm text-muted @max-xl:hidden">
        {run ? <RunDuration run={run} /> : <RelativeTime iso={task.updatedAt} />}
      </span>
      <span className="w-16 shrink-0 text-right @max-3xl:hidden"><Money value={task.usage.costUsd} estimated={task.usage.estimated} /></span>
    </>
  );
});

function NodeContent({ node }: { node: Node }) {
  const Chevron = node.expanded ? ChevronDown : ChevronRight;
  if (node.type === 'repo') return (
    <>
      <Chevron size={16} aria-hidden className="shrink-0 text-muted" />
      <FolderGit2 size={16} aria-hidden className="shrink-0 text-accent-text" />
      <span className="truncate font-semibold" title={node.name}>{node.name}</span>
      <Count value={node.count} />
      <span className="flex-1" />
      {node.working > 0 && <Badge tone="accent"><Bot size={13} aria-hidden />{node.working} running</Badge>}
      {node.attention > 0 && <span className="shrink-0 text-sm text-muted">{node.attention} {node.attention === 1 ? 'needs' : 'need'} you</span>}
    </>
  );
  const last = node.position === node.siblings;
  if (node.type === 'task') return (
    <>
      <Branch last={last} nested={false} trunk={false} />
      <Chevron size={16} aria-hidden className="shrink-0 text-muted" />
      <TaskNode task={node.task} />
    </>
  );
  const branch = <Branch last={last} nested trunk={node.trunk} />;
  if (node.type === 'link') return <>{branch}<RelatedTask id={node.id} relation={node.relation} /></>;
  if (node.type === 'info') return (
    <>
      {branch}
      <GitBranch size={15} aria-hidden className="shrink-0 text-muted" />
      <span className="flex min-w-0 flex-1 flex-col text-sm text-muted">
        <span className="truncate">
          {node.message} · {node.task.attempts} failed {node.task.attempts === 1 ? 'attempt' : 'attempts'} · {node.task.revision} {node.task.revision === 1 ? 'revision' : 'revisions'}
        </span>
        {node.task.branch && <span className="truncate font-mono" title={node.task.branch}>{node.task.branch}</span>}
      </span>
    </>
  );
  const { run } = node;
  const Icon = run.role === 'validate' ? Terminal : Bot;
  const note = run.failureDetail ?? run.failureClass ?? run.lastActivity ?? formatDateTime(run.startedAt);
  return (
    <>
      {branch}
      <Icon size={15} aria-hidden className="shrink-0 text-muted" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate font-medium">{runRole(run)} <span className="font-normal text-muted">· {runModel(run)}</span></span>
        <span className={cn('truncate text-sm', run.status === 'failed' ? 'text-danger' : 'text-muted')} title={note}>{note}</span>
      </span>
      <span className="flex w-48 shrink-0 items-center gap-1.5 text-sm @max-2xl:w-28"><RunStatus run={run} /></span>
      <span className="w-20 shrink-0 text-right text-sm text-muted @max-xl:w-14"><RunDuration run={run} /></span>
      <span className="w-16 shrink-0 text-right @max-3xl:hidden"><Money value={run.usage.costUsd} estimated={run.usage.estimated} /></span>
    </>
  );
}

const NONE: ReadonlySet<string> = new Set();
const QUICK = [[RUNNING, 'Running'], [NEEDS_YOU, 'Needs me'], ['g:waiting', 'Waiting']] as const;

export function WorkflowTree(props: TreeProps) {
  const { tasks, running, openId, detail, error, runId, status, focused, onStatus, onOpen, onClose, onRun } = props;
  const names = useRepoNames();
  const active = useRunningRun(openId);
  const regular = useState(NONE);
  const related = useState(NONE);
  const [folded, setCollapsed] = focused ? related : regular;
  const { rows, repos } = useMemo(() => treeRows(props, names, folded, active), [tasks, running, openId, detail, error, names, folded, active]);
  const allFolded = repos.every((id) => folded.has(id));
  const list = useRef<VirtualListHandle>(null);
  // Wait for the old branch to collapse before measuring the newly expanded task.
  const reveal = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!openId || reveal.current !== openId) return;
    reveal.current = null;
    const index = rows.findIndex((row) => row.key === openId);
    if (index >= 0) list.current?.scrollToIndex(Math.max(0, index - 1));
  }, [openId, rows]);
  const activate = (node: Node) => {
    if (node.type === 'repo') setCollapsed(toggleSelection(folded, [], node.id, null, false));
    if (node.type === 'task') {
      if (node.expanded) onClose();
      else {
        reveal.current = node.task.id;
        onOpen(node.task);
      }
    }
    if (node.type === 'run') onRun(node.run);
    if (node.type === 'link') props.onRelated(node.id);
  };
  return (
    <>
      {!focused && (
        <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-line px-4 py-1.5">
          <span className="mr-2 flex items-center gap-2 font-semibold @max-2xl:hidden"><ListTree size={15} aria-hidden /> Workflow</span>
          {props.repoPicker}
          {QUICK.map(([value, label]) => (
            <Button key={value} variant={status === value ? 'secondary' : 'ghost'} aria-pressed={status === value} onClick={() => onStatus(status === value ? '' : value)}>{label}</Button>
          ))}
          <IconButton className="ml-auto" disabled={!repos.length} label={allFolded ? 'Expand all repositories' : 'Collapse all repositories'} onClick={() => setCollapsed(allFolded ? NONE : new Set(repos))}>
            {allFolded ? <ChevronsUpDown size={15} aria-hidden /> : <ChevronsDownUp size={15} aria-hidden />}
          </IconButton>
        </div>
      )}
      {rows.length > 0 && <VirtualList
        key={focused ? openId : 'workflow'}
        role="tree"
        label="Workflow tree"
        scrollKey={focused ? undefined : 'workflow'}
        initialKey={openId}
        handleRef={list}
        primary
        items={rows}
        getKey={keyOf}
        treeItem={treeItem}
        rowHeight={STEP_HEIGHT}
        activeDetail={describe}
        onOpen={activate}
        isSelected={(node) => node.type === 'task' ? node.expanded === true && !runId : node.type === 'run' && node.run.id === runId}
        renderRow={(node) => (
          <div
            className={cn('flex h-full min-w-0 items-center gap-2 border-b border-line pr-4 pl-4 transition-colors',
              node.type === 'repo' && 'lit bg-surface',
              node.type === 'info' ? 'bg-surface/50' : 'cursor-pointer hover:bg-raised',
              ((node.type === 'task' && node.expanded) || (node.type === 'run' && node.run.id === runId)) && ROW_SELECTED)}
          >
            <NodeContent node={node} />
          </div>
        )}
      />}
    </>
  );
}
