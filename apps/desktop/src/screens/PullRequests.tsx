import type { Task } from '@craftops/contracts';
import { CircleCheck, CircleDashed, CircleHelp, MessageSquareWarning, Minus, TriangleAlert } from 'lucide-react';
import { memo, useMemo, useState } from 'react';
import { navigate, taskPath } from '../app/router';
import { SnapshotGate } from '../app/Shell';
import { useRepoNames, useTasks } from '../app/store';
import { shortSha } from '../lib/format';
import { groupOf } from '../lib/tasks';
import { Badge, Button, cn, EmptyState, ExternalLink, Mono, RelativeTime, StatusBadge, TabPanel, Tabs, VirtualTable, type Column, type TabDef } from '../ui';

type Segment = 'new' | 'awaiting' | 'changes' | 'ready';

const SEGMENTS: ReadonlyArray<{ id: Segment; label: string; empty: string }> = [
  { id: 'new', label: 'New', empty: 'No pull requests are waiting for a first review.' },
  { id: 'awaiting', label: 'Awaiting review', empty: 'No pull requests are in validation, CI or review.' },
  { id: 'changes', label: 'Changes requested', empty: 'No pull requests are waiting on their author.' },
  { id: 'ready', label: 'Ready for merge', empty: 'Nothing is ready for merge review yet.' },
];

const isCommunity = (t: Task) => t.contributorOwned || t.kind === 'pr_review';
const moved = (sha: string | null, head: string | null) => !!sha && !!head && sha !== head;

/** Merged, closed and cancelled work needs nothing further, so it is in no segment. */
function segmentOf(t: Task): Segment | null {
  if (t.state === 'ready_for_merge') return 'ready';
  if (t.state === 'changes_requested') return 'changes';
  const group = groupOf(t.state);
  if (group === 'done') return null;
  if (group === 'review') return 'awaiting';
  // parked or in-flight work: "new" until a review verdict exists for it
  return t.reviewedSha ? 'awaiting' : 'new';
}

/* ───────────── cells ───────────── */

/** The snapshot carries no per-check results, only the commit the stored evidence applies to. */
const ChecksCell = memo(function ChecksCell({ task }: { task: Task }) {
  if (!task.validatedSha)
    return (
      <span className="flex min-w-0 items-center gap-1.5 text-muted">
        <CircleDashed size={14} aria-hidden className="shrink-0" />
        <span className="truncate">Not validated</span>
      </span>
    );
  if (moved(task.validatedSha, task.headSha)) {
    const text = `Stale — validated ${shortSha(task.validatedSha)}, head ${shortSha(task.headSha)}`;
    return (
      <span title={text} className="flex min-w-0 items-center gap-1.5">
        <TriangleAlert size={14} aria-hidden className="shrink-0 text-warning" />
        <span className="truncate">{text}</span>
      </span>
    );
  }
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <CircleCheck size={14} aria-hidden className="shrink-0 text-success" />
      <span className="truncate">
        Validated at <Mono>{shortSha(task.validatedSha)}</Mono>
      </span>
    </span>
  );
});

const VERDICT = {
  approve: { label: 'Approved', icon: CircleCheck, tone: 'text-success' },
  request_changes: { label: 'Changes requested', icon: MessageSquareWarning, tone: 'text-warning' },
  needs_human: { label: 'Needs a human', icon: CircleHelp, tone: 'text-info' },
} as const;

const ReviewCell = memo(function ReviewCell({ task }: { task: Task }) {
  const verdict = task.reviewVerdict && VERDICT[task.reviewVerdict];
  if (!verdict)
    return (
      <span className="flex min-w-0 items-center gap-1.5 text-muted">
        <Minus size={14} aria-hidden className="shrink-0" />
        <span className="truncate">Not reviewed</span>
      </span>
    );
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <verdict.icon size={14} aria-hidden className={cn('shrink-0', verdict.tone)} />
      <span className="truncate">{verdict.label}</span>
      {moved(task.reviewedSha, task.headSha) && (
        <span title={`The review applies to ${shortSha(task.reviewedSha)}; the head is now ${shortSha(task.headSha)}`}>
          <Badge tone="warning">
            <TriangleAlert size={12} aria-hidden />
            Stale
          </Badge>
        </span>
      )}
    </span>
  );
});

