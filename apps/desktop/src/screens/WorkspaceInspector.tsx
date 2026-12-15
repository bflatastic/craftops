import { canFollowUp, KIND_LABELS, KIND_SOURCE, PRIORITY_LABELS, taskRef, type Run, type Task, type TaskDetail } from '@craftops/contracts';
import { ArrowUpRight, ChevronRight, CornerDownRight, Ellipsis, GitBranch, LocateFixed, X } from 'lucide-react';
import { memo, useMemo, useState } from 'react';
import { Link } from 'wouter';
import { useHashSearch, workspaceTaskPath } from '../app/router';
import { RUN_STATUS, RunDuration, runModel, runNote, runRole, RunStatus } from '../app/RunStatus';
import { useGate, useRepoNames, useRunningRun, useRunningRunId, useTask, useTasks } from '../app/store';
import { TaskLabel } from '../app/TaskLabel';
import { formatDateTime, shortSha } from '../lib/format';
import { groupOf, segmentOf } from '../lib/tasks';
import { handoffs, taskBranches, type RelatedBranch, type Relation } from '../lib/workspace';
import { Button, cn, DefList, ErrorState, ExternalLink, IconButton, Markdown, Menu, Money, Mono, RelativeTime, SkeletonRows, StateIcon, StatusBadge, TabPanel, Tabs, type QueryLike } from '../ui';
import { githubUrl } from './PullRequestInspector';
import { ActionOutcomeLine, taskMenuItems, useTaskActions } from './taskActions';
import { TaskChat } from './TaskChat';
import { Changes, Checks, Review, RunOutput } from './TaskDetail';
import './WorkspaceInspector.css';

interface InspectorProps {
  taskId: string;
  runId?: string | null;
  query: QueryLike<TaskDetail>;
  focused?: boolean;
  onSelect: (taskId: string, runId?: string) => void;
  onClose: () => void;
  onFocusTask: (taskId: string) => void;
}

const tabs = [
  { id: 'context', label: 'Context' },
  { id: 'chat', label: 'Chat' },
  { id: 'output', label: 'Output' },
  { id: 'checks', label: 'Checks' },
  { id: 'files', label: 'Files' },
  { id: 'review', label: 'Review' },
] as const;
type Tab = (typeof tabs)[number]['id'];

function RelatedRow({ branch: { id, task }, onSelect }: { branch: RelatedBranch; onSelect: InspectorProps['onSelect'] }) {
  return (
    <button type="button" className="focus-inset flex h-8 w-full items-center gap-2 rounded-md px-2 text-left hover:bg-raised" title={task?.title} onClick={() => onSelect(id)}>
      {task ? <StateIcon state={task.state} /> : <GitBranch size={14} aria-hidden />}
      <TaskLabel taskId={id} />
      <ChevronRight size={14} aria-hidden className="ml-auto shrink-0 text-muted" />
    </button>
  );
}

const relationTitle: Record<Relation, string> = { 'Blocked by': 'Blocked by', 'Depends on': 'Depends on', Proposed: 'Proposed features', Dependent: 'Required by' };

function Relations({ task, detail, onSelect }: { task: Task; detail?: TaskDetail; onSelect: InspectorProps['onSelect'] }) {
  const tasks = useTasks();
  const groups = useMemo(() => {
    const { before, after } = taskBranches(task, tasks, detail);
    const rows = [...before, ...after];
    return (Object.keys(relationTitle) as Relation[]).map((key) => ({ title: relationTitle[key], links: rows.filter((row) => row.relation === key) }));
  }, [task, tasks, detail]);
  return groups.map(({ title, links }) => links.length > 0 && (
    <section key={title} aria-label={title}>
      <h3 className="mb-1 font-semibold">{title} <span className="font-normal text-muted">{links.length}</span></h3>
      <div className="-mx-2">
        {links.map((branch) => <RelatedRow key={branch.id} branch={branch} onSelect={onSelect} />)}
      </div>
    </section>
  ));
}

function RunButton({ run, onSelect }: { run: Run; onSelect: InspectorProps['onSelect'] }) {
  const activity = runNote(run);
  const label = `Open ${runRole(run)} output · ${RUN_STATUS[run.status].label} · ${runModel(run)} · ${formatDateTime(run.startedAt)}`;
  return (
    <button type="button" aria-label={label} onClick={() => onSelect(run.taskId, run.id)} className="focus-inset flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-raised" title={activity ?? label}>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex items-center gap-2">
          <span className="font-medium">{runRole(run)}</span>
          <span className="truncate text-sm text-muted">{runModel(run)}</span>
          <span className="ml-auto shrink-0 text-sm text-muted"><RunDuration run={run} /></span>
        </span>
        <span className="flex items-center gap-1.5 text-sm text-muted">
          <RunStatus run={run} />
          <span className="ml-auto"><RelativeTime iso={run.startedAt} /></span>
        </span>
        {activity && <span className={cn('truncate text-sm', run.failureDetail ? 'text-danger' : 'text-muted')}>{activity}</span>}
      </span>
      <ChevronRight size={14} aria-hidden className="shrink-0 text-muted" />
    </button>
  );
}

