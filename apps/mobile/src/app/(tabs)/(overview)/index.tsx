import { resumeSummary } from '@craftops/contracts';
import { STATE_GROUPS, radius, space, type Tone } from '@craftops/design-tokens';
import { router } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-screens/experimental';

import { EventRow } from '@/components/EventRow';
import { Icon, type IconName } from '@/components/Icon';
import { StatusStrip } from '@/components/StatusStrip';
import { TaskRow } from '@/components/TaskRow';
import { Button, ListPlaceholder, Note, Row, SectionHeader, T, useRefresh } from '@/components/ui';
import { controlBlock } from '@/lib/actions';
import { ROLE_LABELS, formatElapsed, formatUsd, percentOf } from '@/lib/format';
import { confirm, confirmed } from '@/lib/perform';
import { activeWorkers, groupCounts, needsYou, repoLabel, selectEvents, selectLive, selectPhase, selectRepos, selectRuns, selectServer, selectTasks, selectUsage } from '@/lib/selectors';
import { getActive, resync, until, useRealtime } from '@/lib/session';
import { toneColor, useColors } from '@/lib/theme';

const NEEDS_YOU_SHOWN = 20;
const RECENT_EVENTS_SHOWN = 5;
const ELAPSED_TICK_MS = 30_000;
/** Share of a spending limit at which the bar turns to a warning. */
const SPEND_WARN_PERCENT = 80;


function useControlBlock() {
  return controlBlock(getActive().session.device.role, useRealtime(selectLive));
}

function StateLine({ icon, tone, title, detail }: { icon: IconName; tone: Tone; title: string; detail?: string | null }) {
  const c = useColors();
  return (
    <Row accessible accessibilityLabel={detail ? `${title}. ${detail}` : title} style={styles.line}>
      <Icon name={icon} color={toneColor(c, tone)} />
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
        <StateLine icon="pause" tone="warning" title="Automation paused" detail={server.pausedReason ?? 'No new work starts until it is resumed.'} />
      ) : (
        <StateLine icon="circle-check" tone="success" title="Automation running" detail={server.mode === 'demo' ? 'Demo server — agents are simulated.' : null} />
      )}
      {status === 'live' ? (
        <StateLine icon="link" tone="neutral" title="Connected" detail={`Live updates from CraftOps ${server.version}`} />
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
          const title = task ? `#${task.number} ${task.title}` : 'Task not in the current snapshot';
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

function NeedsYou() {
  const tasks = useRealtime(selectTasks);
  const repos = useRealtime(selectRepos);
  const block = useControlBlock();
  const waiting = useMemo(() => needsYou(tasks), [tasks]);
  const repoNames = useMemo(() => new Map(repos.map((repo) => [repo.id, repoLabel(repo)])), [repos]);
  return (
    <>
      <SectionHeader title="Needs you" detail={waiting.length ? String(waiting.length) : undefined} />
      {waiting.length === 0 ? (
        <Row>
          <T variant="secondary" color="textMuted">
            Nothing is waiting on you.
          </T>
        </Row>
      ) : (
        waiting.slice(0, NEEDS_YOU_SHOWN).map((task) => <TaskRow key={task.id} task={task} repo={repoNames.get(task.repoId) ?? 'Unknown repository'} block={block} />)
      )}
      {waiting.length > NEEDS_YOU_SHOWN ? (
        <Row>
          <T variant="secondary" color="textMuted">
            And {waiting.length - NEEDS_YOU_SHOWN} more in Tasks.
          </T>
        </Row>
      ) : null}
    </>
  );
}

function Queue() {
  const tasks = useRealtime(selectTasks);
  const counts = useMemo(() => groupCounts(tasks), [tasks]);
  const c = useColors();
  return (
    <>
      <SectionHeader title="Queue" detail={`${counts.all} tasks`} />
      {STATE_GROUPS.map((group) => (
        <Row
          key={group.id}
          onPress={() => router.navigate({ pathname: '/tasks', params: { group: group.id } })}
          accessibilityLabel={`${group.label}: ${counts[group.id]}`}
          accessibilityHint="Shows these tasks."
        >
          <T style={styles.fill}>{group.label}</T>
          <T color="textMuted" style={styles.tabular}>
            {counts[group.id]}
          </T>
          <Icon name="chevron-right" color={c.textFaint} size={14} />
        </Row>
      ))}
    </>
  );
}

function SpendRow({ label, spent, limit }: { label: string; spent: number; limit: number }) {
  const c = useColors();
  const percent = percentOf(spent, limit);
  const tone: Tone = percent === null || percent < SPEND_WARN_PERCENT ? 'neutral' : percent < 100 ? 'warning' : 'danger';
  const summary = percent === null ? `${formatUsd(spent)}, no limit set` : `${formatUsd(spent)} of ${formatUsd(limit)}, ${percent}% of the limit`;
  return (
    <Row accessible accessibilityLabel={`${label}: ${summary}`}>
      <T style={styles.fill}>{label}</T>
      <T color="textMuted" style={styles.tabular}>
        {percent === null ? formatUsd(spent) : `${formatUsd(spent)} of ${formatUsd(limit)} · ${percent}%`}
      </T>
      {percent === null ? null : (
        <View style={[styles.track, { backgroundColor: c.surfaceActive }]}>
          <View style={[styles.bar, { width: `${Math.min(percent, 100)}%`, backgroundColor: toneColor(c, tone) }]} />
        </View>
      )}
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
    </>
  );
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
    // resuming starts unattended work: say what it sets in motion first
    const agreed = next
      ? confirm('Pause automation?', 'Running agents will be stopped. Tasks keep their place.', 'Pause', 'Keep running')
      : confirm('Start working?', resumeSummary(snapshot?.tasks ?? [], snapshot?.repos ?? []), 'Resume', 'Stay paused');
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
            <Workers />
            <NeedsYou />
            <Queue />
            <Spend />
            <RecentEvents />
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
  tabular: { fontVariant: ['tabular-nums'] },
  track: { flexBasis: '100%', height: space[2], borderRadius: radius.full, overflow: 'hidden' },
  bar: { height: space[2], borderRadius: radius.full },
  pauseBar: { gap: space[4], paddingHorizontal: space[6], paddingVertical: space[5], borderTopWidth: StyleSheet.hairlineWidth },
});
