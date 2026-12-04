import type { ActivityEvent } from '@craftops/contracts';
import { space } from '@craftops/design-tokens';
import { useMemo, useRef, useState } from 'react';
import { ActivityIndicator, FlatList, RefreshControl, StyleSheet, View } from 'react-native';

import { EventRow, LEVELS } from '@/components/EventRow';
import { StatusStrip } from '@/components/StatusStrip';
import { Button, Chips, ListPlaceholder, Note, T, type ChipOption } from '@/components/ui';
import { mergeEvents, selectEvents, selectLive, selectPhase, type LevelFilter } from '@/lib/selectors';
import { errorMessage, getActive, useRealtime } from '@/lib/session';
import { useColors } from '@/lib/theme';

const PAGE_SIZE = 50;
const LEVEL_OPTIONS: ChipOption<LevelFilter>[] = [{ id: 'all', label: 'All' }, { id: 'info', label: LEVELS.info.label }, { id: 'warn', label: 'Warnings' }, { id: 'error', label: 'Errors' }];

const keyOf = (event: ActivityEvent) => event.id;
const renderItem = ({ item }: { item: ActivityEvent }) => <EventRow event={item} />;

interface History {
  /** pages fetched from the server, older than what the live feed holds */
  older: ActivityEvent[];
  /** the server has nothing older for this filter */
  ended: boolean;
  loading: boolean;
  error: string | null;
}
const NO_HISTORY: History = { older: [], ended: false, loading: false, error: null };

export default function ActivityScreen() {
  const c = useColors();
  const [level, setLevel] = useState<LevelFilter>('all');
  const [history, setHistory] = useState(NO_HISTORY);
  const [refreshing, setRefreshing] = useState(false);
  // a page that answers after the filter changed or a refresh started belongs to nothing on screen
  const generation = useRef(0);

  const live = useRealtime(selectLive);
  const recent = useRealtime(selectEvents);
  const phase = useRealtime(selectPhase);
  const connectionError = useRealtime((s) => s.error);
  const events = useMemo(() => mergeEvents(recent, history.older, level), [recent, history.older, level]);

  const load = async (forLevel: LevelFilter, before: number | undefined, replace: boolean) => {
    const current = ++generation.current;
    setHistory((h) => ({ ...h, loading: true, error: null }));
    try {
      const page = await getActive().client.api.events({ before, level: forLevel === 'all' ? undefined : forLevel, limit: PAGE_SIZE });
      if (current === generation.current) setHistory((h) => ({ older: replace ? page : [...h.older, ...page], ended: page.length < PAGE_SIZE, loading: false, error: null }));
    } catch (err) {
      if (current === generation.current) setHistory((h) => ({ ...h, loading: false, error: errorMessage(err, 'Could not load older events.') }));
    }
  };

  const oldestSeq = events.at(-1)?.seq;
  const loadOlder = () => {
    if (live && !history.loading && !history.ended && !history.error) void load(level, oldestSeq, false);
  };
  const changeLevel = (next: LevelFilter) => {
    setLevel(next);
    setHistory(NO_HISTORY);
    // the live feed only holds the latest events of every level; fetch this level's own latest page right away
    if (live && next !== 'all') void load(next, undefined, true);
    else generation.current++;
  };
  const refresh = async () => {
    setRefreshing(true);
    await load(level, undefined, true);
    setRefreshing(false);
  };

  return (
    <FlatList
      data={events}
      keyExtractor={keyOf}
      renderItem={renderItem}
      contentInsetAdjustmentBehavior="automatic"
      stickyHeaderIndices={[0]}
      contentContainerStyle={styles.content}
      onEndReached={loadOlder}
      onEndReachedThreshold={0.5}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} tintColor={c.textMuted} />}
      ListHeaderComponent={
        <View style={{ backgroundColor: c.bg }}>
          <StatusStrip />
          <View style={[styles.filters, { borderBottomColor: c.border }]}>
            <Chips label="Filter by level" options={LEVEL_OPTIONS} value={level} onChange={changeLevel} />
          </View>
        </View>
      }
      ListEmptyComponent={history.loading ? undefined : <ListPlaceholder phase={phase} error={connectionError} onRetry={() => getActive().client.realtime.retryNow()} title={level === 'all' ? 'No activity yet.' : 'No events at this level.'} />}
      ListFooterComponent={
        <View style={styles.footer}>
          {history.error ? (
            <>
              <Note tone="danger" icon="warning">
                {history.error}
              </Note>
              <Button label="Retry" onPress={() => void load(level, oldestSeq, false)} />
            </>
          ) : history.loading && !refreshing ? (
            <View style={styles.loading} accessible accessibilityRole="progressbar" accessibilityLabel="Loading older events">
              <ActivityIndicator color={c.textMuted} />
              <T variant="secondary" color="textMuted">
                Loading older events
              </T>
            </View>
          ) : !live && events.length > 0 ? (
            <Note icon="offline">Older history needs a connection to the server.</Note>
          ) : history.ended && events.length > 0 ? (
            <T variant="secondary" color="textMuted">
              End of history.
            </T>
          ) : null}
        </View>
      }
    />
  );
}

const styles = StyleSheet.create({
  content: { paddingBottom: space[8] },
  filters: { paddingTop: space[2], borderBottomWidth: StyleSheet.hairlineWidth },
  footer: { alignItems: 'flex-start', gap: space[5], paddingHorizontal: space[6], paddingVertical: space[6] },
  loading: { flexDirection: 'row', alignItems: 'center', gap: space[4] },
});
