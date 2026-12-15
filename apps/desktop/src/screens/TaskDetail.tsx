import { awaitsStart, isTerminal, KIND_LABELS, KIND_SOURCE, ownWork, relatedTasks, taskRef, type Check, type Finding, type Run, type Task, type TaskDetail as TaskDetailData } from '@craftops/contracts';
import { ArrowDownToLine, ArrowLeft, ChevronDown, ChevronRight, ExternalLink as ExternalIcon, CircleCheck, CircleDashed, CircleHelp, CircleMinus, CircleX, GitBranch, Maximize2, MessageSquareWarning, Minimize2, TriangleAlert, Workflow, X } from 'lucide-react';
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'wouter';
import { NEW_TASK_ID, relatedTaskPath, taskBackPath, taskOrigin, taskPath, useHashSearch, workspacePath } from '../app/router';
import { RunStatus, runDuration, runModel, runRole } from '../app/RunStatus';
import { useSession } from '../app/session';
import { useConnection, useGate, useQuery, useRepoMap, useRepoNames, useTask, useTasks, useTaskWait } from '../app/store';
import { TaskLabel } from '../app/TaskLabel';
import { parseDiff, type DiffRow } from '../lib/diff';
import { formatDateTime, formatDuration, shortSha } from '../lib/format';
import { groupOf, isCurrentReview, stateLabel } from '../lib/tasks';
import { Badge, Button, Checkbox, cn, DataState, DefList, EmptyState, ErrorState, ExternalLink, IconButton, Money, Mono, openLink, RelativeTime, Rows, SkeletonRows, StatusBadge, Switch, TabPanel, Tabs, Tokens, VirtualList, type QueryLike, type TabDef, type VirtualListHandle } from '../ui';
import { ActionOutcomeLine, TaskActionButtons, useTaskActions } from './taskActions';
import { KeptSteps, TaskChat } from './TaskChat';

type TabId = 'chat' | 'summary' | 'timeline' | 'logs' | 'changes' | 'checks' | 'review';
const LOG_CAP = 2000;

function TaskLinks({ ids, from }: { ids: readonly string[]; from: string }) {
  const search = useHashSearch();
  return (
    <span className="flex flex-col items-start gap-1">
      {ids.map((id) => (
        <Link key={id} href={relatedTaskPath(id, from, search)} className="inline-flex min-w-0 max-w-full rounded-sm text-accent-text hover:underline">
          <TaskLabel taskId={id} />
        </Link>
      ))}
    </span>
  );
}

const Stale = ({ children = 'STALE' }: { children?: ReactNode }) => (
  <Badge tone="warning">
    <TriangleAlert size={12} aria-hidden />
    {children}
  </Badge>
);

/** A commit with a STALE mark when it is no longer the head. */
function Sha({ sha, head }: { sha: string | null; head: string | null }) {
  if (!sha) return <span className="text-muted">—</span>;
  return (
    <span className="inline-flex items-center gap-2">
      <Mono>{shortSha(sha)}</Mono>
      {head && sha !== head && <Stale>STALE — head is {shortSha(head)}</Stale>}
    </span>
  );
}

const Heading = ({ children }: { children: ReactNode }) => <h3 className="pt-4 pb-1.5 font-semibold first:pt-0">{children}</h3>;

/* ───────────── Summary ───────────── */

function RunRow({ run }: { run: Run }) {
  return (
    <li className="flex flex-col gap-0.5 py-1.5">
      <div className="flex items-center gap-2">
        <RunStatus run={run} />
        <span className="min-w-0 flex-1 truncate text-muted">
          {runRole(run)} · {runModel(run)}
        </span>
        <span className="shrink-0 text-muted">{runDuration(run)}</span>
        <span className="shrink-0">
          <Money value={run.usage.costUsd} estimated={run.usage.estimated} />
        </span>
      </div>
      {run.failureClass && (
        <p className="break-words pl-6 text-sm text-danger">
          {run.failureClass}
          {run.failureDetail && ` — ${run.failureDetail}`}
        </p>
      )}
    </li>
  );
}

