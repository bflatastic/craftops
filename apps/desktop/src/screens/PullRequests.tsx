import { dailyMergeGoal, dailyMerges, MERGE_RANGES, mergedCountsByRepo, mergedEarly, openedAtOf, type MergeRange, type Task } from '@craftops/contracts';
import { CircleCheck, CircleDashed, CircleHelp, ExternalLink as ExternalIcon, GitMerge, MessageSquareWarning, Minus, PanelRight, TriangleAlert } from 'lucide-react';
import { memo, useCallback, useMemo, useRef, useState } from 'react';
import { navigate, prTaskPath, useHashSearch } from '../app/router';
import { SnapshotGate } from '../app/Shell';
import { useConnection, useQuery, useRealtime, useRepoNames, useRepos, useTasks } from '../app/store';
import { shortSha, useNow } from '../lib/format';
import { wordMatcher } from '../lib/fuzzy';
import { fullText, isCurrentReview, needsYou, searchText, segmentOf, type PullRequestSegment as Segment } from '../lib/tasks';
import { Badge, Button, cn, DataState, EmptyState, IconButton, Meter, Mono, openLink, RelativeTime, RowContextMenu, SearchInput, Select, StatusBadge, TabPanel, Tabs, VirtualTable, type Column, type MenuItemDef, type TabDef, type VirtualListHandle } from '../ui';
import { githubUrl, PullRequestInspector } from './PullRequestInspector';

const SEGMENTS: ReadonlyArray<{ id: Segment; label: string; empty: string }> = [
  { id: 'attention', label: 'Needs me', empty: 'No pull requests are ready for merge, blocked or failed.' },
  { id: 'new', label: 'New', empty: 'No pull requests are waiting for a first review.' },
  { id: 'awaiting', label: 'Awaiting review', empty: 'No pull requests are in validation, CI or review.' },
  { id: 'changes', label: 'Changes requested', empty: 'No pull requests are waiting on their author.' },
  { id: 'ready', label: 'Ready for merge', empty: 'Nothing is ready for merge review yet.' },
  { id: 'merged', label: 'Merged', empty: 'CraftOps hasn’t recorded any merges yet.' },
];

const SOURCES = [
  { value: '', label: 'All' },
  { value: 'community', label: 'Community' },
  { value: 'yours', label: 'Yours' },
  { value: 'craftops', label: 'CraftOps' },
] as const;

const sourceOf = (task: Task) => task.contributorOwned ? 'community' : task.kind === 'pr_review' ? 'yours' : 'craftops';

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
  if (task.validatedSha !== task.headSha) {
    const text = task.headSha ? `Stale — validated ${shortSha(task.validatedSha)}, head ${shortSha(task.headSha)}` : 'Unknown head';
    return (
      <span title={text} className="flex min-w-0 items-center gap-1.5">
        <TriangleAlert size={14} aria-hidden className="shrink-0 text-warning" />
        <span className="truncate">{text}</span>
      </span>
    );
  }
  return (
    <span className="truncate">
      Evidence at <Mono>{shortSha(task.validatedSha)}</Mono>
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
  if (!isCurrentReview(task))
    return (
      <Badge tone="warning">
        <TriangleAlert size={12} aria-hidden />
        {task.reviewedSha && task.headSha ? 'Stale review' : 'Unverified review'}
      </Badge>
    );
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <verdict.icon size={14} aria-hidden className={cn('shrink-0', verdict.tone)} />
      <span className="truncate">{verdict.label}</span>
    </span>
  );
});

const STATUS_COLUMN: Column<Task> = { id: 'status', header: 'Status', className: 'w-36 shrink-0', cell: (t) => <StatusBadge state={t.state} /> };

