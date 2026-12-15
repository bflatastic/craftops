import { ApiRequestError } from '@craftops/api-client';
import { dailyMergeGoal, type Task } from '@craftops/contracts';
import { space } from '@craftops/design-tokens';
import { Stack, useFocusEffect } from 'expo-router';
import { memo, useCallback, useDeferredValue, useMemo, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import type { SearchBarCommands } from 'react-native-screens';

import { FilteredList } from '@/components/FilteredList';
import { StatusStrip } from '@/components/StatusStrip';
import { TaskRow } from '@/components/TaskRow';
import { Bar, Chips, ListPlaceholder, Note, SectionHeader, T, useRefresh } from '@/components/ui';
import { controlBlock } from '@/lib/actions';
import { useMinute } from '@/lib/now';
import { filterMerges, mergeFilters, repoLabel, reposById, selectQueueRepos } from '@/lib/selectors';
import { errorMessage, getActive, resync, useRealtime } from '@/lib/session';
import { useColors } from '@/lib/theme';

const keyOf = (item: Task) => item.id;
const EMPTY: Task[] = [];

const MergeGoal = memo(function MergeGoal({ archive }: { archive: Task[] }) {
  useMinute();
  const goal = dailyMergeGoal(archive);
  if (!goal) return null;
  return (
    <View style={styles.goal} accessible accessibilityRole="progressbar" accessibilityLabel={`Merge goal · ${goal.label}`}
      accessibilityValue={{ min: 0, max: goal.target, now: Math.min(goal.count, goal.target), text: `${goal.progress} · ${goal.detail}` }}>
      <T variant="caption" color="textMuted">{goal.label}</T>
      <View style={styles.progress}>
        <T weight="semibold">{goal.progress}</T>
        <T variant="secondary" color={goal.remaining ? 'accentText' : 'success'}>{goal.detail}</T>
        <Bar percent={100 * goal.count / goal.target} tone={goal.remaining ? 'accent' : 'success'} />
      </View>
    </View>
  );
});

/** Only refresh the visible history on a merge, deletion or resync. Back from a task keeps the loaded list. */
function useMergeHistory() {
  const status = useRealtime((s) => s.status);
  const revision = useRealtime((s) => s.mergeHistoryRevision ?? 0);
  const [history, setHistory] = useState<Task[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loaded = useRef<number | null>(null);
  const generation = useRef(0);
  const live = status === 'live';

  const load = useCallback(async () => {
    const request = ++generation.current;
    try {
      const rows = await getActive().client.api.mergedPullRequests();
      if (request !== generation.current) return;
      loaded.current = revision;
      setHistory(rows);
      setError(null);
    } catch (err) {
      if (request !== generation.current) return;
      setError(err instanceof ApiRequestError && err.status === 404
        ? 'Update the CraftOps server to see full merge history.'
        : errorMessage(err, 'Could not load merge history.'));
    }
  }, [revision]);

  useFocusEffect(useCallback(() => {
    if (live && loaded.current !== revision) void load();
    return () => { generation.current++; };
  }, [live, revision, load]));

  const refresh = live ? load : resync;
  const { refreshControl } = useRefresh(refresh);
  return { history, error, status, refreshControl, refresh };
}

export default function MergedScreen() {
  const c = useColors();
  const { history, error, status, refreshControl, refresh } = useMergeHistory();
  const repos = useRealtime(selectQueueRepos);
  const byId = reposById(repos);
  const block = controlBlock(getActive().session.device.role, status === 'live');
  const search = useRef<SearchBarCommands>(null);
  const [repoId, setRepoId] = useState('');
  const [query, setQuery] = useState('');
  const term = useDeferredValue(query);
  const options = useMemo(() => mergeFilters(history ?? EMPTY, repos), [history, repos]);
  const selected = options.some((item) => item.id === repoId) ? repoId : '';
  const visible = useMemo(() => filterMerges(history ?? EMPTY, selected, term), [history, selected, term]);
  const renderItem = useCallback(({ item }: { item: Task }) => {
    const repo = byId.get(item.repoId);
    return <TaskRow task={item} repo={repo ? repoLabel(repo) : item.repoId} block={block} />;
  }, [byId, block]);

  const clearSearch = () => {
    search.current?.clearText();
    setQuery('');
  };
  const filtered = Boolean(selected || term.trim());
  const offline = !history && status === 'offline';
  return (
    <>
      <Stack.SearchBar ref={search} placeholder="Title, PR number or author" autoCapitalize="none" onChangeText={(event) => setQuery(event.nativeEvent.text)} onCancelButtonPress={clearSearch} />
      <FilteredList
        filters={{ repo: selected, query: term }}
        data={visible}
        keyExtractor={keyOf}
        renderItem={renderItem}
        refreshControl={refreshControl}
        contentContainerStyle={styles.content}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        ListHeaderComponent={
          <View style={[styles.header, { backgroundColor: c.bg, borderBottomColor: c.border }]}>
            <StatusStrip />
            {history ? (
              <>
                {error ? <Note tone="warning" icon="warning">{`${error} Pull to retry.`}</Note> : null}
                {!error && status === 'live' && <MergeGoal archive={history} />}
                <SectionHeader title="All-time merges" detail={filtered ? `${visible.length} shown` : undefined} />
                <Chips label="Merges by repository" options={options} value={selected} onChange={setRepoId} />
              </>
            ) : null}
          </View>
        }
        ListEmptyComponent={
          <ListPlaceholder
            phase={history ? 'ready' : error || offline ? 'error' : 'loading'}
            error={offline ? 'Reconnect to load merge history.' : error}
            onRetry={() => void refresh()}
            title={filtered ? 'No merged PRs match these filters.' : 'No merges recorded yet.'}
            actionLabel={filtered ? 'Clear filters' : undefined}
            onAction={() => { clearSearch(); setRepoId(''); }}
          />
        }
      />
    </>
  );
}

const styles = StyleSheet.create({
  content: { paddingBottom: space[8] },
  header: { borderBottomWidth: StyleSheet.hairlineWidth },
  goal: { paddingHorizontal: space[6], paddingTop: space[6], gap: space[2] },
  progress: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', gap: space[3], alignItems: 'center' },
});
