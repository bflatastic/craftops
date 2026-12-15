import { accepted } from '@craftops/api-client';
import { resumeSummary, taskRef, type Task } from '@craftops/contracts';
import { STATE_GROUPS, accountsByProvider, limitTone, space, type Tone } from '@craftops/design-tokens';
import { router } from 'expo-router';
import { Fragment, useEffect, useMemo, useState } from 'react';
import { ScrollView, StyleSheet, View, useWindowDimensions } from 'react-native';
import { SafeAreaView } from 'react-native-screens/experimental';

import { AccountUsage } from '@/components/AccountUsage';
import { CraftOpsIcon } from '@/components/CraftOpsIcon';
import { EventRow } from '@/components/EventRow';
import { Icon, type IconName } from '@/components/Icon';
import { StatusStrip } from '@/components/StatusStrip';
import { TaskRow } from '@/components/TaskRow';
import { ActionSheet, Bar, Button, ListPlaceholder, NavRow, Note, Row, SectionHeader, T, useRefresh } from '@/components/ui';
import { controlBlock } from '@/lib/actions';
import { ROLE_LABELS, formatElapsed, formatUsd, percentOf } from '@/lib/format';
import { confirm, confirmed } from '@/lib/perform';
import { TASK_QUEUES, activeWorkers, groupCounts, needsYou, pickable, repoLabel, reposById, selectAccounts, selectEvents, selectLive, selectPhase, selectQueueRepos, selectRunningTasks, selectRuns, selectServer, selectTasks, selectUsage, type GroupFilter, type QueueRepo } from '@/lib/selectors';
import { getActive, resync, until, useRealtime } from '@/lib/session';
import { toneColor, useColors } from '@/lib/theme';

const TASKS_SHOWN = 3;
const RECENT_EVENTS_SHOWN = 5;
const ELAPSED_TICK_MS = 30_000;
const openQueue = (group: GroupFilter) => router.navigate({ pathname: '/tasks', params: { group, from: 'overview' } });

function useControlBlock() {
  return controlBlock(getActive().session.device.role, useRealtime(selectLive));
}

function StateLine({ icon, tone, title, detail }: { icon: IconName | 'craftops'; tone: Tone; title: string; detail?: string | null }) {
  const c = useColors();
  return (
    <Row accessible accessibilityLabel={detail ? `${title}. ${detail}` : title} style={styles.line}>
      {icon === 'craftops' ? <CraftOpsIcon size={20} /> : <Icon name={icon} color={toneColor(c, tone)} />}
      <View style={styles.fill}>
        <T>{title}</T>
        {detail ? (
          <T variant="secondary" color="textMuted">
            {detail}
          </T>
        ) : null}
      </View>
    </Row>
  );
}

function Status() {
  const server = useRealtime(selectServer);
  const status = useRealtime((s) => s.status);
  const error = useRealtime((s) => s.error);
  if (!server) return null;
  return (
    <>
      {server.paused ? (
        <StateLine icon="pause" tone="warning" title="Automation paused" detail={server.pausedReason ?? 'Nothing runs until it is resumed, including tasks you started.'} />
      ) : (
        <StateLine icon="circle-check" tone="success" title="Automation running" detail={server.mode === 'demo' ? 'Demo server — agents are simulated.' : null} />
      )}
      {status === 'live' ? (
        <StateLine icon="craftops" tone="neutral" title="Connected" detail={`Live updates from CraftOps ${server.version}`} />
      ) : (
        <StateLine icon="offline" tone="warning" title={status === 'connecting' ? 'Reconnecting' : 'Offline'} detail={error} />
      )}
    </>
  );
}

