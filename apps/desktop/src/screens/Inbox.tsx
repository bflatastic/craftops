import { noticeIsNew, NOTICES, noticeOf, noticesIn, noticeState, type ActivityEvent } from '@craftops/contracts';
import { memo, useEffect, useMemo, useState } from 'react';
import { PREF, readPref, writePref } from '../app/prefs';
import { navigate, taskPath } from '../app/router';
import { useQuery, useRecentEvents, useRepoNames, useTask, useTasks } from '../app/store';
import { wordMatcher } from '../lib/fuzzy';
import { eventMessage, needsYou, searchText } from '../lib/tasks';
import { Button, DataState, EmptyState, RelativeTime, SearchInput, StateIcon, VirtualTable, type Column } from '../ui';

// shortcut: the inbox holds the latest 200 entries, add paging like Activity's when older ones are asked for
const KEPT = 200;
const FILTERS = [['all', 'All'], ['new', 'New'], ['attention', 'Still needs me']] as const;
const eventKey = (e: ActivityEvent) => e.id;
const openTask = (e: ActivityEvent) => e.taskId && navigate(taskPath(e.taskId));

/** Worded like the push notification. A task the server no longer sends along leaves the event's own text. */
const About = memo(function About({ event }: { event: ActivityEvent }) {
  const task = useTask(event.taskId);
  const body = task ? noticeOf(noticeState(event)!, task, typeof event.data.reason === 'string' ? event.data.reason : null)!.body : eventMessage(event);
  return (
    <span className="truncate" title={body}>
      {body}
    </span>
  );
});

export const Inbox = memo(function Inbox() {
  const tasks = useTasks();
  const repoNames = useRepoNames();
  const recent = useRecentEvents();
  const first = useQuery((a) => a.events({ notices: '1', limit: KEPT }), []);
  const rows = useMemo(() => {
    const page = first.data ?? [];
    const newest = page[0]?.seq ?? -1;
    // realtime entries newer than the fetched page are prepended without refetching; a server from before the inbox answers with every event
    return noticesIn([...recent.filter((e) => e.seq > newest), ...page]);
  }, [first.data, recent]);

  // what was new when the page was opened keeps its dot while the page is looked at; the sidebar's count clears at once
  const [since] = useState(() => readPref(PREF.inboxSeen, 0));
  const [filter, setFilter] = useState<(typeof FILTERS)[number][0]>('all');
  const [search, setSearch] = useState('');
  const taskById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);
  const visible = useMemo(() => {
    const matches = wordMatcher(search);
    const seen = new Set<string>();
    return rows.filter((event) => {
      if (filter === 'new' && !noticeIsNew(event, since)) return false;
      const task = event.taskId && taskById.get(event.taskId);
      if (filter === 'attention') {
        // A retry may have resolved several notifications. Keep only the latest matching decision.
        if (!task || !needsYou(task) || task.state !== noticeState(event) || seen.has(task.id)) return false;
        seen.add(task.id);
      }
      return !search || matches(`${task ? searchText(task, repoNames) : ''} ${eventMessage(event)} ${NOTICES[noticeState(event)!]!.title}`);
    });
  }, [rows, filter, taskById, since, search, repoNames]);
  const newest = rows[0] ? Date.parse(rows[0].ts) : 0;
  useEffect(() => {
    if (newest > readPref(PREF.inboxSeen, 0)) writePref(PREF.inboxSeen, newest);
  }, [newest]);

  const columns = useMemo<Array<Column<ActivityEvent>>>(
    () => [
      {
        id: 'what',
        header: 'What',
        className: 'w-56 shrink-0',
        cell: (e) => {
          const state = noticeState(e)!;
          return (
            <>
              <StateIcon state={state} />
              <span className="truncate">{NOTICES[state]!.title}</span>
              {noticeIsNew(e, since) && (
                <span className="size-1.5 shrink-0 rounded-full bg-accent">
                  <span className="sr-only">New</span>
                </span>
              )}
            </>
          );
        },
      },
      { id: 'about', header: 'About', className: 'min-w-48 flex-[4]', cell: (e) => <About event={e} /> },
      { id: 'repo', header: 'Repository', className: 'w-36 shrink-0 text-muted max-[1280px]:hidden', cell: (e) => <span className="truncate">{e.repoId ? (repoNames.get(e.repoId) ?? e.repoId) : '—'}</span> },
      { id: 'when', header: 'When', className: 'w-20 shrink-0 text-muted', cell: (e) => <RelativeTime iso={e.ts} /> },
    ],
    [repoNames, since],
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-4 py-2">
        <SearchInput label="Search inbox" placeholder="Task, repository or event" className="w-60!" value={search} onChange={setSearch} />
        {FILTERS.map(([id, label]) => (
          <Button key={id} aria-pressed={filter === id} variant={filter === id ? 'secondary' : 'ghost'} onClick={() => setFilter(id)}>{label}</Button>
        ))}
        <span aria-live="polite" className="ml-auto text-muted">{visible.length} of {rows.length} notifications</span>
      </div>
      <DataState query={first} rows={10}>
        {() =>
          rows.length === 0 ? (
            <EmptyState title="Nothing yet. Pull requests that are ready or merged, and tasks that are blocked or failed, are listed here." />
          ) : visible.length === 0 ? (
            <EmptyState title={search ? 'No matching notifications.' : filter === 'new' ? 'No new notifications.' : 'These notifications no longer need a decision.'}
              action={<Button onClick={() => { setFilter('all'); setSearch(''); }}>Show all notifications</Button>} />
          ) : (
            <VirtualTable key={filter} rows={visible} columns={columns} getKey={eventKey} label="Inbox" scrollKey={`inbox-${filter}`} primary onOpen={openTask} onRowClick={openTask} activeDetail={eventMessage} />
          )
        }
      </DataState>
    </div>
  );
});