function columnsFor(segment: Segment, repoNames: ReadonlyMap<string, string>): Array<Column<Task>> {
  const merged = segment === 'merged';
  return [
    // "Changes requested" and "Ready for merge" hold one state each: the tab already says it, so the title gets the width
    ...(segment === 'new' || segment === 'awaiting' || segment === 'attention' ? [STATUS_COLUMN] : []),
    {
      id: 'title',
      header: 'Pull request',
      className: 'min-w-48 flex-[4]',
      cell: (t) => (
        <>
          {merged && <GitMerge size={14} className="shrink-0 text-accent-text" aria-hidden />}
          <span className="shrink-0 text-muted">#{t.prNumber ?? t.number}</span>
          <span className="truncate" title={t.title}>
            {t.title}
          </span>
          {merged && mergedEarly(t) && <Badge tone="info">Before ready</Badge>}
          {/* a reviewed pull request is someone else's or the operator's own; what CraftOps opened itself needs no badge */}
          {t.contributorOwned ? <Badge tone="info">Community</Badge> : t.kind === 'pr_review' && <Badge>Yours</Badge>}
        </>
      ),
    },
    { id: 'repo', header: 'Repository', className: cn('w-36 shrink-0 text-muted', merged ? '@max-xl:hidden' : '@max-6xl:hidden'), cell: (t) => <span className="truncate">{repoNames.get(t.repoId) ?? t.repoId}</span> },
    { id: 'author', header: 'Author', className: cn('w-24 shrink-0 text-muted', merged ? '@max-3xl:hidden' : '@max-7xl:hidden'), cell: (t) => <span className="truncate">{t.author}</span> },
    // Archived checks and review details are available in the inspector.
    ...(merged
      ? [{ id: 'finished', header: 'Merged', className: 'w-20 shrink-0 text-muted', cell: (t: Task) => <RelativeTime iso={t.finishedAt} /> }]
      : [
          { id: 'checks', header: 'Checks', className: 'w-40 shrink-0 @max-3xl:hidden', cell: (t: Task) => <ChecksCell task={t} /> },
          { id: 'review', header: 'Review', className: 'w-36 shrink-0 @max-2xl:hidden', cell: (t: Task) => <ReviewCell task={t} /> },
          { id: 'head', header: 'Head', className: 'w-16 shrink-0 text-muted @max-7xl:hidden', cell: (t: Task) => <Mono>{shortSha(t.headSha)}</Mono> },
          { id: 'cause', header: 'Cause', className: 'flex-[2] text-muted @max-4xl:hidden', cell: (t: Task) => <span className="truncate" title={t.stateReason ?? undefined}>{t.stateReason ?? '—'}</span> },
          // how long the pull request has been open on GitHub. What CraftOps opened itself is as old as its last update.
          { id: 'opened', header: 'Opened', className: 'w-20 shrink-0 text-muted @max-4xl:hidden', cell: (t: Task) => <RelativeTime iso={t.kind === 'pr_review' ? openedAtOf(t) : null} /> },
          { id: 'updated', header: 'Updated', className: 'w-16 shrink-0 text-muted @max-6xl:hidden', cell: (t: Task) => <RelativeTime iso={t.updatedAt} /> },
        ]),
    {
      id: 'open',
      header: <span className="sr-only">GitHub</span>,
      className: 'w-7 shrink-0',
      // a pointer shortcut, not a tab stop: the keyboard reaches the same action through the row's menu
      cell: (t) => (
        <IconButton
          label="Open on GitHub"
          tabIndex={-1}
          onClick={(e) => {
            e.stopPropagation();
            void openLink(githubUrl(t, repoNames.get(t.repoId)));
          }}
        >
          <ExternalIcon size={14} aria-hidden />
        </IconButton>
      ),
    },
  ];
}

const getKey = (t: Task) => t.id;
const byNeed = (a: Task, b: Task) =>
  Number(b.state === 'ready_for_merge') - Number(a.state === 'ready_for_merge') ||
  Number(b.contributorOwned) - Number(a.contributorOwned) ||
  a.priority - b.priority ||
  Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
const prText = (t: Task) => fullText(t, `#${t.prNumber ?? t.number}`);
const EMPTY_FILTERS = { q: '', repo: '', source: '', early: '' };