function Workers() {
  const runs = useRealtime(selectRuns);
  const tasks = useRealtime(selectTasks);
  const slots = useRealtime((s) => s.snapshot?.server.slots);
  const workers = useMemo(() => activeWorkers(runs, tasks), [runs, tasks]);
  const [now, setNow] = useState(Date.now);
  const ticking = workers.length > 0;
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), ELAPSED_TICK_MS);
    return () => clearInterval(timer);
  }, [ticking]);
  const c = useColors();

  return (
    <>
      <SectionHeader title="Agents" detail={slots ? `${slots.aiActive} of ${slots.aiLimit} agents` : undefined} />
      {workers.length === 0 ? (
        <Row>
          <T variant="secondary" color="textMuted">
            No agents are running.
          </T>
        </Row>
      ) : (
        workers.map(({ run, task }) => {
          const title = task ? `${taskRef(task)} ${task.title}` : 'Task not in the current snapshot';
          const meta = `${ROLE_LABELS[run.role]} · ${formatElapsed(now - Date.parse(run.startedAt))}`;
          return (
            <Row
              key={run.id}
              onPress={task ? () => router.push({ pathname: '/tasks/[id]', params: { id: task.id } }) : undefined}
              accessible
              accessibilityLabel={`${ROLE_LABELS[run.role]}, running for ${formatElapsed(now - Date.parse(run.startedAt))}. ${title}`}
              accessibilityHint={task ? 'Opens the task.' : undefined}
              style={styles.line}
            >
              <Icon name="agent" color={c.accentText} />
              <View style={styles.fill}>
                <T numberOfLines={2}>{title}</T>
                <T variant="secondary" color="textMuted" style={styles.tabular}>
                  {meta}
                </T>
              </View>
            </Row>
          );
        })
      )}
    </>
  );
}

/** A capped list of tasks under a heading: how many there are, the first of them, and where the rest is. */
function TaskSection({ title, tasks, empty, group }: { title: string; tasks: Task[]; empty: string; group: 'needs-you' | 'not-started' }) {
  const repos = reposById(useRealtime(selectQueueRepos));
  const block = useControlBlock();
  return (
    <>
      <SectionHeader title={title} detail={tasks.length ? String(tasks.length) : undefined} />
      {tasks.length === 0 ? (
        <Row>
          <T variant="secondary" color="textMuted">
            {empty}
          </T>
        </Row>
      ) : (
        tasks.slice(0, TASKS_SHOWN).map((task) => {
          const repo = repos.get(task.repoId);
          return <TaskRow key={task.id} task={task} repo={repo ? repoLabel(repo) : 'Unknown repository'} block={block} startable={group === 'not-started'} />;
        })
      )}
      {tasks.length > TASKS_SHOWN ? (
        <Row onPress={() => openQueue(group)} accessibilityLabel={`${title}. Show all ${tasks.length} tasks.`}>
          <T variant="secondary" color="accent">
            Show all {tasks.length} tasks
          </T>
        </Row>
      ) : null}
    </>
  );
}

