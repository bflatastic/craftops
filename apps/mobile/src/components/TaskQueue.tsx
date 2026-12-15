import type { Task } from '@craftops/contracts';
import { space } from '@craftops/design-tokens';
import { Stack, router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useDeferredValue, useMemo, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import type { SearchBarCommands } from 'react-native-screens';

import { FilteredList } from '@/components/FilteredList';
import { StatusStrip } from '@/components/StatusStrip';
import { TaskRow } from '@/components/TaskRow';
import { WorkspaceNode } from '@/components/WorkspaceNode';
import { Chips, ListPlaceholder, PickerSheet, Row, T, useRefresh, type ChipOption } from '@/components/ui';
import { controlBlock } from '@/lib/actions';
import { TASK_FILTERS, filterTasks, groupCounts, isGroupFilter, repoLabel, reposById, selectLive, selectPhase, selectQueueRepos, selectRunningTasks, selectTasks, waitsForStart, type GroupFilter } from '@/lib/selectors';
import { getActive, resync, useRealtime } from '@/lib/session';
import { useColors } from '@/lib/theme';
import { workspaceRows, type WorkspaceRow } from '@/lib/workspace';

/** The default list: work that is going on or coming up. What nobody started yet is under Backlog, finished tasks under Done. */
const DEFAULT_GROUP: GroupFilter = 'open';
type QueueRow = WorkspaceRow | Task;
const keyOf = (item: QueueRow) => 'key' in item ? item.key : item.id;
const NONE: ReadonlySet<string> = new Set();

/** Tasks and Workspace share the same list, filters, search and saved navigation state. */
export function TaskQueue({ workspace = false }: { workspace?: boolean }) {
  const c = useColors();
  // The filters live in the route, so the Overview can link straight to a group and there is one source of truth.
  const params = useLocalSearchParams<{ group?: string; repo?: string; from?: string }>();
  const group: GroupFilter = isGroupFilter(params.group) ? params.group : DEFAULT_GROUP;
  const fromOverview = params.from === 'overview';
  const repoFilter = fromOverview ? undefined : params.repo;
  const [query, setQuery] = useState('');
  // Defer typing, but never briefly apply a previous search to a fresh Overview shortcut.
  const deferredQuery = useDeferredValue(query);
  const term = fromOverview || !query ? '' : deferredQuery;
  const { refreshControl } = useRefresh(resync);
  const searchBar = useRef<SearchBarCommands>(null);
  const [pickingRepo, setPickingRepo] = useState(false);
  const [folded, setFolded] = useState(NONE);
  const chooseRepo = useCallback((id: string) => {
    if (id === (repoFilter ?? '')) return;
    setFolded(NONE);
    router.setParams({ repo: id || undefined });
  }, [repoFilter]);
  const toggle = useCallback((id: string) => setFolded((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  }), []);

  // An explicit shortcut opens the entire queue. Back from a task preserves the search and scroll position.
  const resetSearch = useCallback(() => {
    searchBar.current?.clearText();
    setQuery('');
    setFolded(NONE);
  }, []);
  useFocusEffect(useCallback(() => {
    if (!fromOverview) return;
    resetSearch();
    router.setParams({ from: undefined, repo: undefined });
  }, [fromOverview, resetSearch]));

  const tasks = useRealtime(selectTasks);
  const repos = useRealtime(selectQueueRepos);
  const running = useRealtime(selectRunningTasks);
  const phase = useRealtime(selectPhase);
  const error = useRealtime((s) => s.error);
  const block = controlBlock(getActive().session.device.role, useRealtime(selectLive));

  const byId = reposById(repos);
  const repo = repoFilter ? byId.get(repoFilter) : undefined;
  const repoId = repo?.id ?? (workspace && repoFilter ? repoFilter : null);
  const repoName = repo ? repoLabel(repo) : repoId;
  const counts = useMemo(() => groupCounts(tasks, repoId, repos, running), [tasks, repoId, repos, running]);
  const runningFilter = group === 'running' ? running : undefined;
  const visible = useMemo(() => filterTasks(tasks, { group, repoId, query: term }, repos, runningFilter), [tasks, group, repoId, term, repos, runningFilter]);
  const rows = useMemo(() => workspace ? workspaceRows(visible, running, folded) : visible, [workspace, visible, running, folded]);
  const repoOptions = useMemo<ChipOption<string>[]>(() => [{ id: '', label: 'All repositories' }, ...repos.map((r) => ({ id: r.id, label: repoLabel(r) }))], [repos]);
  const groupOptions = useMemo(() => TASK_FILTERS.map(({ id, label }) => ({ id, label, count: counts[id] })), [counts]);

  const renderItem = useCallback(
    ({ item }: { item: QueueRow }) => {
      if ('type' in item) return <WorkspaceNode item={item} onToggle={toggle} onFocus={chooseRepo} />;
      const itemRepo = byId.get(item.repoId);
      return <TaskRow task={item} repo={itemRepo ? repoLabel(itemRepo) : 'Unknown repository'} block={block} startable={waitsForStart(item, itemRepo)} />;
    },
    [byId, block, toggle, chooseRepo],
  );
  const filtered = group !== DEFAULT_GROUP || repoId !== null || term !== '';
  const clearFilters = () => {
    resetSearch();
    router.setParams({ group: undefined, repo: undefined });
  };

  return (
    <>
      <Stack.SearchBar ref={searchBar} placeholder="Title or number" autoCapitalize="none" hideWhenScrolling={workspace} onChangeText={(event) => { setFolded(NONE); setQuery(event.nativeEvent.text); }} onCancelButtonPress={resetSearch} />
      <Stack.Toolbar placement="right">
        {!workspace && <Stack.Toolbar.Button icon="point.3.connected.trianglepath.dotted" accessibilityLabel="Open workspace" accessibilityHint="Shows tasks and agent handoffs as a flow." onPress={() => router.push({ pathname: '/workspace', params: { group, repo: repoId ?? undefined } })} />}
        {/* a searchable sheet, not a menu: there can be hundreds of repositories */}
        <Stack.Toolbar.Button icon="plus" accessibilityLabel="New task" accessibilityHint="Writes a feature or a bug fix for an agent, or sends an open issue to work." onPress={() => router.push({ pathname: '/new-task', params: repoId ? { repo: repoId } : {} })} />
        <Stack.Toolbar.Button icon="line.3.horizontal.decrease.circle" accessibilityLabel={`Repository: ${repoName ?? 'all'}`} accessibilityHint="Chooses which repository's tasks are listed." onPress={() => setPickingRepo(true)} />
      </Stack.Toolbar>
      {pickingRepo ? <PickerSheet title="Repository" options={repoOptions} value={repoId ?? ''} onChange={chooseRepo} onClose={() => setPickingRepo(false)} /> : null}
      {/* Rows grow with Dynamic Type and with the cause text, so there is no fixed height to give getItemLayout. */}
      <FilteredList<QueueRow>
        filters={{ group, repo: repoFilter, query: term, fromOverview }}
        data={rows}
        keyExtractor={keyOf}
        renderItem={renderItem}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.content}
        refreshControl={refreshControl}
        ListHeaderComponent={
          <View style={{ backgroundColor: c.bg }}>
            <StatusStrip />
            <View style={[styles.filters, { borderBottomColor: c.border }]}>
              <Chips label="Filter by status" options={groupOptions} value={group} onChange={(id) => {
                if (id === group) return;
                setFolded(NONE);
                router.setParams({ group: id === DEFAULT_GROUP ? undefined : id });
              }} />
              {repoName ? (
                <Row onPress={() => chooseRepo('')} accessibilityLabel={`Showing ${repoName} only`} accessibilityHint="Shows all repositories." style={styles.repo}>
                  <T variant="secondary" color="textMuted" style={styles.fill} numberOfLines={1} ellipsizeMode="middle">
                    {repoName} only
                  </T>
                  <T variant="secondary" color="accentText">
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
            title={filtered ? 'No tasks match these filters.' : counts.all > 0 ? 'No open tasks. Choose Not started to pick work or Done to see finished tasks.' : 'No tasks yet. They appear when CraftOps finds issues or pull requests in an enabled repository.'}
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