function MergeChart({ rows, now }: { rows: Task[]; now: number }) {
  const [range, setRange] = useState<MergeRange>(7);
  const { days, peak, summary, ticks } = useMemo(() => dailyMerges(rows, range), [rows, range, now]);
  return (
    <figure className="m-0 flex flex-col gap-1 text-sm text-muted tabular-nums">
      <figcaption className="flex flex-wrap items-center gap-x-3">
        <strong className="font-medium text-fg">Daily merges</strong>
        <span>{summary}</span>
        <div role="group" aria-label="Merge history range" className="ml-auto flex gap-1">
          {MERGE_RANGES.map(({ id, label }) => (
            <Button key={id} variant="ghost" aria-pressed={range === id} onClick={() => setRange(id)}
              className={cn(range === id && 'bg-accent-subtle text-accent-text!')}>{label}</Button>
          ))}
        </div>
      </figcaption>
      <div className="flex border-b border-line-strong" role="img" aria-label={days.map(d => `${d.date}: ${d.count}`).join(', ')}>
        {days.map(day => (
          <div key={day.start} title={`${day.date} · ${day.count} merged`} className="flex h-20 min-w-0 flex-1 flex-col items-center justify-end gap-0.5 hover:bg-active">
            <span className={cn('text-xs', range === 30 && '@max-3xl:sr-only')}>{day.count}</span>
            <div className="w-2/3 max-w-12 rounded-t-sm bg-accent" style={{ height: day.count ? Math.max(2, 56 * day.count / peak) : 0 }} />
          </div>
        ))}
      </div>
      {range === 7
        ? <div className="flex">{days.map(day => <span key={day.start} className="flex-1 text-center">{day.weekday}</span>)}</div>
        : <div className="flex justify-between">{ticks.map(date => <span key={date}>{date}</span>)}</div>}
    </figure>
  );
}