/** Asks for a repository's planning documents to be read. What they still ask for comes back as features to pick. */
function FindFeatures({ repos }: { repos: QueueRepo[] }) {
  const block = useControlBlock();
  const [choosing, setChoosing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const find = async (repo: QueueRepo) => setError(await confirmed(async () => accepted(await getActive().client.api.readRoadmap(repo.id)), `Reading the roadmap documents of ${repoLabel(repo)}.`));
  return (
    <>
      <NavRow label="Plan tasks" description="Describe a goal and choose which tasks to start." onPress={() => router.push({ pathname: '/new-task', params: { type: 'plan' } })} />
      <NavRow label="Find features" description={error ?? 'Reads a repository’s roadmap, parity, TODO and plan documents and lists what is still to build. You pick which to start.'} onPress={() => setChoosing(true)} />
      <NavRow label="Compare reference app" description="Find missing features or keep the roadmap filled with continuous discovery." onPress={() => router.push('/compare')} />
      {choosing ? (
        <ActionSheet
          title="Find features"
          message={block ?? 'One agent run reads the documents of the repository you choose. Nothing is written to GitHub.'}
          choices={block ? [] : repos.map((repo) => ({ id: repo.id, label: repoLabel(repo), onPress: () => void find(repo) }))}
          onClose={() => setChoosing(false)}
        />
      ) : null}
    </>
  );
}

/** What was found and waits for a go-ahead: issues and pull requests where the user picks the work, features everywhere. */
function Work() {
  const tasks = useRealtime(selectTasks);
  const repos = useRealtime(selectQueueRepos);
  const running = useRealtime(selectRunningTasks);
  const counts = useMemo(() => groupCounts(tasks, null, repos, running), [tasks, repos, running]);
  const attention = useMemo(() => needsYou(tasks), [tasks]);
  const waiting = useMemo(() => pickable(tasks, repos), [tasks, repos]);
  const enabled = useMemo(() => repos.filter((repo) => repo.enabled), [repos]);
  return (
    <>
      <SectionHeader title="Quick filters" />
      <QueueLinks counts={counts} shortcuts />
      <TaskSection title="Needs you" tasks={attention} group="needs-you" empty="Nothing is waiting on you." />
      <Workers />
      <TaskSection
        title="Pick what to work on"
        tasks={waiting}
        group="not-started"
        empty={enabled.some((repo) => !repo.autoStart) ? 'Nothing is waiting to be started. New issues and pull requests show up here.' : 'Issues and pull requests start by themselves in your repositories. Features wait here until you pick them.'}
      />
      <FindFeatures repos={enabled} />
      <SectionHeader title="Queue" detail={`${counts.all} tasks`} />
      <QueueLinks counts={counts} />
    </>
  );
}

/** Nothing is enabled yet: the first screen says where to begin. */
function GetStarted() {
  return (
    <>
      <SectionHeader title="Get started" />
      <NavRow label="Choose a repository" description="Nothing is switched on yet. Once you enable a repository, its open issues and pull requests are listed here, and Find features lists what its roadmap documents still ask for. Nothing starts until you pick it." onPress={() => router.push('/repositories')} />
    </>
  );
}

function QueueLinks({ counts, shortcuts = false }: { counts: ReturnType<typeof groupCounts>; shortcuts?: boolean }) {
  const { width, fontScale } = useWindowDimensions();
  const columns = shortcuts && width >= 350 * fontScale;
  const c = useColors();
  return (
    <View style={columns && styles.grid}>
      {(shortcuts ? TASK_QUEUES : STATE_GROUPS).map((group) => (
        <Row
          key={group.id}
          style={columns && styles.shortcut}
          onPress={() => openQueue(group.id)}
          accessibilityLabel={`${group.label}: ${counts[group.id]}`}
          accessibilityHint="Shows these tasks."
        >
          <T variant={shortcuts ? 'secondary' : 'body'} style={styles.fill}>{group.label}</T>
          <T variant={shortcuts ? 'secondary' : 'body'} color={shortcuts && counts[group.id] ? 'accent' : 'textMuted'} style={styles.tabular}>
            {counts[group.id]}
          </T>
          <Icon name="chevron-right" color={c.textFaint} size={14} />
        </Row>
      ))}
    </View>
  );
}

function SpendRow({ label, spent, limit }: { label: string; spent: number; limit: number }) {
  const percent = percentOf(spent, limit);
  const summary = percent === null ? `${formatUsd(spent)}, no limit set` : `${formatUsd(spent)} of ${formatUsd(limit)}, ${percent}% of the limit`;
  return (
    <Row accessible accessibilityLabel={`${label}: ${summary}`}>
      <T style={styles.fill}>{label}</T>
      <T color="textMuted" style={styles.tabular}>
        {percent === null ? formatUsd(spent) : `${formatUsd(spent)} of ${formatUsd(limit)} · ${percent}%`}
      </T>
      {percent === null ? null : <Bar percent={percent} tone={limitTone(percent)} />}
    </Row>
  );
}

function Spend() {
  const usage = useRealtime(selectUsage);
  if (!usage) return null;
  return (
    <>
      <SectionHeader title="Spend" detail={usage.estimated ? 'Includes estimates' : undefined} />
      <SpendRow label="Today" spent={usage.todayUsd} limit={usage.dailyLimitUsd} />
      <SpendRow label="This month" spent={usage.monthUsd} limit={usage.monthlyLimitUsd} />
      <NavRow label="Model performance" description="Compare approvals, time and tokens by repository." onPress={() => router.push('/performance')} />
    </>
  );
}

const openAccounts = () => router.push('/accounts');

/** What each subscription has left, provider by provider; nothing where work runs on keys. */
function PlanUsage() {
  const accounts = useRealtime(selectAccounts);
  const groups = useMemo(() => accountsByProvider(accounts), [accounts]);
  return groups.map((group) => (
    <Fragment key={group.provider}>
      <SectionHeader title={`${group.label} usage`} />
      {group.accounts.map((account) => (
        <AccountUsage key={account.id} account={account} onPress={openAccounts} hint="Opens the accounts." />
      ))}
    </Fragment>
  ));
}

function RecentEvents() {
  const events = useRealtime(selectEvents);
  const c = useColors();
  return (
    <>
      <SectionHeader title="Recent" />
      {events.slice(0, RECENT_EVENTS_SHOWN).map((event) => (
        <EventRow key={event.id} event={event} />
      ))}
      <Row onPress={() => router.navigate('/activity')} accessibilityLabel="All activity">
        <T style={styles.fill}>All activity</T>
        <Icon name="chevron-right" color={c.textFaint} size={14} />
      </Row>
    </>
  );
}

/** The global kill switch, pinned in thumb reach. It stays pending until the server's own state shows the change. */
function PauseBar() {
  const c = useColors();
  const paused = useRealtime((s) => s.snapshot?.server.paused ?? false);
  const block = useControlBlock();
  // the direction that was asked for: `paused` flips before the wait ends, and the label must not flip with it
  const [pending, setPending] = useState<'Pausing…' | 'Resuming…' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const toggle = async () => {
    const next = !paused;
    const { api, realtime } = getActive().client;
    const { snapshot } = realtime.getState();
    // resuming lets agent runs start again: say which first
    const agreed = next
      ? confirm('Pause automation?', 'Running agents will be stopped. Tasks keep their place.', 'Pause', 'Keep running')
      : confirm('Resume automation?', resumeSummary(snapshot?.tasks ?? [], snapshot?.repos ?? []), 'Resume', 'Stay paused');
    if (!(await agreed)) return;
    setError(null);
    setPending(next ? 'Pausing…' : 'Resuming…');
    const failure = await confirmed(() => (next ? api.pause() : api.resume()), next ? 'Automation paused.' : 'Automation resumed.');
    if (!failure) await until((s) => s.status !== 'live' || s.snapshot?.server.paused === next);
    setPending(null);
    setError(failure);
  };

  return (
    <SafeAreaView edges={{ bottom: true, left: true, right: true }} style={{ backgroundColor: c.bg }}>
      <View style={[styles.pauseBar, { borderTopColor: c.border }]}>
        {error ? (
          <Note tone="danger" icon="warning">
            {error}
          </Note>
        ) : block ? (
          <Note>{block}</Note>
        ) : null}
        <Button
          variant={paused ? 'primary' : 'secondary'}
          label={pending ?? (paused ? 'Resume automation' : 'Pause automation')}
          hint={paused ? 'Lets agents start work again.' : 'Stops running agents. Asks for confirmation first.'}
          pending={pending !== null}
          disabled={block !== null}
          onPress={() => void toggle()}
        />
      </View>
    </SafeAreaView>
  );
}

export default function OverviewScreen() {
  const phase = useRealtime(selectPhase);
  const error = useRealtime((s) => s.error);
  const started = useRealtime((s) => s.snapshot?.repos.some((repo) => repo.enabled) ?? false);
  const { refreshControl } = useRefresh(resync);

  return (
    <View style={styles.fill}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        stickyHeaderIndices={[0]}
        contentContainerStyle={styles.content}
        refreshControl={refreshControl}
      >
        <StatusStrip />
        {phase === 'ready' ? (
          <>
            <Status />
            {started ? <NavRow label="Workspace" description="Follow tasks, agents and blockers across repositories." onPress={() => router.push('/workspace')} /> : null}
            <NavRow label="Merged PRs" description="All recorded merges and totals by repository." onPress={() => router.push('/merged')} />
            {started ? (
              <>
                <Work />
                <PlanUsage />
                <Spend />
                <RecentEvents />
              </>
            ) : (
              <GetStarted />
            )}
          </>
        ) : (
          <ListPlaceholder phase={phase} error={error} onRetry={() => getActive().client.realtime.retryNow()} title="" />
        )}
      </ScrollView>
      {phase === 'ready' ? <PauseBar /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  content: { paddingBottom: space[8] },
  line: { flexWrap: 'nowrap', alignItems: 'flex-start' },
  grid: { flexDirection: 'row', flexWrap: 'wrap' },
  shortcut: { width: '50%', columnGap: space[2], paddingVertical: space[3] },
  tabular: { fontVariant: ['tabular-nums'] },
  pauseBar: { gap: space[4], paddingHorizontal: space[6], paddingVertical: space[5], borderTopWidth: StyleSheet.hairlineWidth },
});