function PlannedTasks({ tasks, ids, from }: { tasks: Task[]; ids: string[]; from: string }) {
  const actions = useTaskActions();
  const gate = useGate('operator');
  const search = useHashSearch();
  const [selected, setSelected] = useState<string[]>([]);
  const byId = useMemo(() => new Map(tasks.map(t => [t.id, t])), [tasks]);
  const ready = new Map(ids.flatMap(id => {
    const task = byId.get(id);
    const repo = task && actions.repos.get(task.repoId);
    return task && repo?.enabled && awaitsStart(task, repo) ? [[id, task] as const] : [];
  }));
  const picked = [...ready.values()].filter(t => selected.includes(t.id));
  return (
    <>
      <Heading>Proposed tasks · {ids.length}</Heading>
      {ids.map(id => {
        const task = byId.get(id);
        const idle = ready.has(id);
        return (
          <div key={id} className="flex items-start gap-2 border-b border-line py-2">
            {idle && <Checkbox hideLabel label={`Select ${task?.title}`} checked={selected.includes(id)}
              onChange={() => setSelected(list => list.includes(id) ? list.filter(x => x !== id) : [...list, id])} />}
            <div className="min-w-0 flex-1">
              <Link href={relatedTaskPath(id, from, search)} className="break-words font-medium text-accent-text hover:underline">{task?.title ?? 'Open task'}</Link>
              {task?.brief && <details className="mt-1 text-sm text-muted">
                <summary className="cursor-pointer hover:text-fg">Scope and tests</summary>
                <p className="mt-1 whitespace-pre-wrap break-words">{task.brief}</p>
              </details>}
            </div>
            {idle && task ? <Button disabled={!!actions.pending} disabledReason={gate} onClick={() => actions.request([task], { action: 'start' })}>Start<span className="sr-only"> {taskRef(task)}</span></Button>
              : task && <StatusBadge state={task.state} />}
          </div>
        );
      })}
      {ready.size > 1 && <div className="mt-2 flex items-center justify-between gap-2">
        <Button variant="ghost" onClick={() => setSelected(picked.length === ready.size ? [] : [...ready.keys()])}>{picked.length === ready.size ? 'Clear selection' : 'Select all'}</Button>
        <Button variant="primary" disabledReason={gate} disabled={!picked.length} pending={!!actions.pending} onClick={() => actions.request(picked, { action: 'start' })}>Start selected ({picked.length})</Button>
      </div>}
      <ActionOutcomeLine outcome={actions.outcome} />
    </>
  );
}

