import { AI_ROLES, type AgentRole, type Run } from '@craftops/contracts';
import { Ban, CircleCheck, CircleX, Clock, type LucideIcon } from 'lucide-react';
import { memo, useMemo } from 'react';
import { Link } from 'wouter';
import { navigate, taskPath } from '../app/router';
import { SnapshotGate } from '../app/Shell';
import { useRuns, useServer } from '../app/store';
import { TaskLabel } from '../app/TaskLabel';
import { formatDuration } from '../lib/format';
import { Badge, Button, cn, Elapsed, EmptyState, Mono, Money, RelativeTime, Row, Rows, Section, StatusBadge, Tokens, VirtualTable, type Column } from '../ui';

const ROLE_LABEL: Record<AgentRole, string> = { triage: 'Triage', implement: 'Implement', review: 'Review', validate: 'Validate' };
// validation runs no model: it is the repository's own build and test commands
const modelOf = (run: Run) => (run.provider === 'none' ? 'deterministic' : `${run.provider}${run.model ? ` / ${run.model}` : ''}`);
const isAi = (run: Run) => (AI_ROLES as readonly AgentRole[]).includes(run.role);

const TaskLink = ({ taskId }: { taskId: string }) => (
  <Link href={taskPath(taskId)} onClick={(e) => e.stopPropagation()} className="flex min-w-0 rounded-sm hover:underline">
    <TaskLabel taskId={taskId} />
  </Link>
);

/* ───────────── running now ───────────── */

const RunningRow = memo(function RunningRow({ slot, run }: { slot: string; run: Run }) {
  return (
    <li className="flex items-start gap-3 py-2">
      <span className="w-24 shrink-0 text-muted">{slot}</span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex min-w-0 items-center gap-3">
          <Badge>{ROLE_LABEL[run.role]}</Badge>
          <Mono className="shrink-0 text-muted max-[1100px]:hidden">{modelOf(run)}</Mono>
          <TaskLink taskId={run.taskId} />
          <span className="flex-1" />
          <StatusBadge state={run.stage} className="shrink-0" />
          <span className="w-20 shrink-0 text-right" title="Elapsed">
            <Elapsed since={run.startedAt} />
          </span>
          <span className="w-16 shrink-0 text-right">
            <Money value={run.usage.costUsd} estimated={run.usage.estimated} />
          </span>
        </div>
        <div className="flex min-w-0 items-start gap-3 text-sm text-muted">
          {/* wraps instead of truncating: a title tooltip cannot be opened from the keyboard */}
          <span className="min-w-0 flex-1 break-words">{run.lastActivity ?? 'No activity reported yet'}</span>
          <span className="shrink-0">
            heartbeat <RelativeTime iso={run.heartbeatAt} />
          </span>
          <span className="shrink-0">
            <Tokens value={run.usage.inputTokens} /> in · <Tokens value={run.usage.outputTokens} /> out
          </span>
        </div>
      </div>
    </li>
  );
});

/* ───────────── recent runs ───────────── */

const RUN_STATUS: Record<Exclude<Run['status'], 'running'>, { label: string; icon: LucideIcon; tone: string }> = {
  succeeded: { label: 'Succeeded', icon: CircleCheck, tone: 'text-success' },
  failed: { label: 'Failed', icon: CircleX, tone: 'text-danger' },
  timeout: { label: 'Timed out', icon: Clock, tone: 'text-warning' },
  cancelled: { label: 'Cancelled', icon: Ban, tone: 'text-muted' },
};

type FinishedRun = Run & { status: Exclude<Run['status'], 'running'> };