function columnsFor(segment: Segment, repoNames: ReadonlyMap<string, string>): Array<Column<Task>> {
  const ready = segment === 'ready';
  return [
    // "Ready for merge review" is the longest status label and the only one in that segment
    { id: 'status', header: 'Status', className: cn('shrink-0', ready ? 'w-44' : 'w-36'), cell: (t) => <StatusBadge state={t.state} /> },
    {
      id: 'title',
      header: 'Pull request',
      className: 'min-w-48 flex-[4]',
      cell: (t) => (
        <>
          <span className="shrink-0 text-muted">#{t.prNumber ?? t.number}</span>
          <span className="truncate" title={t.title}>
            {t.title}
          </span>
          {isCommunity(t) && <Badge tone="info">Community</Badge>}
        </>
      ),
    },
    { id: 'repo', header: 'Repository', className: 'w-36 shrink-0 text-muted max-[1440px]:hidden', cell: (t) => <span className="truncate">{repoNames.get(t.repoId) ?? t.repoId}</span> },
    { id: 'author', header: 'Author', className: 'w-24 shrink-0 text-muted max-[1700px]:hidden', cell: (t) => <span className="truncate">{t.author}</span> },
    { id: 'checks', header: 'Checks', className: 'w-40 shrink-0', cell: (t) => <ChecksCell task={t} /> },
    { id: 'review', header: 'Review', className: 'w-36 shrink-0', cell: (t) => <ReviewCell task={t} /> },
    { id: 'head', header: 'Head', className: 'w-16 shrink-0 text-muted max-[1700px]:hidden', cell: (t) => <Mono>{shortSha(t.headSha)}</Mono> },
    {
      id: 'cause',
      header: 'Cause',
      className: 'flex-[2] text-muted max-[1100px]:hidden',
      cell: (t) => (
        <span className="truncate" title={t.stateReason ?? undefined}>
          {t.stateReason ?? '—'}
        </span>
      ),
    },
    { id: 'updated', header: 'Updated', className: 'w-16 shrink-0 text-muted max-[1440px]:hidden', cell: (t) => <RelativeTime iso={t.updatedAt} /> },
    {
      id: 'open',
      header: <span className="sr-only">GitHub</span>,
      className: cn('shrink-0 justify-end', ready ? 'w-48' : 'w-32'),
      // merging happens on GitHub, by a human: this app only links there
      cell: (t) => <ExternalLink url={t.prUrl ?? t.url}>{ready ? 'Open on GitHub to merge' : 'Open on GitHub'}</ExternalLink>,
    },
  ];
}

const getKey = (t: Task) => t.id;
const openTask = (t: Task) => navigate(taskPath(t.id));

function PullRequestList() {
  const tasks = useTasks();
  const repoNames = useRepoNames();

  const bySegment = useMemo(() => {
    const groups: Record<Segment, Task[]> = { new: [], awaiting: [], changes: [], ready: [] };
    for (const t of tasks) {
      if (t.kind !== 'pr_review' && t.prNumber === null) continue;
      const segment = segmentOf(t);
      if (segment) groups[segment].push(t);
    }
    // community pull requests first, then priority, then the most recently updated
    for (const list of Object.values(groups)) list.sort((a, b) => Number(isCommunity(b)) - Number(isCommunity(a)) || a.priority - b.priority || Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    return groups;
  }, [tasks]);

  // open on the first segment that has something in it
  const [segment, setSegment] = useState<Segment>(() => SEGMENTS.find((s) => bySegment[s.id].length)?.id ?? 'new');
  const tabs = useMemo<Array<TabDef<Segment>>>(() => SEGMENTS.map((s) => ({ id: s.id, label: s.label, count: bySegment[s.id].length })), [bySegment]);
  const columns = useMemo(() => columnsFor(segment, repoNames), [segment, repoNames]);
  const rows = bySegment[segment];

  return (
    <Tabs tabs={tabs} value={segment} onChange={setSegment} className="flex-1">
      {SEGMENTS.map((s) => (
        <TabPanel key={s.id} value={s.id} className="flex flex-col">
          {rows.length === 0 ? (
            <EmptyState title={s.empty} action={<Button onClick={() => navigate('/tasks')}>View all tasks</Button>} />
          ) : (
            <VirtualTable rows={rows} columns={columns} getKey={getKey} label={`${s.label} pull requests`} scrollKey={`pull-requests-${s.id}`} primary onOpen={openTask} onRowClick={openTask} />
          )}
        </TabPanel>
      ))}
    </Tabs>
  );
}

export const PullRequests = memo(function PullRequests() {
  return (
    <SnapshotGate>
      <PullRequestList />
    </SnapshotGate>
  );
});