function Summary({ task, detail }: { task: Task; detail: TaskDetailData }) {
  const tasks = useTasks();
  const search = useHashSearch();
  const enabled = useRepoMap().get(task.repoId)?.enabled;
  const comparison = task.kind === 'roadmap' && !!task.brief;
  const related = relatedTasks(task, detail);
  const dependents = useMemo(() => tasks.filter((t) => t.dependsOn.includes(task.id)).map((t) => t.id), [tasks, task.id]);
  // the revision limit lives in the policy, not in the task
  const policy = useQuery((api) => api.policy(task.repoId), [task.repoId]);
  const maxRevisions = (policy.data?.effective as { review?: { maxRevisions?: number } } | undefined)?.review?.maxRevisions;
  return (
    <div className="overflow-y-auto px-4 py-4">
      {task.planRequest && <>
        <Heading>Your goal</Heading>
        <p className="max-h-36 overflow-y-auto whitespace-pre-wrap break-words">{task.planRequest}</p>
      </>}
      {task.brief && (
        <>
          <Heading>{comparison ? 'Reference app' : 'What to build'}</Heading>
          <p className="whitespace-pre-wrap break-words">{task.brief}</p>
        </>
      )}
      {task.planRequest && related && <PlannedTasks tasks={tasks} ids={related.ids} from={task.id} />}
      {!task.planRequest && related?.title === 'Proposed features' && (
        <>
          <Heading>{related.title}</Heading>
          <TaskLinks ids={related.ids} from={task.id} />
        </>
      )}
      {(task.plan || !isTerminal(task.state)) && (
        <>
          <Heading>{comparison ? 'Comparison report' : 'Plan'}</Heading>
          {task.plan ? <p className="select-text whitespace-pre-wrap break-words">{task.plan}</p> : <p className="text-muted">{task.planRequest ? 'The proposed tasks will appear here. Nothing starts until you choose it.' : comparison ? 'The report will appear here when research finishes.' : 'No plan yet — it is written when an agent starts planning.'}</p>}
        </>
      )}
      {comparison && enabled && task.state === 'closed' && task.plan && tasks.some((t) => t.id === task.id) && (
        <Link href={taskPath(NEW_TASK_ID, `${search ? search + '&' : ''}report=${encodeURIComponent(task.id)}`)} className="mt-3 inline-flex h-7 items-center rounded-md bg-accent-subtle px-2.5 font-medium text-accent-text hover:bg-active">
          Draft roadmap update
        </Link>
      )}

      <Heading>Scope and dependencies</Heading>
      <DefList
        items={[
          ['Scope paths', task.scope.length ? <span className="flex flex-col">{task.scope.map((p) => <Mono key={p}>{p === '*' ? '* (whole repository)' : p}</Mono>)}</span> : <span className="text-muted">Not scoped yet</span>],
          ['Depends on', task.dependsOn.length ? <TaskLinks ids={task.dependsOn} from={task.id} /> : <span className="text-muted">Nothing</span>],
          ['Blocked by', detail.task.version !== task.version ? <span className="text-muted">Checking blockers…</span> : related?.title === 'Blocked by' ? <TaskLinks ids={related.ids} from={task.id} /> : <span className="text-muted">No active task blocker</span>],
          ...(dependents.length ? [['Required by', <TaskLinks key="dependents" ids={dependents} from={task.id} />] as [string, ReactNode]] : []),
        ]}
      />

      <Heading>Progress</Heading>
      <DefList
        items={[
          ['Attempts', task.attempts],
          ['Revision', maxRevisions === undefined ? `${task.revision} (limit ${policy.error ? 'unavailable' : 'loading…'})` : `${task.revision} of ${maxRevisions}`],
          ['Complexity', task.complexity ?? <span className="text-muted">Not triaged</span>],
          ['Cost', <Money key="cost" value={task.usage.costUsd} estimated={task.usage.estimated} />],
          [
            'Tokens',
            <span key="tokens">
              <Tokens value={task.usage.inputTokens} /> in · <Tokens value={task.usage.outputTokens} /> out · <Tokens value={task.usage.cacheReadTokens} /> cache read · <Tokens value={task.usage.cacheWriteTokens} /> cache write
            </span>,
          ],
          ...(task.openedAt ? [['Opened on GitHub', <RelativeTime key="opened" iso={task.openedAt} />] as [string, ReactNode]] : []),
          ['Picked up', <RelativeTime key="created" iso={task.createdAt} />],
          ['Updated', <RelativeTime key="updated" iso={task.updatedAt} />],
          ...(task.finishedAt ? [['Finished', <RelativeTime key="finished" iso={task.finishedAt} />] as [string, ReactNode]] : []),
        ]}
      />

      <Heading>Commits</Heading>
      {detail.reviewStale && (
        <p className="mb-2 flex items-center gap-2 text-warning">
          <TriangleAlert size={14} aria-hidden className="shrink-0" />
          The head commit moved after validation or review. The stored evidence is stale and does not count.
        </p>
      )}
      <DefList
        items={[
          ['Branch', task.branch ? <Mono>{task.branch}</Mono> : null],
          ['Base', task.baseRef ? <Mono>{`${task.baseRef} @ ${shortSha(task.baseSha)}`}</Mono> : null],
          ['Head', task.headSha ? <Mono>{shortSha(task.headSha)}</Mono> : null],
          ['Validated', <Sha key="validated" sha={task.validatedSha} head={task.headSha} />],
          ['Reviewed', <Sha key="reviewed" sha={task.reviewedSha} head={task.headSha} />],
        ]}
      />

      <Heading>Runs</Heading>
      {detail.runs.length ? <Rows label="Runs">{detail.runs.map((r) => <RunRow key={r.id} run={r} />)}</Rows> : <p className="text-muted">No runs recorded for this task.</p>}
    </div>
  );
}

/* ───────────── Timeline ───────────── */

const TimelineRow = memo(function TimelineRow({ event }: { event: TaskDetailData['timeline'][number] }) {
  const { reason } = event.data as { reason?: string };
  // only transitions carry state ids in from/to; a reprioritization carries numbers there
  const { from, to } = event.type === 'task.transition' ? (event.data as { from?: string; to?: string }) : {};
  return (
    <div className="flex h-12 flex-col justify-center border-b border-line px-4">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate" title={event.message}>
          {from && to ? `${stateLabel(from)} → ${stateLabel(to)}` : event.message}
        </span>
        <span className="shrink-0 text-muted">
          <RelativeTime iso={event.ts} />
        </span>
      </div>
      <div className="truncate text-sm text-muted" title={reason ?? event.message}>
        {event.actor.kind}:{event.actor.id}
        {(reason ?? (from && to ? event.message : null)) && ` — ${reason ?? event.message}`}
      </div>
    </div>
  );
});

function Timeline({ detail }: { detail: TaskDetailData }) {
  if (!detail.timeline.length) return <EmptyState title="Nothing has happened to this task yet." />;
  return <VirtualList items={detail.timeline} getKey={(e) => e.id} rowHeight={48} label="Task timeline" renderRow={(e) => <TimelineRow event={e} />} />;
}

/* ───────────── Logs ───────────── */

const longest = (lines: readonly string[], atLeast: number) => lines.reduce((max, l) => Math.max(max, l.length), atLeast);
/** how often new output is announced to a screen reader: often enough to know the run is alive, never per line */
const LOG_ANNOUNCE_MS = 10_000;