/** A pinned run remains identifiable after the diagram moves off screen. */
function ActiveRun({ taskId, runId }: Pick<InspectorProps, 'taskId' | 'runId'>) {
  const running = useRunningRun(taskId);
  if (!running || (runId && runId !== running.id)) return null;
  return (
    <div className="flex h-9 shrink-0 items-center gap-2 border-b border-line px-4">
      <span className="font-medium">{runRole(running)}</span>
      <span className="truncate text-sm text-muted">{runModel(running)}</span>
      <span className="ml-auto shrink-0 text-sm text-muted"><RunDuration run={running} /></span>
    </div>
  );
}

function Runs({ taskId, detail, onSelect }: { taskId: string; detail?: TaskDetail; onSelect: InspectorProps['onSelect'] }) {
  const running = useRunningRun(taskId);
  const finished = useMemo(() => handoffs(taskId, detail, running?.id).reverse().flatMap(({ run }) => run ?? []), [taskId, detail, running?.id]);
  const [all, setAll] = useState(false);
  const count = finished.length + Number(!!running);
  if (!count) return null;
  return (
    <section aria-label="Agent and validation runs">
      <h3 className="mb-1 font-semibold">Runs <span className="font-normal text-muted">{count}</span></h3>
      <div className="-mx-2">
        {running && <RunButton run={running} onSelect={onSelect} />}
        {(all ? finished : finished.slice(0, 4)).map((run) => <RunButton key={run.id} run={run} onSelect={onSelect} />)}
        {finished.length > 4 && <Button variant="ghost" onClick={() => setAll(!all)}>{all ? 'Show fewer runs' : `Show all ${count} runs`}</Button>}
      </div>
    </section>
  );
}

function Context({ task, detail, onSelect }: { task: Task; detail?: TaskDetail; onSelect: InspectorProps['onSelect'] }) {
  const repo = useRepoNames().get(task.repoId);
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-3">
      {task.stateReason && <p className={cn('whitespace-pre-wrap break-words', groupOf(task.state) === 'attention' && 'text-warning')}>{task.stateReason}</p>}
      <Relations task={task} detail={detail} onSelect={onSelect} />
      <Runs taskId={task.id} detail={detail} onSelect={onSelect} />
      <DefList items={[
        ['Work', KIND_LABELS[task.kind]],
        ['Priority', PRIORITY_LABELS[task.priority]],
        ['Branch', task.branch ? <Mono>{task.branch}</Mono> : 'No branch yet'],
        ...(task.headSha ? [['Head', <Mono key="sha">{shortSha(task.headSha)}</Mono>] as const] : []),
        ['Cost', <Money key="cost" value={task.usage.costUsd} estimated={task.usage.estimated} />],
        ['Updated', <RelativeTime key="updated" iso={task.updatedAt} />],
      ]} />
      {task.planRequest && <section><h3 className="mb-1 font-semibold">Your goal</h3><p className="whitespace-pre-wrap break-words">{task.planRequest}</p></section>}
      {task.brief && <section><h3 className="mb-1 font-semibold">{task.kind === 'roadmap' ? 'Reference app' : 'Brief'}</h3><p className="whitespace-pre-wrap break-words">{task.brief}</p></section>}
      {task.plan && <section><h3 className="mb-1 font-semibold">{task.kind === 'roadmap' && task.brief ? 'Comparison report' : 'Plan'}</h3><Markdown repo={repo}>{task.plan}</Markdown></section>}
    </div>
  );
}

function Controls({ task, detail, onClose }: { task: Task; detail?: TaskDetail; onClose: () => void }) {
  const gate = useGate();
  const actions = useTaskActions((ids) => ids.includes(task.id) && onClose());
  const items = taskMenuItems(task, actions, gate);
  const first = items.find((item) => item !== 'separator' && ['start', 'run_now', 'approve', 'resume', 'retry', 'take_over'].includes(item.id))
    ?? items.find((item) => item !== 'separator' && item.id === 'pause');
  const more = items.filter((item) => item !== first);
  if (more[0] === 'separator') more.shift();
  const repo = useRepoNames().get(task.repoId);
  const pr = task.prNumber ?? (task.kind === 'pr_review' ? task.number : null);
  const segment = segmentOf(task);
  return (
    <>
      <div className="flex flex-wrap items-center gap-1.5">
        <StatusBadge plan={!!task.planRequest} state={task.state} tinted />
        <ExternalLink url={githubUrl(task, repo)} className="mr-auto text-sm">{pr ? `PR #${pr}` : KIND_SOURCE[task.kind]}</ExternalLink>
        {segment && <Link className="rounded-sm text-sm font-medium text-accent-text hover:underline" href={`/pull-requests?${new URLSearchParams({ segment, inspect: task.id })}`}>Inspect PR</Link>}
        <div className="flex items-center gap-1">
          {first && first !== 'separator' && (
            <Button icon={first.icon} disabledReason={gate} pending={actions.pending === first.id} disabled={first.disabled} onClick={first.onSelect}>{first.label}</Button>
          )}
          {detail && canFollowUp(task, detail.findings) && (
            <Button icon={<CornerDownRight size={14} aria-hidden />} disabledReason={gate} pending={actions.pending === 'follow_up'} disabled={!!actions.pending} onClick={() => actions.request([task], { action: 'follow_up' })}>Follow up</Button>
          )}
          {!!more.length && <Menu align="end" trigger={<IconButton label="More task actions"><Ellipsis size={16} aria-hidden /></IconButton>} items={more} />}
        </div>
      </div>
      <ActionOutcomeLine outcome={actions.outcome} className="empty:hidden" />
      {actions.dialog}
    </>
  );
}

