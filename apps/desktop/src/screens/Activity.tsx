import type { ActivityEvent } from '@craftops/contracts';
import { CircleX, Info, type LucideIcon, TriangleAlert, X } from 'lucide-react';
import { memo, useMemo, useState } from 'react';
import { Link } from 'wouter';
import { navigate, taskPath } from '../app/router';
import { useSession } from '../app/session';
import { errorMessage, useQuery, useRecentEvents, useRepoNames, useRepos } from '../app/store';
import { TaskLabel } from '../app/TaskLabel';
import { eventMessage } from '../lib/tasks';
import { ActionError, Button, cn, DataState, EmptyState, Mono, RelativeTime, RowContextMenu, SearchInput, Select, VirtualTable, type Column, type MenuItemDef, type SelectOption } from '../ui';

const PAGE = 100;
type Level = ActivityEvent['level'];
type LevelFilter = Level | 'all';

const LEVEL: Record<Level, { label: string; icon: LucideIcon; tone: string }> = {
  info: { label: 'Info', icon: Info, tone: 'text-info' },
  warn: { label: 'Warning', icon: TriangleAlert, tone: 'text-warning' },
  error: { label: 'Error', icon: CircleX, tone: 'text-danger' },
};
const LEVEL_OPTIONS: ReadonlyArray<SelectOption<LevelFilter>> = [{ value: 'all', label: 'All' }, ...(Object.keys(LEVEL) as Level[]).map((l) => ({ value: l, label: LEVEL[l].label }))];

/** Older pages belong to one server-side filter; a page that returns for a previous filter is dropped by `key`. */
interface Older {
  key: string;
  events: ActivityEvent[];
  done: boolean;
  loading: boolean;
  error: string | null;
}
const noOlder = (key: string): Older => ({ key, events: [], done: false, loading: false, error: null });

const eventKey = (e: ActivityEvent) => e.id;
/** Enter on a row: the grid is one tab stop, so the row's task is opened from the row itself. */
const openEventTask = (e: ActivityEvent) => e.taskId && navigate(taskPath(e.taskId));