const LogLine = memo(function LogLine({ text }: { text: string }) {
  return <div className="h-5 whitespace-pre px-4 font-mono text-sm leading-5">{text}</div>;
});

function Logs({ taskId, runningId, initial }: { taskId: string; runningId?: string; initial: readonly string[] }) {
  const { realtime } = useSession().client;
  const live = useConnection() === 'live';
  // `longest` only grows: a trimmed long line leaves the width as it was, which is cheaper than measuring every line per append
  const [{ lines, longest: columns }, setLog] = useState(() => {
    const first = initial.slice(-LOG_CAP);
    return { lines: first as readonly string[], longest: longest(first, 0) };
  });
  const [announcement, setAnnouncement] = useState('');
  const [follow, setFollow] = useState(true);
  const list = useRef<VirtualListHandle>(null);

  // live lines are buffered and appended once per frame, so a burst is one render
  useEffect(() => {
    if (!runningId) return;
    let buffer: string[] = [];
    let frame = 0;
    let unannounced = 0;
    const flush = () => {
      frame = 0;
      const batch = buffer;
      buffer = [];
      setLog((prev) => ({ lines: [...prev.lines, ...batch].slice(-LOG_CAP), longest: longest(batch, prev.longest) }));
    };
    const unsubscribe = realtime.subscribeLogs(taskId, (incoming, replay) => {
      if (realtime.runLog(taskId)?.runId !== runningId) return;
      // A replay replaces the tail, including lines missed during a disconnect.
      if (replay) {
        buffer = [];
        unannounced = 0;
        const lines = incoming.slice(-LOG_CAP);
        setLog({ lines, longest: longest(lines, 0) });
        return;
      }
      buffer.push(...incoming);
      unannounced += incoming.length;
      frame ||= requestAnimationFrame(flush);
    });
    const announce = setInterval(() => {
      if (unannounced) setAnnouncement(`${unannounced} new log ${unannounced === 1 ? 'line' : 'lines'}`);
      unannounced = 0;
    }, LOG_ANNOUNCE_MS);
    return () => {
      unsubscribe();
      cancelAnimationFrame(frame);
      clearInterval(announce);
    };
  }, [realtime, taskId, runningId]);

  useEffect(() => {
    if (follow) list.current?.scrollToEnd();
  }, [follow, lines]);


  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-3 border-b border-line px-4">
        <Switch label="Follow tail" checked={follow} onChange={setFollow} />
        <span className="min-w-0 flex-1 truncate text-right text-sm text-muted">
          {lines.length >= LOG_CAP ? `Showing the last ${LOG_CAP} lines` : `${lines.length} lines`} · {runningId && live ? 'live' : 'last saved'}, sanitized by the server
        </span>
        <IconButton label="Jump to latest" onClick={() => setFollow(true)}>
          <ArrowDownToLine size={15} aria-hidden />
        </IconButton>
        {/* the list itself is not a live region: virtualized rows mount while scrolling and would be read out */}
        <span aria-live="polite" className="sr-only">
          {announcement}
        </span>
      </div>
      {lines.length ? (
        <VirtualList
          items={lines}
          // index keys are stable enough here: lines are append-only until the cap trims the head
          getKey={(_line, i) => String(i)}
          rowHeight={20}
          label="Task log"
          handleRef={list}
          contentWidth={`${Math.min(400, columns) + 4}ch`}
          // scrolling up stops following; returning to the end does not silently resume it
          onAtEndChange={(atEnd) => !atEnd && setFollow(false)}
          renderRow={(line) => <LogLine text={line} />}
          className="py-2"
        />
      ) : (
        <EmptyState title="No log output yet. Lines appear here while an agent or validation run is working." />
      )}
    </div>
  );
}

/* ───────────── Changes (diff viewer) ───────────── */

const FILE_STATUS = { added: 'Added', modified: 'Modified', deleted: 'Deleted', renamed: 'Renamed' } as const;
const DIFF_BG = { add: 'bg-diff-add', del: 'bg-diff-remove', ctx: '' } as const;
const DIFF_SIGN = { add: '+', del: '-', ctx: ' ' } as const;

const DiffLine = memo(function DiffLine({ row }: { row: DiffRow }) {
  if (row.type === 'file') return <div className="flex h-5 items-center border-y border-line bg-surface px-3 font-mono text-sm font-semibold leading-5">{row.path}</div>;
  if (row.type === 'hunk' || row.type === 'note') return <div className="h-5 truncate bg-raised px-3 font-mono text-sm leading-5 text-muted">{row.text}</div>;
  return (
    <div className={cn('flex h-5 font-mono text-sm leading-5', DIFF_BG[row.type])}>
      <span aria-hidden className="w-11 shrink-0 select-none pr-2 text-right text-faint">
        {row.oldLine ?? ''}
      </span>
      <span aria-hidden className="w-11 shrink-0 select-none pr-2 text-right text-faint">
        {row.newLine ?? ''}
      </span>
      {/* the sign carries add/remove without relying on the background color */}
      <span className="w-4 shrink-0 select-none text-center text-muted">{DIFF_SIGN[row.type]}</span>
      <span className="whitespace-pre">{row.text}</span>
    </div>
  );
});

