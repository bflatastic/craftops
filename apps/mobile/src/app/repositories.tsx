import { PRIORITY_LABELS, REPO_LIMITS, REPO_MODE_LABELS, WORK_LABELS, automaticNote, enableNote, grantsMore, repoGrants, type Repo, type RepoPatch } from '@craftops/contracts';
import { space } from '@craftops/design-tokens';
import { Stack } from 'expo-router';
import { useDeferredValue, useMemo, useState } from 'react';
import { FlatList, StyleSheet, Switch, View } from 'react-native';

import { StatusStrip } from '@/components/StatusStrip';
import { ActionSheet, ListPlaceholder, Note, Row, T, useRefresh, type Choice } from '@/components/ui';
import { controlBlock } from '@/lib/actions';
import { confirm, confirmed } from '@/lib/perform';
import { repoLabel, selectLive, selectPhase, selectRepos } from '@/lib/selectors';
import { getActive, resync, until, useRealtime } from '@/lib/session';
import { useColors } from '@/lib/theme';

const HEALTH_LABELS: Record<Repo['health'], string> = { ok: 'Healthy', degraded: 'Degraded', unreachable: 'Unreachable', unknown: 'Health unknown' };
const MODES = Object.keys(REPO_MODE_LABELS) as Repo['mode'][];
const SYNC = 'sync';
const workLabel = (repo: Pick<Repo, 'autoStart'>) => WORK_LABELS[repo.autoStart ? 'automatic' : 'pick'];
const keyOf = (repo: Repo) => repo.id;
/** enabled first, then by priority, then by name: the same order as the desktop app */
const byUse = (a: Repo, b: Repo) => Number(b.enabled) - Number(a.enabled) || a.priority - b.priority || repoLabel(a).localeCompare(repoLabel(b));

