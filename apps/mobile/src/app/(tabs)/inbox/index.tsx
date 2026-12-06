import type { ActivityEvent } from '@craftops/contracts';
import { space } from '@craftops/design-tokens';
import { useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { FlatList, StyleSheet } from 'react-native';

import { NoticeRow } from '@/components/NoticeRow';
import { StatusStrip } from '@/components/StatusStrip';
import { ListPlaceholder, useRefresh } from '@/components/ui';
import { inboxSeen, markInboxSeen } from '@/lib/inbox';
import { isUnread, mergeEvents, notices, selectEvents, selectLive, selectPhase, selectTasks } from '@/lib/selectors';
import { getActive, resync, useRealtime } from '@/lib/session';

// shortcut: the inbox holds the latest 200 entries, add paging like Activity's when older ones are asked for
const KEPT = 200;
const keyOf = (event: ActivityEvent) => event.id;

export default function InboxScreen() {
  const live = useRealtime(selectLive);
  const recent = useRealtime(selectEvents);
  const tasks = useRealtime(selectTasks);
  const phase = useRealtime(selectPhase);
  const connectionError = useRealtime((s) => s.error);
  const [fetched, setFetched] = useState<ActivityEvent[]>([]);
  // a failed load keeps what is shown: the live feed still holds the latest entries, and the strip says when the server is away
  const load = useCallback(() => getActive().client.api.events({ notices: '1', limit: KEPT }).then(setFetched, () => {}), []);
  useEffect(() => {
    if (live) void load();
  }, [live, load]);

  // filtered here too: a server from before the inbox answers with every event
  const events = useMemo(() => notices(mergeEvents(recent, fetched, 'all')), [recent, fetched]);
  const byId = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);

  // what was new when the tab was opened keeps its dot while the tab is looked at; the tab's count clears at once
  const [since, setSince] = useState(inboxSeen);
  useFocusEffect(useCallback(() => setSince(inboxSeen()), []));
  const newest = events[0] ? Date.parse(events[0].ts) : 0;
  useFocusEffect(useCallback(() => markInboxSeen(newest), [newest]));

  const { refreshControl } = useRefresh(async () => (await resync()) && load());

  return (
    <FlatList
      data={events}
      keyExtractor={keyOf}
      renderItem={({ item }) => <NoticeRow event={item} task={byId.get(item.taskId!)} unread={isUnread(item, since)} />}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={styles.content}
      refreshControl={refreshControl}
      ListHeaderComponent={<StatusStrip />}
      ListEmptyComponent={<ListPlaceholder phase={phase} error={connectionError} onRetry={() => getActive().client.realtime.retryNow()} title="Nothing yet. Pull requests that are ready or merged, and tasks that are blocked or failed, are listed here." />}
    />
  );
}

const styles = StyleSheet.create({ content: { paddingBottom: space[8] } });
