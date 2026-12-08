import type { Task } from '@craftops/contracts';
import { STATE_GROUPS, space } from '@craftops/design-tokens';
import { Stack, router, useLocalSearchParams } from 'expo-router';
import { useCallback, useDeferredValue, useMemo, useRef, useState } from 'react';
import { FlatList, StyleSheet, View } from 'react-native';
import type { SearchBarCommands } from 'react-native-screens';

import { StatusStrip } from '@/components/StatusStrip';
import { TaskRow } from '@/components/TaskRow';
import { Chips, ListPlaceholder, PickerSheet, Row, T, useRefresh, type ChipOption } from '@/components/ui';
import { controlBlock } from '@/lib/actions';
import { filterTasks, groupCounts, isGroupFilter, repoLabel, selectLive, selectPhase, selectRepos, selectTasks, waitsForStart, type GroupFilter } from '@/lib/selectors';
import { getActive, resync, useRealtime } from '@/lib/session';
import { useColors } from '@/lib/theme';

/** The default list: work that is going on or coming up. What nobody started yet is under Backlog, finished tasks under Done. */
const DEFAULT_GROUP: GroupFilter = 'open';
const keyOf = (task: Task) => task.id;

export default function TasksScreen() {
  const c = useColors();
  // The filters live in the route, so the Overview can link straight to a group and there is one source of truth.
  const params = useLocalSearchParams<{ group?: string; repo?: string }>();
  const group: GroupFilter = isGroupFilter(params.group) ? params.group : DEFAULT_GROUP;
  const [query, setQuery] = useState('');
  // typing stays responsive while a long list re-filters
  const deferredQuery = useDeferredValue(query);
  const { refreshControl } = useRefresh(resync);
  const searchBar = useRef<SearchBarCommands>(null);
  const [pickingRepo, setPickingRepo] = useState(false);

  const tasks = useRealtime(selectTasks);
  const repos = useRealtime(selectRepos);
  const phase = useRealtime(selectPhase);
  const error = useRealtime((s) => s.error);
  const block = controlBlock(getActive().session.device.role, useRealtime(selectLive));

  const repo = repos.find((r) => r.id === params.repo) ?? null;
  const repoId = repo?.id ?? null;
  const reposById = useMemo(() => new Map(repos.map((r) => [r.id, r])), [repos]);
  const counts = useMemo(() => groupCounts(tasks, repoId, repos), [tasks, repoId, repos]);
  const visible = useMemo(() => filterTasks(tasks, { group, repoId, query: deferredQuery }, repos), [tasks, group, repoId, deferredQuery, repos]);
  const repoOptions = useMemo<ChipOption<string>[]>(() => [{ id: '', label: 'All repositories' }, ...repos.map((r) => ({ id: r.id, label: repoLabel(r) }))], [repos]);
  const groupOptions = useMemo<ChipOption<GroupFilter>[]>(() => [{ id: DEFAULT_GROUP, label: 'Open', count: counts.open }, ...STATE_GROUPS.map((g) => ({ id: g.id, label: g.label, count: counts[g.id] }))], [counts]);

  const renderItem = useCallback(
    ({ item }: { item: Task }) => {
      const itemRepo = reposById.get(item.repoId);
      return <TaskRow task={item} repo={itemRepo ? repoLabel(itemRepo) : 'Unknown repository'} block={block} startable={waitsForStart(item, itemRepo)} />;
    },
    [reposById, block],
  );
  const filtered = group !== DEFAULT_GROUP || repoId !== null || query !== '';
  const clearFilters = () => {
    // the native search field keeps its own text
    searchBar.current?.clearText();
    setQuery('');
    router.setParams({ group: undefined, repo: undefined });
  };

  return (
    <>
      <Stack.SearchBar ref={searchBar} placeholder="Title or number" autoCapitalize="none" hideWhenScrolling={false} onChangeText={(event) => setQuery(event.nativeEvent.text)} onCancelButtonPress={() => setQuery('')} />
      <Stack.Toolbar placement="right">
        {/* a searchable sheet, not a menu: there can be hundreds of repositories */}
        <Stack.Toolbar.Button icon="plus" accessibilityLabel="New task" accessibilityHint="Writes a feature or a bug fix for an agent, or sends an open issue to work." onPress={() => router.push({ pathname: '/new-task', params: repoId ? { repo: repoId } : {} })} />
        <Stack.Toolbar.Button icon="line.3.horizontal.decrease.circle" accessibilityLabel={`Repository: ${repo ? repoLabel(repo) : 'all'}`} accessibilityHint="Chooses which repository's tasks are listed." onPress={() => setPickingRepo(true)} />
      </Stack.Toolbar>
      {pickingRepo ? <PickerSheet title="Repository" options={repoOptions} value={repoId ?? ''} onChange={(id) => router.setParams({ repo: id || undefined })} onClose={() => setPickingRepo(false)} /> : null}
      {/* Rows grow with Dynamic Type and with the cause text, so there is no fixed height to give getItemLayout. */}
      <FlatList
        data={visible}
        keyExtractor={keyOf}
        renderItem={renderItem}
        contentInsetAdjustmentBehavior="automatic"
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        stickyHeaderIndices={[0]}
        contentContainerStyle={styles.content}
        refreshControl={refreshControl}
        ListHeaderComponent={
          <View style={{ backgroundColor: c.bg }}>
            <StatusStrip />
            <View style={[styles.filters, { borderBottomColor: c.border }]}>
              <Chips label="Filter by status" options={groupOptions} value={group} onChange={(id) => router.setParams({ group: id === DEFAULT_GROUP ? undefined : id })} />
              {repo ? (
                <Row onPress={() => router.setParams({ repo: undefined })} accessibilityLabel={`Showing ${repoLabel(repo)} only`} accessibilityHint="Shows all repositories." style={styles.repo}>
                  <T variant="secondary" color="textMuted" style={styles.fill}>
                    {repoLabel(repo)} only
                  </T>
                  <T variant="secondary" color="accent">
                    Show all
                  </T>
                </Row>
              ) : null}
            </View>
          </View>
        }
        ListEmptyComponent={
          <ListPlaceholder
            phase={phase}
            error={error}
            onRetry={() => getActive().client.realtime.retryNow()}
            title={filtered ? 'No tasks match these filters.' : counts.all > 0 ? 'No open tasks. What nobody started yet is under Backlog, finished work under Done.' : 'No tasks yet. They appear when CraftOps finds issues or pull requests in an enabled repository.'}
            actionLabel={filtered ? 'Clear filters' : undefined}
            onAction={clearFilters}
          />
        }
      />
    </>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  content: { paddingBottom: space[8] },
  filters: { paddingTop: space[2], borderBottomWidth: StyleSheet.hairlineWidth },
  repo: { borderBottomWidth: 0 },
});