export default function RepositoriesScreen() {
  const c = useColors();
  const repos = useRealtime(selectRepos);
  const phase = useRealtime(selectPhase);
  const loadError = useRealtime((s) => s.error);
  const block = controlBlock(getActive().session.device.role, useRealtime(selectLive), 'admin');
  const { refreshControl } = useRefresh(resync);
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  /** id of the repository whose change is in flight, or SYNC */
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);

  const sorted = useMemo(() => [...repos].sort(byUse), [repos]);
  const visible = useMemo(() => {
    const terms = deferredQuery.toLowerCase().split(/\s+/).filter(Boolean);
    return terms.length ? sorted.filter((repo) => terms.every((term) => repoLabel(repo).toLowerCase().includes(term))) : sorted;
  }, [sorted, deferredQuery]);
  const enabledCount = useMemo(() => repos.reduce((n, repo) => n + Number(repo.enabled), 0), [repos]);
  const editing = repos.find((repo) => repo.id === editingId) ?? null;

  const run = async (id: string, call: () => Promise<unknown>, done: string) => {
    setPending(id);
    setError(null);
    setError(await confirmed(call, done));
    setPending(null);
  };

  const change = async (repo: Repo, patch: RepoPatch) => {
    const name = repoLabel(repo);
    // enabling a repository, or letting an enabled one publish or start work by itself, asks first and says exactly what is granted
    if (grantsMore(repo, patch)) {
      const mode = patch.mode ?? repo.mode;
      const grants = repoGrants(mode)
        .map((grant) => `• ${grant}`)
        .join('\n');
      const agreed = patch.autoStart
        ? confirm(`Set ${name} to ${WORK_LABELS.automatic}?`, automaticNote(repo, getActive().client.realtime.getState().snapshot?.tasks ?? []), `Set to ${WORK_LABELS.automatic}`, 'Not now')
        : confirm(patch.enabled ? `Enable ${name}?` : `Allow draft pull requests in ${name}?`, `In ${REPO_MODE_LABELS[mode]} mode CraftOps may:\n${grants}\n\n${REPO_LIMITS}${patch.enabled ? `\n\n${enableNote(repo)}` : ''}`, patch.enabled ? 'Enable' : 'Allow draft PRs', 'Not now');
      if (!(await agreed)) return;
    }
    await run(
      repo.id,
      async () => {
        const saved = await getActive().client.api.patchRepo(repo.id, patch);
        // the row shows what the server confirmed: stay pending until the store has it
        await until((s) => {
          const shown = s.snapshot?.repos.find((r) => r.id === repo.id);
          return s.status !== 'live' || !shown || (Object.keys(patch) as (keyof RepoPatch)[]).every((key) => shown[key] === saved[key]);
        });
      },
      `Updated ${name}.`,
    );
  };

  const choices: Choice[] = editing
    ? [
        { id: 'work', label: `Work: switch to ${WORK_LABELS[editing.autoStart ? 'pick' : 'automatic']}`, onPress: () => void change(editing, { autoStart: !editing.autoStart }) },
        ...MODES.filter((mode) => mode !== editing.mode).map((mode) => ({ id: mode, label: `Switch to ${REPO_MODE_LABELS[mode]}`, onPress: () => void change(editing, { mode }) })),
        ...PRIORITY_LABELS.flatMap((label, priority) => (priority === editing.priority ? [] : [{ id: `priority-${priority}`, label: `Priority: ${label}`, onPress: () => void change(editing, { priority }) }])),
      ]
    : [];

  return (
    <>
      <Stack.SearchBar placeholder="Repository name" autoCapitalize="none" hideWhenScrolling={false} onChangeText={(event) => setQuery(event.nativeEvent.text)} onCancelButtonPress={() => setQuery('')} />
      <Stack.Toolbar placement="right">
        <Stack.Toolbar.Button
          icon="arrow.clockwise"
          disabled={!!block || pending !== null}
          accessibilityLabel="Sync from GitHub"
          accessibilityHint="Reads again which repositories CraftOps can reach on GitHub."
          onPress={() => void run(SYNC, async () => void (await getActive().client.api.syncRepos()), 'Repositories synced from GitHub.')}
        />
      </Stack.Toolbar>
      {editing ? <ActionSheet title={repoLabel(editing)} message={block ?? editing.healthDetail ?? `${workLabel(editing)} · ${REPO_MODE_LABELS[editing.mode]} · ${PRIORITY_LABELS[editing.priority]} priority · branch ${editing.defaultBranch}`} choices={block ? [] : choices} onClose={() => setEditingId(null)} /> : null}
      <FlatList
        data={visible}
        keyExtractor={keyOf}
        contentInsetAdjustmentBehavior="automatic"
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        stickyHeaderIndices={[0]}
        contentContainerStyle={styles.content}
        refreshControl={refreshControl}
        ListHeaderComponent={
          <View style={{ backgroundColor: c.bg }}>
            <StatusStrip />
            <View style={[styles.summary, { borderBottomColor: c.border }]}>
              {error ? (
                <Note tone="danger" icon="warning">
                  {error}
                </Note>
              ) : null}
              <Note quiet tone={block ? 'warning' : 'neutral'} icon={block ? 'lock' : 'info'}>
                {block ?? (pending === SYNC ? 'Syncing from GitHub…' : `${enabledCount} of ${repos.length} enabled. Nothing is discovered or run in a repository until it is enabled.`)}
              </Note>
            </View>
          </View>
        }
        renderItem={({ item }) => (
          <Row style={styles.row} onPress={() => setEditingId(item.id)} accessibilityLabel={`${repoLabel(item)}, ${workLabel(item)}, ${REPO_MODE_LABELS[item.mode]}, ${PRIORITY_LABELS[item.priority]} priority, ${HEALTH_LABELS[item.health]}`} accessibilityHint="Opens who picks the work, mode and priority.">
            <View style={styles.fill}>
              <T numberOfLines={1} ellipsizeMode="middle">
                {repoLabel(item)}
              </T>
              <T variant="secondary" color={item.health === 'ok' || item.health === 'unknown' ? 'textMuted' : 'warning'}>
                {workLabel(item)} · {REPO_MODE_LABELS[item.mode]} · {PRIORITY_LABELS[item.priority]}
                {item.health === 'ok' ? '' : ` · ${HEALTH_LABELS[item.health]}`}
              </T>
            </View>
            {/* shows what the server confirmed; it never flips ahead of the answer */}
            <Switch value={item.enabled} disabled={!!block || pending !== null} onValueChange={(enabled) => void change(item, { enabled })} trackColor={{ true: c.accent }} accessibilityLabel={`${item.enabled ? 'Disable' : 'Enable'} ${repoLabel(item)}`} />
          </Row>
        )}
        ListEmptyComponent={
          <ListPlaceholder
            phase={phase}
            error={loadError}
            onRetry={() => getActive().client.realtime.retryNow()}
            title={query ? 'No repository matches.' : 'No repositories yet. Sync to read the repositories CraftOps can reach on GitHub.'}
          />
        }
      />
    </>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  content: { paddingBottom: space[8] },
  summary: { gap: space[4], paddingHorizontal: space[6], paddingVertical: space[5], borderBottomWidth: StyleSheet.hairlineWidth },
  row: { flexWrap: 'nowrap' },
});