const RECENT_COLUMNS: ReadonlyArray<Column<FinishedRun>> = [
  {
    id: 'status',
    header: 'Result',
    className: 'w-28 shrink-0',
    cell: (r) => {
      const s = RUN_STATUS[r.status];
      return (
        <>
          <s.icon size={14} aria-hidden className={cn('shrink-0', s.tone)} />
          <span className="truncate">{s.label}</span>
        </>
      );
    },
  },
  { id: 'role', header: 'Role', className: 'w-20 shrink-0', cell: (r) => ROLE_LABEL[r.role] },
  { id: 'model', header: 'Model', className: 'w-44 shrink-0 text-muted max-[1280px]:hidden', cell: (r) => <Mono className="truncate">{modelOf(r)}</Mono> },
  // the row itself opens the task (click or Enter), so the grid stays one tab stop
  { id: 'task', header: 'Task', className: 'flex-[3]', cell: (r) => <TaskLabel taskId={r.taskId} /> },
  {
    id: 'failure',
    header: 'Why',
    className: 'flex-[2]',
    // a failed run always says why, in the list
    cell: (r) =>
      r.failureClass || r.failureDetail ? (
        <>
          {r.failureClass && <Badge tone={r.status === 'cancelled' ? 'neutral' : 'danger'}>{r.failureClass.replaceAll('_', ' ')}</Badge>}
          <span className="truncate" title={r.failureDetail ?? undefined}>
            {r.failureDetail}
          </span>
        </>
      ) : (
        <span className="text-muted">{r.status === 'succeeded' ? '—' : 'No reason was recorded'}</span>
      ),
  },
  { id: 'duration', header: 'Duration', className: 'w-20 shrink-0 justify-end text-muted', cell: (r) => formatDuration(Date.parse(r.endedAt ?? r.heartbeatAt) - Date.parse(r.startedAt)) },
  { id: 'cost', header: 'Cost', className: 'w-16 shrink-0 justify-end', cell: (r) => <Money value={r.usage.costUsd} estimated={r.usage.estimated} /> },
  { id: 'ended', header: 'Ended', className: 'w-20 shrink-0 justify-end text-muted max-[1180px]:hidden', cell: (r) => <RelativeTime iso={r.endedAt} /> },
];

const runKey = (r: Run) => r.id;
const openRunTask = (r: Run) => navigate(taskPath(r.taskId));

function AgentsBody() {
  const server = useServer();
  const runs = useRuns();

  const { ai, validation, finished } = useMemo(() => {
    const running = runs.filter((r) => r.status === 'running');
    return {
      ai: running.filter(isAi),
      validation: running.filter((r) => !isAi(r)),
      // newest first
      finished: runs.filter((r): r is FinishedRun => r.status !== 'running').sort((a, b) => Date.parse(b.endedAt ?? b.heartbeatAt) - Date.parse(a.endedAt ?? a.heartbeatAt)),
    };
  }, [runs]);

  if (!server) return null;
  const { slots } = server;
  // every configured slot gets a row; more runs than slots (limit just lowered) are still all shown
  const slotCount = Math.max(slots.aiLimit, ai.length);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex max-h-[60%] shrink-0 flex-col gap-6 overflow-y-auto border-b border-line px-4 py-4">
        <Section
          title="Running now"
          aside={
            <>
              {/* the slot rows below and the top bar already show the counts; only the limits and where to change them are new here */}
              <span className="min-w-0 truncate">
                {server.paused && 'Automation is paused — no new runs will start · '}
                Limits: {slots.aiLimit} AI {slots.aiLimit === 1 ? 'agent' : 'agents'}, {slots.validationLimit} validation {slots.validationLimit === 1 ? 'job' : 'jobs'}
              </span>
              <Link href="/rules" className="shrink-0 rounded-sm hover:text-fg hover:underline">
                Change in Rules
              </Link>
            </>
          }
        >
          <Rows label="Agent slots">
            {Array.from({ length: slotCount }, (_, i) => {
              const run = ai[i];
              return run ? (
                <RunningRow key={run.id} slot={`Slot ${i + 1}`} run={run} />
              ) : (
                <Row key={`idle-${i}`}>
                  <span className="w-24 shrink-0 text-muted">Slot {i + 1}</span>
                  <span className="text-muted">Idle</span>
                </Row>
              );
            })}
            {validation.map((run) => (
              <RunningRow key={run.id} slot="Validation" run={run} />
            ))}
          </Rows>
        </Section>
      </div>
      <h2 className="shrink-0 px-4 pt-4 pb-1 font-semibold">Recent runs</h2>
      {finished.length === 0 ? (
        <EmptyState title="No agent run has finished yet." action={<Button onClick={() => navigate('/tasks')}>View tasks</Button>} />
      ) : (
        <VirtualTable rows={finished} columns={RECENT_COLUMNS} getKey={runKey} label="Recent runs" scrollKey="agents-recent" primary onOpen={openRunTask} onRowClick={openRunTask} />
      )}
    </div>
  );
}

export const Agents = memo(function Agents() {
  return (
    <SnapshotGate>
      <AgentsBody />
    </SnapshotGate>
  );
});