/** Counts use the current search and source across repos, so switching repo is always one click. */
function MergeStats({ archive, matches, selected, visible, repo, early, onRepo, onEarly }: {
  archive: Task[] | null; matches: Task[]; selected: Task[]; visible: Task[]; repo: string; early: boolean; onRepo: (id: string) => void; onEarly: () => void;
}) {
  const names = useRepoNames();
  const repos = useRepos();
  const now = useNow(60_000);
  const live = useConnection() === 'live';
  // The shared minute clock expires old merges. New results use the exact time, including the current minute.
  const goal = useMemo(() => dailyMergeGoal(live ? archive : null), [archive, live, now]);
  const counts = useMemo(() => {
    const totals = mergedCountsByRepo(matches, repos);
    if (repo && !totals.has(repo)) totals.set(repo, 0);
    return [...totals].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [matches, repo, repos]);
  const { today, week, beforeReady } = useMemo(() => {
    const midnight = new Date(now).setHours(0, 0, 0, 0);
    const weekStart = now - 7 * 86_400_000;
    let today = 0, week = 0, beforeReady = 0;
    for (const task of selected) {
      if (mergedEarly(task)) beforeReady++;
      if (!task.finishedAt) continue;
      const finished = Date.parse(task.finishedAt);
      if (finished >= midnight) today++;
      if (finished >= weekStart) week++;
    }
    return { today, week, beforeReady };
  }, [now, selected]);
  return (
    <section aria-label="Merge statistics" className="flex max-h-[45vh] shrink-0 flex-col gap-1.5 overflow-y-auto border-b border-line px-4 py-2.5 [&>*]:shrink-0">
      {goal && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted tabular-nums" title="Based on when CraftOps recorded each PR merge">
          <span>{goal.label}</span>
          <strong className="font-medium text-fg">{goal.progress}</strong>
          <div className="min-w-16 max-w-48 flex-1">
            <Meter label={`Merge goal · ${goal.label}`} text={goal.progress} value={goal.count} max={goal.target} budget={false} />
          </div>
          <span className={goal.remaining ? 'text-accent-text' : 'text-success'}>{goal.detail}</span>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted tabular-nums">
        <h2 className="flex items-center gap-2 text-md font-semibold text-fg">
          <GitMerge size={16} className="text-accent-text" aria-hidden />{selected.length} merged
        </h2>
        <span><strong className="font-medium text-fg">{today}</strong> today</span>
        <span><strong className="font-medium text-fg">{week}</strong> in the last 7 days</span>
        {(beforeReady > 0 || early) && (
          <Button variant="ghost" aria-pressed={early} onClick={onEarly}
            title="Only show PRs merged before CraftOps marked them ready"
            className={cn('ml-auto text-sm', early && 'bg-accent-subtle text-accent-text!')}>
            {beforeReady} before ready
          </Button>
        )}
      </div>
      <div role="group" aria-label="Merges by repository" className="-mx-1 flex flex-wrap items-center gap-1 overflow-y-auto max-h-24">
        {([['', matches.length], ...counts] as const).map(([id, count]) => {
          const label = id ? names.get(id) ?? id : 'All repositories';
          return (
            <Button key={id} variant="ghost" className={cn('max-w-full gap-2', repo === id && 'bg-active text-fg!')}
              aria-label={`${label} ${count}`} aria-pressed={repo === id} onClick={() => onRepo(id)}>
              <span className="truncate">{label}</span>
              <span className={cn('tabular-nums', repo === id ? 'text-accent-text' : 'text-muted')}>{count}</span>
            </Button>
          );
        })}
      </div>
      {archive && <MergeChart rows={visible} now={now} />}
    </section>
  );
}

function PullRequestList() {
  const tasks = useTasks();
  const repoNames = useRepoNames();
  const params = new URLSearchParams(useHashSearch());
  const q = params.get('q') ?? '';
  const repo = params.get('repo') ?? '';
  const source = SOURCES.find((s) => s.value === params.get('source'))?.value ?? '';
  const early = params.get('segment') === 'merged' && params.get('early') === '1';
  const filtered = !!(q || repo || source || early);
  const revision = useRealtime((s) => s.mergeHistoryRevision);
  const history = useQuery((api) => api.mergedPullRequests(), [revision]);
  const repositories = useMemo(() => {
    const options = Array.from(repoNames, ([value, label]) => ({ value, label }));
    if (repo && !repoNames.has(repo)) options.push({ value: repo, label: repo });
    return [{ value: '', label: 'All' }, ...options.sort((a, b) => a.label.localeCompare(b.label))];
  }, [repoNames, repo]);

  const accepts = useMemo(() => {
    const matches = wordMatcher(q);
    return (t: Task) => (!source || source === sourceOf(t)) &&
      (!q || matches(`${searchText(t, repoNames)} @${t.author} ${t.branch ?? ''} ${t.headSha ?? ''}`));
  }, [q, source, repoNames]);
  // The snapshot only includes the latest 200 finished tasks. Use the full archive even for the tab badge.
  const matches = useMemo(() => history.data?.filter(accepts) ?? [], [history.data, accepts]);
  const selectedRepo = useMemo(() => repo ? matches.filter((t) => t.repoId === repo) : matches, [matches, repo]);
  const merged = useMemo(() => early ? selectedRepo.filter(mergedEarly) : selectedRepo, [selectedRepo, early]);
  const bySegment = useMemo(() => {
    const groups: Record<Segment, Task[]> = { attention: [], new: [], awaiting: [], changes: [], ready: [], merged };
    for (const t of tasks) {
      const segment = segmentOf(t);
      if (!segment || segment === 'merged' || (repo && repo !== t.repoId) || !accepts(t)) continue;
      groups[segment].push(t);
      if (needsYou(t)) groups.attention.push(t);
    }
    return groups;
  }, [tasks, merged, repo, accepts]);

  // The sidebar badge counts ready PRs. An explicit queue stays selected even when it empties.
  const [initial] = useState<Segment | undefined>(() => bySegment.ready.length ? 'ready' : SEGMENTS.find((s) => bySegment[s.id].length)?.id);
  const segment = SEGMENTS.find((s) => s.id === params.get('segment'))?.id ?? initial ?? (merged.length ? 'merged' : 'new');
  const tabs = useMemo<Array<TabDef<Segment>>>(() => SEGMENTS.map((s) => ({ id: s.id, label: s.label, count: bySegment[s.id].length })), [bySegment]);
  const columns = useMemo(() => columnsFor(segment, repoNames), [segment, repoNames]);
  const rows = useMemo(() => segment === 'merged' ? merged : bySegment[segment].toSorted(byNeed), [bySegment, segment, merged]);
  const selected = params.get('inspect');
  const index = selected ? rows.findIndex((t) => t.id === selected) : -1;
  const list = useRef<VirtualListHandle>(null);
  const pane = useRef<HTMLDivElement>(null);

  // A change of filters drops the inspection. Stepping through the queue keeps one history entry.
  const update = useCallback((patch: Partial<typeof EMPTY_FILTERS> & { segment?: Segment; inspect?: string }) => {
    const next = new URLSearchParams();
    for (const [key, value] of Object.entries({ segment, q, repo, source, early: early ? '1' : '', ...patch })) if (value) next.set(key, value);
    if (next.get('segment') !== 'merged') next.delete('early');
    navigate(`/pull-requests?${next}`, { replace: true });
  }, [segment, q, repo, source, early]);
  const inspect = useCallback((task: Task) => update({ inspect: task.id }), [update]);
  const move = (next: number) => {
    const target = rows[next];
    if (!target) return;
    inspect(target);
    list.current?.scrollToIndex(next);
  };
  const close = () => {
    update({});
    // The grid is hidden on smaller windows until the pane closes.
    requestAnimationFrame(() => pane.current?.querySelector<HTMLElement>('[data-primary-list]')?.focus({ preventScroll: true }));
  };

  const [menuId, setMenuId] = useState<string | null>(null);
  const menuTask = menuId ? rows.find((t) => t.id === menuId) : undefined;
  const menuItems: MenuItemDef[] = menuTask
    ? [
        { id: 'inspect', label: `Inspect #${menuTask.prNumber ?? menuTask.number}`, icon: <PanelRight size={14} aria-hidden />, onSelect: () => inspect(menuTask) },
        { id: 'task', label: 'Open task', onSelect: () => navigate(prTaskPath(menuTask.id, params.toString())) },
        { id: 'github', label: 'Open on GitHub', icon: <ExternalIcon size={14} aria-hidden />, onSelect: () => void openLink(githubUrl(menuTask, repoNames.get(menuTask.repoId))) },
      ]
    : [];

  const active = SEGMENTS.find((s) => s.id === segment)!;
  const grid = rows.length === 0 ? (
    <EmptyState title={filtered ? 'No pull requests match these filters in this tab.' : active.empty}
      action={!filtered && <Button onClick={() => navigate('/tasks')}>View all tasks</Button>} />
  ) : (
    <RowContextMenu items={menuItems} onTarget={setMenuId}>
      <VirtualTable rows={rows} columns={columns} getKey={getKey} label={`${active.label} pull requests`}
        scrollKey={`pull-requests-${segment}`} handleRef={list} primary openKey={selected} initialKey={selected}
        onOpen={inspect} onRowClick={inspect} activeDetail={prText} />
    </RowContextMenu>
  );
  return (
    <div className="flex min-h-0 flex-1">
      <div ref={pane} className={cn('@container flex min-w-0 flex-1 flex-col', index >= 0 && 'max-[1279px]:hidden')}>
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-4 py-2">
          <SearchInput label="Search pull requests" className="min-w-40 flex-1" value={q} onChange={(q) => update({ q })} />
          <Select inline searchable label="Repo" className="max-w-52" value={repo} options={repositories} onChange={(repo) => update({ repo })} />
          <Select inline label="Source" value={source} options={SOURCES} onChange={(source) => update({ source })} />
          {filtered && <Button variant="ghost" onClick={() => update(EMPTY_FILTERS)}>Clear filters</Button>}
        </div>
        <Tabs tabs={tabs} value={segment} onChange={(segment) => update({ segment })} className="flex-1">
          <TabPanel key={segment} value={segment} className="flex flex-col">
            {segment === 'merged' ? (
              <DataState query={history}>
                {(archive) => <>
                  <MergeStats archive={history.error ? null : archive} matches={matches} selected={selectedRepo} visible={merged} repo={repo} early={early}
                    onRepo={(repo) => update({ repo, early: '' })} onEarly={() => update({ early: early ? '' : '1' })} />
                  {grid}
                </>}
              </DataState>
            ) : grid}
          </TabPanel>
        </Tabs>
      </div>
      <PullRequestInspector rows={rows} index={index} onClose={close} onMove={move} />
    </div>
  );
}

export const PullRequests = memo(function PullRequests() {
  return (
    <SnapshotGate>
      <PullRequestList />
    </SnapshotGate>
  );
});