export function Changes({ detail }: { detail: TaskDetailData }) {
  // parsed only when this tab is mounted
  const parsed = useMemo(() => (detail.diff ? parseDiff(detail.diff) : null), [detail.diff]);
  const items = useMemo(() => parsed?.rows.map((row, i) => ({ row, key: String(i) })) ?? [], [parsed]);
  const width = useMemo(() => `${Math.min(400, items.reduce((max, { row }) => Math.max(max, 'text' in row ? row.text.length : row.path.length), 0)) + 14}ch`, [items]);
  const list = useRef<VirtualListHandle>(null);
  const finished = isTerminal(detail.task.state);
  if (!detail.changedFiles.length && !parsed) return <EmptyState title={finished ? 'No diff was saved for this task.' : 'No changes yet. The diff appears once an agent has committed work.'} />;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <ul aria-label="Changed files" className="max-h-36 shrink-0 overflow-y-auto border-b border-line py-1">
        {detail.changedFiles.map((f) => {
          const target = parsed?.files.find((p) => p.path === f.path);
          return (
            <li key={f.path}>
              <button type="button" title={f.path} disabled={!target} onClick={() => target && list.current?.scrollToIndex(target.row)} className="focus-inset flex h-6 w-full items-center gap-2 px-4 text-left hover:bg-raised disabled:hover:bg-transparent">
                <span className="w-16 shrink-0 text-sm text-muted">{FILE_STATUS[f.status]}</span>
                <Mono className="min-w-0 flex-1 truncate">{f.path}</Mono>
                {/* a row that cannot jump says why; with no patch at all the message under the list says it once */}
                {parsed && !target && <span className="shrink-0 text-sm text-muted">not in the patch</span>}
                <span className="shrink-0 font-mono text-sm text-success">+{f.additions}</span>
                <span className="shrink-0 font-mono text-sm text-danger">−{f.deletions}</span>
              </button>
            </li>
          );
        })}
      </ul>
      {items.length ? (
        <VirtualList items={items} getKey={(r) => r.key} rowHeight={20} label="Unified diff" handleRef={list} contentWidth={width} renderRow={(r) => <DiffLine row={r.row} />} />
      ) : (
        <EmptyState title={finished ? 'Only the file list was saved.' : 'The file list is known but the patch is not available yet.'} />
      )}
    </div>
  );
}

/* ───────────── Checks ───────────── */

const CHECK_STATUS = {
  passed: { label: 'Passed', icon: CircleCheck, tone: 'text-success' },
  failed: { label: 'Failed', icon: CircleX, tone: 'text-danger' },
  pending: { label: 'Pending', icon: CircleDashed, tone: 'text-muted' },
  skipped: { label: 'Skipped', icon: CircleMinus, tone: 'text-muted' },
} as const;

function CheckRow({ check, head }: { check: Check; head: string | null }) {
  const [open, setOpen] = useState(false);
  const status = CHECK_STATUS[check.status];
  const current = !!head && check.sha === head;
  return (
    <li>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="focus-inset flex min-h-8 w-full items-center gap-2 px-4 py-1 text-left hover:bg-raised @max-[400px]:flex-wrap @max-[400px]:gap-y-0.5 @max-[400px]:py-2">
        {open ? <ChevronDown size={14} aria-hidden className="shrink-0 text-faint" /> : <ChevronRight size={14} aria-hidden className="shrink-0 text-faint" />}
        <status.icon size={14} aria-hidden className={cn('shrink-0', current ? status.tone : 'text-muted')} />
        <span className="w-14 shrink-0">{status.label}</span>
        <span className="min-w-0 flex-1 truncate font-medium @max-[400px]:order-last @max-[400px]:flex-[1_0_100%] @max-[400px]:pl-[22px]" title={check.name}>{check.name}</span>
        {current ? <Badge>{check.source === 'ci' ? 'CI' : 'Local'}</Badge> : <Stale>{head ? 'Older' : 'Unverified'}</Stale>}
        <span className="w-16 shrink-0 text-sm text-muted">{check.required ? 'Required' : 'Optional'}</span>
        <span className="w-14 shrink-0 text-right text-muted">{check.durationMs === null ? '—' : formatDuration(check.durationMs)}</span>
      </button>
      {open && (
        <div className="flex flex-col gap-2 px-10 pb-3">
          <DefList
            items={[
              ['Applies to', <Sha key="sha" sha={check.sha} head={head} />],
              ['Command', check.command ? <Mono>{check.command}</Mono> : null],
              ['Finished', <RelativeTime key="finished" iso={check.finishedAt} />],
              ['Details', check.url ? <ExternalLink url={check.url}>Open on GitHub</ExternalLink> : null],
            ]}
          />
          {check.outputTail ? <pre className="max-h-64 overflow-auto rounded-md bg-raised p-2 font-mono text-sm">{check.outputTail}</pre> : <p className="text-muted">No output was captured.</p>}
        </div>
      )}
    </li>
  );
}

