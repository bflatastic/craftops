import { PRIORITY_LABELS, REPO_LIMITS, REPO_MODE_LABELS, WORK_LABELS, automaticNote, canStartParity, enableNote, grantsMore, parityDraft, parityInput, repoGrants, verifyParity, type ParitySettings, type Repo, type RepoPatch } from '@craftops/contracts';
import { space } from '@craftops/design-tokens';
import { router, Stack } from 'expo-router';
import { useDeferredValue, useMemo, useState } from 'react';
import { Modal, Platform, ScrollView, StyleSheet, Switch, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { FilteredList } from '@/components/FilteredList';
import { StatusStrip } from '@/components/StatusStrip';
import { ActionSheet, Button, IconButton, Input, ListPlaceholder, Note, Row, T, useRefresh, type Choice } from '@/components/ui';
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
const permissions = (mode: Repo['mode']) => `In ${REPO_MODE_LABELS[mode]} mode CraftOps may\n${repoGrants(mode).map((grant) => `• ${grant}`).join('\n')}`;

/** The reference is optional. Leaving it blank grants only the repository permissions shown here. */
function EnableSheet({ repo, research, pending, block, error, onClose, onEnable }: {
  repo: Repo; research: boolean; pending: boolean; block: string | null; error: string | null;
  onClose: () => void; onEnable: (parity?: ParitySettings) => void;
}) {
  const c = useColors();
  const insets = useSafeAreaInsets();
  const [product, setProduct] = useState('');
  const draft = parityDraft(repo);
  const input = research && !repo.parity && product.trim() ? parityInput(repo, { ...draft, product, autoStart: false }) : null;
  const discovery = research && (!!repo.parity || !!input);
  const warning = block ?? error;
  return (
    <Modal animationType="slide" presentationStyle="pageSheet" onRequestClose={pending ? undefined : onClose}>
      <ScrollView
        automaticallyAdjustKeyboardInsets keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag"
        style={{ backgroundColor: c.bg }}
        contentContainerStyle={[styles.enable, { paddingTop: space[5] + (Platform.OS === 'ios' ? 0 : insets.top), paddingBottom: insets.bottom + space[6] }]}
      >
        <View style={styles.heading}>
          <T accessibilityRole="header" weight="semibold" style={styles.fill}>Enable {repoLabel(repo)}?</T>
          <IconButton icon="close" label="Cancel" onPress={onClose} disabled={pending} />
        </View>
        <T variant="secondary">{permissions(repo.mode)}</T>
        <T variant="secondary" color="textMuted">{REPO_LIMITS}</T>
        <Note quiet>{discovery && !repo.autoStart ? 'You choose which issues and pull requests to start.' : enableNote(repo)}</Note>
        {research && (repo.parity ? (
          <Note quiet>{`Discovery for ${repo.parity.product} will resume with its saved settings. ${repo.parity.autoStart && canStartParity({ ...repo, enabled: true }) ? 'New proposals start automatically.' : 'You choose which proposals to start.'}`}</Note>
        ) : (
          <Input label="Reference app (optional)" placeholder="Public product name, e.g. Figma" value={product}
            onChangeText={setProduct} maxLength={100} editable={!pending} autoCorrect={false} clearButtonMode="while-editing"
            helper={`Add a product to keep finding gaps through public web research. Scans use the repository budget and aim for ${draft.target} open gaps. You choose which proposals to start.`}
            error={input && !input.success ? input.error.issues[0]?.message : null} />
        ))}
        {warning ? <Note tone="danger" icon="warning">{warning}</Note> : null}
        <Button variant="primary" label={discovery ? repo.parity ? 'Enable and resume discovery' : 'Enable and find gaps' : 'Enable repository'}
          pending={pending} disabled={!!block || (!!input && !input.success)} onPress={() => onEnable(input?.data)} />
        {input && <Button label="Enable without a reference" disabled={!!block || pending} onPress={() => onEnable()} />}
      </ScrollView>
    </Modal>
  );
}

export default function RepositoriesScreen() {
  const c = useColors();
  const repos = useRealtime(selectRepos);
  const phase = useRealtime(selectPhase);
  const loadError = useRealtime((s) => s.error);
  const research = useRealtime((s) => s.snapshot?.server.mode === 'live');
  const block = controlBlock(getActive().session.device.role, useRealtime(selectLive), 'admin');
  const { refreshControl } = useRefresh(resync);
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  /** id of the repository whose change is in flight, or SYNC */
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [enablingId, setEnablingId] = useState<string | null>(null);

  const sorted = useMemo(() => [...repos].sort(byUse), [repos]);
  const visible = useMemo(() => {
    const terms = deferredQuery.toLowerCase().split(/\s+/).filter(Boolean);
    return terms.length ? sorted.filter((repo) => terms.every((term) => repoLabel(repo).toLowerCase().includes(term))) : sorted;
  }, [sorted, deferredQuery]);
  const enabledCount = useMemo(() => repos.reduce((n, repo) => n + Number(repo.enabled), 0), [repos]);
  const editing = repos.find((repo) => repo.id === editingId) ?? null;
  const enabling = enablingId ? repos.find((repo) => repo.id === enablingId && !repo.enabled) : null;

  const run = async (id: string, call: () => Promise<unknown>, done: string) => {
    setPending(id);
    setError(null);
    setError(await confirmed(call, done));
    setPending(null);
  };

  const change = async (repo: Repo, patch: RepoPatch) => {
    if (block || pending !== null) return;
    const name = repoLabel(repo);
    // Enabling is confirmed by EnableSheet. A later increase in permissions still needs its own confirmation.
    if (!patch.enabled && grantsMore(repo, patch)) {
      const mode = patch.mode ?? repo.mode;
      const agreed = patch.autoStart
        ? confirm(`Set ${name} to ${WORK_LABELS.automatic}?`, automaticNote(repo, getActive().client.realtime.getState().snapshot?.tasks ?? []), `Set to ${WORK_LABELS.automatic}`, 'Not now')
        : confirm(`Allow draft pull requests in ${name}?`, `${permissions(mode)}\n\n${REPO_LIMITS}`, 'Allow draft PRs', 'Not now');
      if (!(await agreed)) return;
    }
    await run(
      repo.id,
      async () => {
        const saved = await getActive().client.api.patchRepo(repo.id, patch);
        if (patch.enabled && saved.enabled) setEnablingId(null);
        if (patch.parity !== undefined) verifyParity(saved, patch.parity);
        // the row shows what the server confirmed: stay pending until the store has it
        const keys = Object.keys(patch) as (keyof RepoPatch)[];
        const savedParity = patch.parity === undefined ? undefined : JSON.stringify(saved.parity);
        await until((s) => {
          const shown = s.snapshot?.repos.find((r) => r.id === repo.id);
          return s.status !== 'live' || !shown || keys.every((key) => key === 'parity' ? JSON.stringify(shown.parity) === savedParity : shown[key] === saved[key]);
        });
      },
      patch.parity ? `Enabled ${name} with continuous discovery for ${patch.parity.product}.` : `Updated ${name}.`,
    );
  };

  const choices: Choice[] = editing
    ? [
        ...(editing.enabled && research ? [{
          id: 'compare', label: editing.parity ? 'Manage continuous discovery' : 'Set a reference app',
          onPress: () => router.push({ pathname: '/compare', params: { repo: editing.id, continuous: '1' } }),
        }] : []),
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
      {enabling && <EnableSheet key={enabling.id} repo={enabling} research={research} pending={pending !== null} block={block} error={error}
        onClose={() => { setEnablingId(null); setError(null); }}
        onEnable={(parity) => void change(enabling, { enabled: true, ...(parity && { parity }) })} />}
      <FilteredList
        filters={{ query: deferredQuery }}
        data={visible}
        keyExtractor={keyOf}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.content}
        refreshControl={refreshControl}
        ListHeaderComponent={
          <View style={{ backgroundColor: c.bg }}>
            <StatusStrip />
            <View style={[styles.summary, { borderBottomColor: c.border }]}>
              {error && !enabling ? (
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
          <Row style={styles.row} onPress={() => setEditingId(item.id)} accessibilityLabel={`${repoLabel(item)}, ${workLabel(item)}, ${REPO_MODE_LABELS[item.mode]}, ${PRIORITY_LABELS[item.priority]} priority, ${HEALTH_LABELS[item.health]}`} accessibilityHint="Opens work, reference app, mode and priority settings.">
            <View style={styles.fill}>
              <T numberOfLines={1} ellipsizeMode="middle">
                {repoLabel(item)}
              </T>
              <T variant="secondary" color={item.health === 'ok' || item.health === 'unknown' ? 'textMuted' : 'warning'}>
                {workLabel(item)} · {REPO_MODE_LABELS[item.mode]} · {PRIORITY_LABELS[item.priority]}
                {item.health === 'ok' ? '' : ` · ${HEALTH_LABELS[item.health]}`}
              </T>
              {item.enabled && item.parity && <T variant="caption" color="accent" numberOfLines={1}>Discovery · {item.parity.product}</T>}
            </View>
            {/* shows what the server confirmed; it never flips ahead of the answer */}
            <Switch value={item.enabled} disabled={!!block || pending !== null} onValueChange={(enabled) => {
              if (!enabled) return void change(item, { enabled: false });
              setError(null);
              setEnablingId(item.id);
            }} trackColor={{ true: c.accent }} accessibilityLabel={`${item.enabled ? 'Disable' : 'Enable'} ${repoLabel(item)}`} />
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
  heading: { flexDirection: 'row', alignItems: 'center', gap: space[4] },
  enable: { paddingHorizontal: space[6], gap: space[5] },
  fill: { flex: 1 },
  content: { paddingBottom: space[8] },
  summary: { gap: space[4], paddingHorizontal: space[6], paddingVertical: space[5], borderBottomWidth: StyleSheet.hairlineWidth },
  row: { flexWrap: 'nowrap' },
});