export const Activity = memo(function Activity() {
  const { api } = useSession().client;
  const repos = useRepos();
  const repoNames = useRepoNames();
  const recent = useRecentEvents();
  const [level, setLevel] = useState<LevelFilter>('all');
  const [repoId, setRepoId] = useState('all');
  const [taskId, setTaskId] = useState<string | null>(null);
  const [typePrefix, setTypePrefix] = useState('');
  const [correlationId, setCorrelationId] = useState<string | null>(null);

  // level, repository and task are filtered by the server; `type` there is an exact match, so the prefix is applied here
  const server = useMemo(() => ({ level: level === 'all' ? undefined : level, repoId: repoId === 'all' ? undefined : repoId, taskId: taskId ?? undefined }), [level, repoId, taskId]);
  const first = useQuery((a) => a.events({ ...server, limit: PAGE }), [server]);
  // older pages continue one exact first page: a new filter or a refetched first page starts paging again, so the list never has a gap
  const serverKey = `${level}|${repoId}|${taskId ?? ''}|${first.data?.[0]?.seq ?? ''}`;
  const [olderState, setOlder] = useState<Older>(() => noOlder(serverKey));
  const older = olderState.key === serverKey ? olderState : noOlder(serverKey);
  const done = older.done || (first.data !== undefined && first.data.length < PAGE && older.events.length === 0);

  const loaded = useMemo(() => {
    // also applied to fetched pages, so the rows already match while a changed filter is still being fetched
    const matches = (e: ActivityEvent) => (!server.level || e.level === server.level) && (!server.repoId || e.repoId === server.repoId) && (!server.taskId || e.taskId === server.taskId);
    const page = first.data ?? [];
    const newest = page[0]?.seq ?? -1;
    // realtime events newer than the first page are prepended without refetching
    return [...recent.filter((e) => e.seq > newest), ...page, ...older.events].filter(matches);
  }, [first.data, older.events, recent, server]);

  const prefix = typePrefix.trim().toLowerCase();
  const rows = useMemo(() => (prefix || correlationId ? loaded.filter((e) => (!prefix || e.type.toLowerCase().startsWith(prefix)) && (!correlationId || e.correlationId === correlationId)) : loaded), [loaded, prefix, correlationId]);

  const loadOlder = () => {
    const before = loaded[loaded.length - 1]?.seq;
    if (before === undefined || done || older.loading || first.loading) return;
    setOlder({ ...older, loading: true, error: null });
    api.events({ ...server, before, limit: PAGE }).then(
      (events) => setOlder((s) => (s.key === serverKey ? { key: serverKey, events: [...s.events, ...events], done: events.length < PAGE, loading: false, error: null } : s)),
      (err) => setOlder((s) => (s.key === serverKey ? { ...s, loading: false, error: errorMessage(err) } : s)),
    );
  };

  const hasCorrelation = useMemo(() => loaded.some((e) => e.correlationId), [loaded]);
  const repoOptions = useMemo<Array<SelectOption>>(() => [{ value: 'all', label: 'All' }, ...repos.map((r) => ({ value: r.id, label: `${r.owner}/${r.name}` }))], [repos]);

  const columns = useMemo<Array<Column<ActivityEvent>>>(
    () => [
      { id: 'time', header: 'Time', className: 'w-20 shrink-0 text-muted', cell: (e) => <RelativeTime iso={e.ts} /> },
      {
        id: 'level',
        header: 'Level',
        className: 'w-24 shrink-0',
        cell: (e) => {
          const l = LEVEL[e.level];
          return (
            <>
              <l.icon size={14} aria-hidden className={cn('shrink-0', l.tone)} />
              <span className="truncate">{l.label}</span>
            </>
          );
        },
      },
      { id: 'type', header: 'Type', className: 'w-44 shrink-0 text-muted max-[1180px]:w-32', cell: (e) => <Mono className="truncate">{e.type}</Mono> },
      {
        id: 'message',
        header: 'Message',
        className: 'flex-[4]',
        cell: (e) => {
          const message = eventMessage(e);
          return (
            <span className="truncate" title={message}>
              {message}
            </span>
          );
        },
      },
      { id: 'actor', header: 'Actor', className: 'w-32 shrink-0 text-muted max-[1440px]:hidden', cell: (e) => <span className="truncate">{`${e.actor.kind}:${e.actor.id}`}</span> },
      { id: 'repo', header: 'Repository', className: 'w-36 shrink-0 text-muted max-[1280px]:hidden', cell: (e) => <span className="truncate">{e.repoId ? (repoNames.get(e.repoId) ?? e.repoId) : '—'}</span> },
      {
        id: 'task',
        header: 'Task',
        className: 'w-20 shrink-0',
        cell: (e) =>
          e.taskId ? (
            <Button variant="ghost" tabIndex={-1} title="Show only this task’s events" onClick={() => setTaskId(e.taskId)}>
              <TaskLabel taskId={e.taskId} withTitle={false} />
            </Button>
          ) : (
            <span className="text-muted">—</span>
          ),
      },
      // a column of dashes helps nobody: it appears with the first loaded event that has a correlation
      ...(hasCorrelation
        ? [
            {
              id: 'correlation',
              header: 'Correlation',
              className: 'w-24 shrink-0',
              cell: (e: ActivityEvent) =>
                e.correlationId ? (
                  <Button variant="ghost" tabIndex={-1} className="font-mono text-sm" title={`Show loaded events with correlation ${e.correlationId}`} onClick={() => setCorrelationId(e.correlationId)}>
                    {e.correlationId.slice(0, 8)}
                  </Button>
                ) : (
                  <span className="text-muted">—</span>
                ),
            },
          ]
        : []),
    ],
    [repoNames, hasCorrelation],
  );

  /* the in-row buttons are pointer shortcuts; the same actions for the keyboard cursor row (or the row under the pointer) */
  const [menuId, setMenuId] = useState<string | null>(null);
  const menuEvent = menuId ? rows.find((e) => e.id === menuId) : undefined;
  const menuItems: MenuItemDef[] = [];
  if (menuEvent?.taskId) {
    const { taskId: id } = menuEvent;
    menuItems.push({ id: 'open', label: 'Open task', onSelect: () => navigate(taskPath(id)) }, { id: 'task', label: 'Show only this task’s events', onSelect: () => setTaskId(id) });
  }
  if (menuEvent?.correlationId) {
    const { correlationId: id } = menuEvent;
    menuItems.push({ id: 'correlation', label: 'Show loaded events with this correlation', onSelect: () => setCorrelationId(id) });
  }

  const clientFiltered = !!prefix || !!correlationId;
  const clearAll = () => {
    setLevel('all');
    setRepoId('all');
    setTaskId(null);
    setTypePrefix('');
    setCorrelationId(null);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-4 py-2">
        <Select inline label="Level" value={level} onChange={setLevel} options={LEVEL_OPTIONS} />
        <Select inline searchable label="Repository" value={repoId} onChange={setRepoId} options={repoOptions} className="max-w-64" />
        <div className="w-52">
          <SearchInput label="Type" visibleLabel placeholder="prefix, e.g. task." value={typePrefix} onChange={setTypePrefix} />
        </div>
        {taskId && (
          <>
            <Button icon={<X size={14} aria-hidden />} onClick={() => setTaskId(null)}>
              <span className="sr-only">Remove filter:</span>
              Task <TaskLabel taskId={taskId} withTitle={false} />
            </Button>
            <Link href={taskPath(taskId)} className="rounded-sm text-accent-text hover:underline">
              Open task
            </Link>
          </>
        )}
        {correlationId && (
          <Button icon={<X size={14} aria-hidden />} onClick={() => setCorrelationId(null)}>
            <span className="sr-only">Remove filter:</span>
            Correlation <Mono>{correlationId.slice(0, 8)}</Mono>
          </Button>
        )}
      </div>

      <DataState query={first} rows={10}>
        {() =>
          rows.length === 0 ? (
            <EmptyState
              title={clientFiltered ? `None of the ${loaded.length} loaded events match the type or correlation filter.${done ? '' : ' Older events are not loaded yet — load older to search further.'}` : 'No activity matches these filters.'}
              action={level !== 'all' || repoId !== 'all' || taskId || clientFiltered ? <Button onClick={clearAll}>Clear filters</Button> : undefined}
            />
          ) : (
            <RowContextMenu items={menuItems} onTarget={setMenuId}>
              <VirtualTable rows={rows} columns={columns} getKey={eventKey} label="Activity" scrollKey="activity" primary onOpen={openEventTask} onEndReached={loadOlder} activeDetail={eventMessage} />
            </RowContextMenu>
          )
        }
      </DataState>

      {first.data !== undefined && (
        <div className="flex min-h-9 shrink-0 items-center gap-3 border-t border-line px-4 py-1 text-muted">
          <span aria-live="polite" className="min-w-0 flex-1 truncate">
            {older.loading
              ? 'Loading older events…'
              : clientFiltered
                ? // type and correlation are matched here, not by the server: say how much history that covers
                  `Filtering ${loaded.length} loaded events, ${rows.length} match${done ? ' — end of history' : ' — load older to search further'}`
                : `${loaded.length} events loaded${done ? ' — end of history' : ''}`}
          </span>
          <ActionError error={older.error} />
          {!done && (
            <Button pending={older.loading} onClick={loadOlder}>
              {older.error ? 'Retry' : 'Load older'}
            </Button>
          )}
        </div>
      )}
    </div>
  );
});