/** The diagram and inspector use the same single detail request. Only the active tab subscribes to output. */
export const WorkspaceInspector = memo(function WorkspaceInspector({ taskId, runId, query, focused, onSelect, onClose, onFocusTask }: InspectorProps) {
  const search = useHashSearch();
  const runningId = useRunningRunId(taskId);
  const detail = query.data?.task.id === taskId ? query.data : undefined;
  const task = useTask(taskId) ?? detail?.task;
  const repoNames = useRepoNames();
  const [picked, setPicked] = useState<{ run: string | null; tab: Tab }>();
  const tab = picked && picked.run === (runId ?? null) ? picked.tab : runId ? 'output' : 'context';
  // Show snapshot context immediately, but don't attach an old diff or verdict to a new head.
  const current = detail && task && detail.task.version === task.version && detail.task.headSha === task.headSha ? detail : undefined;
  const content = tab === 'output' || (tab === 'chat' && task?.state === detail?.task.state) ? detail : current;
  const error = query.error ?? (detail && !content && !query.loading ? 'The task changed. Refresh its details.' : null);
  const latest = () => {
    setPicked({ run: null, tab: 'output' });
    onSelect(taskId);
  };

  return (
    <aside aria-label="Workspace inspector" className="workspace-inspector flex h-full min-h-0 min-w-0 flex-col overflow-hidden border-l border-line bg-surface">
      <div className="flex shrink-0 items-center gap-1 border-b border-line px-2 py-1.5">
        <span className="min-w-0 flex-1 truncate pl-2 text-sm text-muted">{task ? repoNames.get(task.repoId) ?? task.repoId : 'Task'}</span>
        {task && <Link href={workspaceTaskPath(task.id, search)} className="inline-flex items-center gap-1 rounded-sm px-1.5 text-accent-text hover:underline">Open task <ArrowUpRight size={14} aria-hidden /></Link>}
        {task && !focused && <IconButton label="Focus task" onClick={() => onFocusTask(task.id)}><LocateFixed size={15} aria-hidden /></IconButton>}
        <IconButton label="Close inspector" keys="Esc" onClick={onClose}><X size={15} aria-hidden /></IconButton>
      </div>
      {task && (
        <header className="flex max-h-[34%] shrink-0 flex-col gap-2 overflow-y-auto px-4 pt-3 pb-1">
          <h2 aria-live="polite" className="break-words text-md font-semibold"><span className="font-normal text-muted">{taskRef(task)}</span> {task.title}</h2>
          <Controls task={task} detail={current} onClose={onClose} />
        </header>
      )}
      {!task ? error ? <ErrorState error={error} onRetry={query.reload} /> : <SkeletonRows rows={4} /> : (
        <Tabs tabs={tabs} value={tab} onChange={(next) => setPicked({ run: runId ?? null, tab: next })} className="flex-1">
          {error && <ErrorState error={error} onRetry={query.reload} />}
          <TabPanel value="context" className="flex flex-col"><Context task={task} detail={current} onSelect={onSelect} /></TabPanel>
          {!content ? tab !== 'context' && !error && <SkeletonRows rows={4} /> : (
            <>
              <TabPanel value="chat" className="flex flex-col">
                {runId && runId !== runningId && !content.chatClosed && <p className="shrink-0 border-b border-line px-4 py-2 text-sm text-muted">This run has ended. Messages go to the current or next agent on this task.</p>}
                <TaskChat task={task} detail={content} />
              </TabPanel>
              <TabPanel value="output" className="flex flex-col">
                <ActiveRun taskId={task.id} runId={runId} />
                <RunOutput detail={content} loading={query.loading} runId={runId} runningId={runningId} onLatest={latest} />
              </TabPanel>
              <TabPanel value="checks" className="flex flex-col"><Checks task={task} detail={content} /></TabPanel>
              <TabPanel value="files"><Changes detail={content} /></TabPanel>
              <TabPanel value="review" className="flex flex-col"><Review task={task} detail={content} /></TabPanel>
            </>
          )}
        </Tabs>
      )}
    </aside>
  );
});
