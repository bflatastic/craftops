import { accepted } from '@craftops/api-client';
import { canStartParity, isTerminal, latestComparison, parityBacklog, parityDraft, parityInput, paritySummary, ReferenceApp, verifyParity, type ParitySettings, type Repo, type Task } from '@craftops/contracts';
import { space } from '@craftops/design-tokens';
import { router, useLocalSearchParams } from 'expo-router';
import { useMemo, useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';

import { Button, Input, NavRow, Note, PickerSheet, SwitchRow, T } from '@/components/ui';
import { controlBlock } from '@/lib/actions';
import { confirmed } from '@/lib/perform';
import { repoLabel, selectLive, selectRepos, selectRunningTasks, selectServer, selectTasks } from '@/lib/selectors';
import { getActive, useRealtime } from '@/lib/session';

function ResearchForm({ repo, tasks, continuous }: { repo: Repo; tasks: Task[]; continuous: boolean }) {
  const server = useRealtime(selectServer);
  const role = getActive().session.device.role;
  const live = useRealtime(selectLive);
  const admin = controlBlock(role, live, 'admin');
  const history = useMemo(() => tasks.filter((task) => task.repoId === repo.id && task.kind === 'roadmap' && !task.planRequest), [tasks, repo.id]);
  const previous = latestComparison(history, repo.id);
  const [draft, setDraft] = useState(() => ({ ...parityDraft(repo, previous), repeat: continuous || !!repo.parity }));
  const edit = (patch: Partial<typeof draft>) => setDraft((saved) => ({ ...saved, ...patch }));
  const { product, focus, repeat } = draft;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = history.find((t) => !isTerminal(t.state));
  const input = ReferenceApp.safeParse({ product, focus });
  const settings = parityInput(repo, draft);
  const saved = repo.parity;
  const backlog = useMemo(() => saved ? parityBacklog(tasks, repo.id, saved.product, saved.focus) : [], [tasks, saved?.product, saved?.focus, repo.id]);
  const summary = paritySummary(repo, history, backlog.length, !!server?.paused, useRealtime(selectRunningTasks));
  const gate = repeat ? admin : controlBlock(role, live);
  const disabled = gate ?? (server?.mode === 'demo' ? 'Comparisons require a live server. Demo agents cannot search the web.'
    : !repeat && current ? 'This repository already has a roadmap task in progress.' : null);
  const save = async (parity: ParitySettings | null) => {
    if (pending || admin) return;
    setPending(true);
    setError(await confirmed(async () => verifyParity(await getActive().client.api.patchRepo(repo.id, { parity }), parity),
      parity ? 'Continuous discovery saved.' : 'Discovery stopped. Proposals are unchanged.'));
    setPending(false);
  };
  const start = async () => {
    if (pending || disabled || !input.success) return;
    if (repeat) return settings.success ? save(settings.data) : undefined;
    setPending(true);
    setError(null);
    let id = '';
    const failure = await confirmed(async () => {
      id = accepted(await getActive().client.api.compareReference(repo.id, input.data)).taskId;
    }, 'Comparison queued.');
    if (failure) {
      setPending(false);
      setError(failure);
    } else router.replace({ pathname: '/tasks/[id]', params: { id } });
  };
  const related = summary?.task ?? current ?? previous;
  const open = (id: string) => router.push({ pathname: '/tasks/[id]', params: { id } });
  return (
    <>
      {saved && summary && <View style={styles.fields}>
        <T>{summary.label} · {backlog.length} / {saved.target} open gaps</T>
        <T variant="secondary" color="textMuted">{summary.detail}</T>
        {!!repo.parityStatus?.areas?.length && <T variant="secondary" color="textMuted">Pass {repo.parityStatus.round} · {repo.parityStatus.areas.length} mapped areas</T>}
        {summary.nextAt && <T variant="secondary" color="textMuted">Next check after {new Date(summary.nextAt).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}</T>}
        {!admin && <Button label="Stop discovery" disabled={pending} onPress={() => void save(null)} />}
      </View>}
      {related && <NavRow label={current ? 'Open current task' : 'Last comparison'} description={related.title} onPress={() => open(related.id)} />}
      <View style={styles.fields}>
        <Input label="Reference app" placeholder="Product and optional version" value={product} maxLength={100} onChangeText={(product) => edit({ product })} editable={!pending} />
        <Input label="Focus (optional)" placeholder="For example, vector export" value={focus} maxLength={180} onChangeText={(focus) => edit({ focus })} editable={!pending} helper="Use public search terms. Leave blank to explore the whole product." />
      </View>
      <SwitchRow label="Keep finding gaps" value={repeat} onChange={(repeat) => edit({ repeat })} disabled={pending}
        description={repeat ? 'Explore another area each pass with the repository budget. Up to 24 passes a day.' : 'One read-only comparison against public sources. You pick which features to start.'} />
      {repeat && <>
        <View style={styles.fields}>
          <Input label="Open gap target" keyboardType="number-pad" value={draft.target} onChangeText={(target) => edit({ target })} editable={!pending}
            helper="10–500 proposals and active features. Scans resume as the backlog drops." error={input.success && !settings.success ? 'Choose a whole number from 10 to 500.' : null} />
        </View>
        <SwitchRow label="Start new proposals automatically" value={canStartParity(repo) && draft.autoStart}
          onChange={(autoStart) => edit({ autoStart })} disabled={pending || !canStartParity(repo)}
          description={canStartParity(repo) ? 'New proposals enter the low-priority queue with the usual review and merge rules.' : 'Requires Automatic work and Draft PRs in Repositories.'} />
      </>}
      <View style={styles.fields}>
        {!repeat && saved && <Note quiet>One-time scans leave continuous discovery running.</Note>}
        {server?.paused && <Note quiet>Automation is paused. Research will wait until you resume it.</Note>}
        {error ? <Note tone="danger" icon="warning">{error}</Note> : disabled ? <Note quiet>{disabled}</Note> : !input.success && product ? <Note quiet>{input.error.issues[0]!.message}</Note> : null}
        <Button label={repeat ? saved ? 'Save discovery settings' : 'Start continuous discovery' : 'Start comparison'} variant="primary" pending={pending} disabled={!!disabled || !input.success || (repeat && !settings.success)} onPress={() => void start()} />
      </View>
      {backlog.slice(-4).reverse().map((t) => <NavRow key={t.id} label={t.title} description={t.startedAt ? 'Open feature' : 'Review proposal'} onPress={() => open(t.id)} />)}
    </>
  );
}

export default function CompareScreen() {
  const params = useLocalSearchParams<{ repo?: string; continuous?: string }>();
  const repos = useRealtime(selectRepos).filter((r) => r.enabled);
  const tasks = useRealtime(selectTasks);
  const [picked, setPicked] = useState(params.repo ?? '');
  const [show, setShow] = useState(false);
  const repo = repos.find((r) => r.id === picked) ?? repos.find((r) => r.parity) ?? (repos.length === 1 ? repos[0] : undefined);
  return (
    <ScrollView contentInsetAdjustmentBehavior="automatic" automaticallyAdjustKeyboardInsets keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
      {repos.length > 0 ? (
        <NavRow label="Repository" description={repo ? repoLabel(repo) : 'Choose a repository'} onPress={() => setShow(true)} />
      ) : <NavRow label="Enable a repository first" onPress={() => router.push('/repositories')} />}
      {repo && <ResearchForm key={repo.id + JSON.stringify(repo.parity)} repo={repo} tasks={tasks} continuous={params.continuous === '1' && params.repo === repo.id} />}
      {show && <PickerSheet title="Repository" value={repo?.id ?? ''} options={repos.map((r) => ({ id: r.id, label: repoLabel(r) }))} onChange={setPicked} onClose={() => setShow(false)} />}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { gap: space[6], paddingVertical: space[6] },
  fields: { gap: space[5], paddingHorizontal: space[6] },
});