export function Checks({ task, detail }: { task: Task; detail: TaskDetailData }) {
  const sorted = useMemo(() => {
    const rank = (check: Check) => check.sha !== task.headSha ? 10 : ({ failed: 0, pending: 2, skipped: 4, passed: 6 }[check.status] + Number(!check.required));
    return [...detail.checks].sort((a, b) => rank(a) - rank(b));
  }, [detail.checks, task.headSha]);
  if (!detail.checks.length) return <EmptyState title={isTerminal(task.state) ? 'No checks were recorded for this task.' : 'No validation evidence yet. Checks run before any review tokens are spent.'} />;
  const stale = detail.checks.some((c) => task.headSha && c.sha !== task.headSha);
  return (
    <div className="overflow-y-auto">
      {stale && (
        <p className="flex items-center gap-2 border-b border-line px-4 py-2 text-warning">
          <TriangleAlert size={14} aria-hidden className="shrink-0" />
          Some evidence is for an older commit than the head ({shortSha(task.headSha)}) and does not count.
        </p>
      )}
      <ul aria-label="Checks" className="@container divide-y divide-line border-b border-line">
        {sorted.map((c) => (
          <CheckRow key={c.id} check={c} head={task.headSha} />
        ))}
      </ul>
    </div>
  );
}

/* ───────────── Review ───────────── */

const VERDICT = {
  approve: { label: 'Approved', icon: CircleCheck, tone: 'text-success' },
  request_changes: { label: 'Changes requested', icon: MessageSquareWarning, tone: 'text-warning' },
  needs_human: { label: 'Needs a human decision', icon: CircleHelp, tone: 'text-warning' },
} as const;
const SEVERITY_TONE = { blocking: 'danger', major: 'warning', minor: 'neutral', nit: 'neutral' } as const;

function FindingItem({ finding }: { finding: Finding }) {
  return (
    <li className="flex flex-col gap-1 px-4 py-2.5">
      <div className="flex items-center gap-2">
        <Badge tone={SEVERITY_TONE[finding.severity]}>{finding.severity}</Badge>
        <span className="min-w-0 flex-1 font-medium">{finding.title}</span>
        {finding.status !== 'open' && <Badge>{finding.status}</Badge>}
      </div>
      {finding.file && <Mono className="break-all text-muted">{finding.line === null ? finding.file : `${finding.file}:${finding.line}`}</Mono>}
      <p className="whitespace-pre-wrap break-words">{finding.rationale}</p>
      {finding.suggestion && (
        <div>
          <span className="text-sm text-muted">Suggestion</span>
          <pre className="mt-0.5 overflow-x-auto whitespace-pre-wrap rounded-md bg-raised p-2 font-mono text-sm">{finding.suggestion}</pre>
        </div>
      )}
    </li>
  );
}

export function Review({ task, detail }: { task: Task; detail: TaskDetailData }) {
  const verdict = task.reviewVerdict ? VERDICT[task.reviewVerdict] : null;
  const current = isCurrentReview(task) && !detail.reviewStale;
  const blocking = detail.findings.filter((f) => f.severity === 'blocking');
  const optional = detail.findings.filter((f) => f.severity !== 'blocking');
  if (!verdict && !detail.findings.length) return <EmptyState title={isTerminal(task.state) ? 'No review was recorded for this task.' : 'Not reviewed yet. An independent agent reviews the diff after validation passes.'} />;
  return (
    <div className="overflow-y-auto pb-4">
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3">
        {verdict ? (
          <>
            {current ? <verdict.icon size={16} aria-hidden className={verdict.tone} /> : <TriangleAlert size={16} aria-hidden className="text-warning" />}
            <span className="font-semibold">{current ? verdict.label : `Previous review · ${verdict.label}`}</span>
            {!current && <span className="text-warning">No matching review for the current head</span>}
          </>
        ) : (
          <span className="text-muted">No verdict recorded</span>
        )}
        {task.reviewedSha && (
          <>
            <span className="text-muted">· reviewed at</span>
            <Sha sha={task.reviewedSha} head={task.headSha} />
          </>
        )}
      </div>
      {(
        [
          ['Blocking', blocking, 'No blocking findings.'],
          ['Optional', optional, 'No optional findings.'],
        ] as const
      ).map(([title, findings, empty]) => (
        <section key={title} aria-label={`${title} findings`}>
          <h3 className="px-4 pt-4 pb-1 font-semibold">
            {title} <span className="font-normal text-muted">{findings.length}</span>
          </h3>
          {findings.length ? <ul className="divide-y divide-line border-y border-line">{findings.map((f) => <FindingItem key={f.id} finding={f} />)}</ul> : <p className="px-4 text-muted">{empty}</p>}
        </section>
      ))}
    </div>
  );
}

/* ───────────── pane ───────────── */

function RunInspection({ run, kept, onClose }: { run: Run; kept: boolean; onClose: () => void }) {
  return (
    <div className="flex h-full flex-col gap-3 overflow-auto p-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-semibold">{runRole(run)} · {formatDateTime(run.startedAt)}</h3>
        <Button onClick={onClose}>Latest log</Button>
      </div>
      <Rows label="Selected run"><RunRow run={run} /></Rows>
      {run.sha && <Mono>{run.sha}</Mono>}
      {kept ? <KeptSteps key={run.id} run={run} fullOutput /> : <p className="text-muted">No saved output for this run.</p>}
    </div>
  );
}

/** The live and saved output panes share the same handoff rules in Tasks and the workspace. */
export function RunOutput({ detail, loading, runId, runningId, onLatest }: { detail: TaskDetailData; loading: boolean; runId?: string | null; runningId?: string; onLatest: () => void }) {
  const selected = runId ? detail.runs.find((run) => run.id === runId) : undefined;
  if (selected && selected.status !== 'running') return <RunInspection run={selected} kept={detail.runLogs.includes(selected.id)} onClose={onLatest} />;
  if (runId && runId !== runningId) {
    return loading ? <SkeletonRows rows={5} /> : <EmptyState title="This run is no longer available." action={<Button onClick={onLatest}>Latest log</Button>} />;
  }
  // Never mount the next agent's log with the previous REST response during a handoff.
  const currentTail = detail.runs.find((run) => run.status === 'running')?.id === runningId;
  if (!currentTail && loading) return <SkeletonRows rows={5} />;
  return <Logs key={runningId ?? 'latest'} taskId={detail.task.id} runningId={runningId} initial={currentTail ? detail.logTail : []} />;
}

interface DetailProps {
  id: string;
  query: QueryLike<TaskDetailData>;
  expanded: boolean;
  onToggleExpand: () => void;
  onClose: () => void;
  runId: string | null;
  runningId: string | undefined;
  onClearRun: () => void;
}

export function TaskDetail({ id, query, expanded, onToggleExpand, onClose, runId, runningId, onClearRun }: DetailProps) {
  const live = useTask(id);
  const search = useHashSearch();
  const params = new URLSearchParams(search);
  const from = params.getAll('via').at(-1);
  const origin = taskOrigin(params);
  const repoNames = useRepoNames();
  const actions = useTaskActions((ids) => ids.includes(id) && onClose());
  // until a tab is picked, a task CraftOps still works on itself opens on its chat
  const [picked, setTab] = useState<TabId | null>(null);
  const detail = query.data;
  const task = live ?? detail?.task ?? null;
  const wait = useTaskWait(task);

  const tabs = useMemo<ReadonlyArray<TabDef<TabId>>>(
    () => [
      { id: 'chat', label: 'Chat' },
      { id: 'summary', label: 'Summary' },
      { id: 'timeline', label: 'Timeline' },
      { id: 'logs', label: 'Logs' },
      { id: 'changes', label: 'Changes', count: detail?.changedFiles.length },
      { id: 'checks', label: 'Checks', count: detail?.checks.length },
      { id: 'review', label: 'Review', count: detail?.findings.filter((f) => f.status === 'open').length },
    ],
    [detail],
  );

  const chrome = (
    <span className="flex shrink-0 items-center">
      <IconButton label={expanded ? 'Show the task list' : 'Use the full width'} onClick={onToggleExpand} className="max-[1279px]:hidden">
        {expanded ? <Minimize2 size={15} aria-hidden /> : <Maximize2 size={15} aria-hidden />}
      </IconButton>
      <IconButton label="Close" keys="Esc" onClick={onClose}>
        <X size={15} aria-hidden />
      </IconButton>
    </span>
  );

  if (!task) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex h-11 shrink-0 items-center justify-end border-b border-line px-2">{chrome}</div>
        {query.error ? <ErrorState error={query.error} onRetry={query.reload} /> : <SkeletonRows rows={8} />}
      </div>
    );
  }

  const needsAttention = groupOf(task.state) === 'attention';
  const related = relatedTasks(task, detail);
  const tab = runId ? 'logs' : picked ?? (ownWork(task) && !isTerminal(task.state) ? 'chat' : 'summary');
  const changeTab = (next: TabId) => {
    if (runId) onClearRun();
    setTab(next);
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex max-h-[48%] shrink-0 flex-col gap-2 overflow-y-auto border-b border-line px-4 pt-2.5 pb-3">
        {(from || origin) && (
          <Link href={taskBackPath(search)} className="inline-flex min-w-0 shrink-0 items-center gap-1.5 self-start rounded-sm text-accent-text hover:underline">
            <ArrowLeft size={14} aria-hidden /> Back to {from ? <TaskLabel taskId={from} /> : origin?.label}
          </Link>
        )}
        <div className="flex items-start gap-2">
          <h2 className="min-w-0 flex-1 break-words text-md font-semibold">
            <span className="font-normal text-muted">{taskRef(task)}</span> {task.title}
          </h2>
          {chrome}
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted">
          <StatusBadge state={task.state} wait={wait} plan={!!task.planRequest} className="text-fg" />
          <span>{repoNames.get(task.repoId) ?? task.repoId}</span>
          <span>{KIND_LABELS[task.kind]}</span>
          {(from || !params.has('workspace')) && (
            <Link href={workspacePath({ task: id, run: runId })} className="inline-flex items-center gap-1 rounded-sm text-accent-text hover:underline">
              <Workflow size={14} aria-hidden /> Show in workspace
            </Link>
          )}
          <ExternalLink url={task.url}>{KIND_SOURCE[task.kind]} on GitHub</ExternalLink>
          {task.closesIssue !== null && repoNames.has(task.repoId) && <ExternalLink url={`https://github.com/${repoNames.get(task.repoId)}/issues/${task.closesIssue}`}>Closes issue #{task.closesIssue}</ExternalLink>}
          {task.prUrl && task.prUrl !== task.url && <ExternalLink url={task.prUrl}>Pull request #{task.prNumber}</ExternalLink>}
        </div>
        {task.stateReason && <p className={cn('break-words', needsAttention ? 'text-warning' : 'text-muted')}>{task.stateReason}</p>}
        {related?.title === 'Blocked by' && related.ids.map((blocker) => (
          <Link key={blocker} href={relatedTaskPath(blocker, id, search)} className="inline-flex min-w-0 shrink-0 items-center gap-1.5 self-start rounded-sm text-accent-text hover:underline">
            <GitBranch size={14} aria-hidden /> <span className="shrink-0 font-medium">Show blocker</span> <TaskLabel taskId={blocker} />
          </Link>
        ))}
        {task.state === 'ready_for_merge' && task.prUrl && (
          <div>
            {/* merging happens on GitHub: by the human, or by the server when the rules turn it on */}
            <Button variant="primary" icon={<ExternalIcon size={14} aria-hidden />} onClick={() => openLink(task.prUrl!)}>
              {isCurrentReview(task) && task.reviewVerdict === 'approve' && task.validatedSha === task.headSha ? 'Open on GitHub to merge' : 'Review on GitHub'}
            </Button>
          </div>
        )}
        <div role="group" aria-label="Task actions" className="flex flex-wrap items-center gap-2">
          <TaskActionButtons tasks={[task]} actions={actions} findings={detail?.findings} />
        </div>
        <ActionOutcomeLine outcome={actions.outcome} />
        {actions.dialog}
      </header>
      <Tabs tabs={tabs} value={tab} onChange={changeTab} className="flex-1">
        <DataState query={query} rows={8}>
          {(data) => (
            <>
              <TabPanel value="chat">
                <TaskChat task={task} detail={data} />
              </TabPanel>
              <TabPanel value="summary" className="flex flex-col">
                <Summary task={task} detail={data} />
              </TabPanel>
              <TabPanel value="timeline" className="flex flex-col">
                <Timeline detail={data} />
              </TabPanel>
              <TabPanel value="logs">
                <RunOutput detail={data} loading={query.loading} runId={runId} runningId={runningId} onLatest={() => changeTab('logs')} />
              </TabPanel>
              <TabPanel value="changes">
                <Changes detail={data} />
              </TabPanel>
              <TabPanel value="checks" className="flex flex-col">
                <Checks task={task} detail={data} />
              </TabPanel>
              <TabPanel value="review" className="flex flex-col">
                <Review task={task} detail={data} />
              </TabPanel>
            </>
          )}
        </DataState>
      </Tabs>
    </div>
  );
}
