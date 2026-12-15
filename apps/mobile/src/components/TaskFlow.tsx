import { runActivity, taskRef, taskWait, type Run } from '@craftops/contracts';
import { radius, space, type Tone } from '@craftops/design-tokens';
import { Stack, router } from 'expo-router';
import { memo, useMemo, useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';

import { ROLE_LABELS, formatElapsed, formatSyncTime, shortSha } from '@/lib/format';
import { displayState, repoLabel, reposById, selectLive, selectRepos, selectRunningRun, selectTask, selectTasks } from '@/lib/selectors';
import { resync, useRealtime } from '@/lib/session';
import { useTaskDetail } from '@/lib/task-detail';
import { toneColor, useColors } from '@/lib/theme';
import { PREVIEW_SIZE, taskFlow, type TaskLink } from '@/lib/workspace';

import { FlowBranch } from './FlowBranch';
import { Icon, type IconName } from './Icon';
import { RunWork } from './RunWork';
import { StatusStrip } from './StatusStrip';
import { Button, ListPlaceholder, Note, Row, StatusBadge, T, useRefresh } from './ui';

const RUN_STATE = {
  running: { label: 'Running', icon: 'loader', tone: 'accent' },
  succeeded: { label: 'Succeeded', icon: 'circle-check', tone: 'success' },
  failed: { label: 'Failed', icon: 'circle-x', tone: 'danger' },
  cancelled: { label: 'Cancelled', icon: 'ban', tone: 'neutral' },
  timeout: { label: 'Timed out', icon: 'clock', tone: 'warning' },
} satisfies Record<Run['status'], { label: string; icon: IconName; tone: Tone }>;

const chat = (id: string) => router.push({ pathname: '/chat/[id]', params: { id } });

function LinkNode({ item, onSelect, last }: { item: TaskLink; onSelect: (id: string) => void; last: boolean }) {
  const c = useColors();
  const target = useRealtime((s) => selectTask(s, item.id));
  return (
    <FlowBranch last={last}>
      <Row onPress={() => onSelect(item.id)} style={styles.link} accessibilityHint="Opens this task’s flow. Go back to return here.">
        <View style={styles.summary}>
          <T variant="caption" color={item.relation === 'Blocked by' ? 'warning' : 'textMuted'} weight="medium">{item.relation}</T>
          <T weight="medium" numberOfLines={2}>{target ? `${taskRef(target)} ${target.title}` : `Load task ${item.id.slice(0, 8)}`}</T>
          {target && <StatusBadge state={displayState(target)} />}
        </View>
        <Icon name="chevron-right" size={15} color={c.textMuted} />
      </Row>
    </FlowBranch>
  );
}

const RunNode = memo(function RunNode({ run, hasLog, last }: { run: Run; hasLog: boolean; last: boolean }) {
  const c = useColors();
  const status = RUN_STATE[run.status];
  const active = run.status === 'running';
  const live = useRealtime(selectLive);
  const name = run.stage === 'revising' ? 'Revision agent' : ROLE_LABELS[run.role];
  const model = run.provider === 'none' ? null : run.model || run.provider;
  const note = runActivity(run);
  const duration = formatElapsed(Date.parse(run.endedAt ?? run.heartbeatAt) - Date.parse(run.startedAt));
  return (
    <FlowBranch last={last} active={active}>
      <View style={styles.run}>
        <View style={styles.line}>
          <Icon name={status.icon} color={toneColor(c, status.tone)} size={16} />
          <T variant="secondary" weight="medium">{status.label}</T>
          <T variant="caption" color="textMuted">{duration}</T>
        </View>
        <T weight="semibold">{name}</T>
        <T variant="caption" color="textMuted">{[model, run.sha && shortSha(run.sha), formatSyncTime(Date.parse(run.startedAt), Date.now())].filter(Boolean).join(' · ')}</T>
        {note ? <T variant="secondary" numberOfLines={3} color="textMuted">{note}</T> : null}
        {active ? <Button label="Follow live output" disabled={!live} onPress={() => chat(run.taskId)} /> : hasLog ? <RunWork run={run} /> : null}
      </View>
    </FlowBranch>
  );
});

/** Large roadmaps and retry histories stay compact until the user expands that branch. */
function Branches<TItem extends { id: string }>({ title, icon, items, render }: {
  title: string;
  icon: IconName;
  items: TItem[];
  render: (item: TItem, last: boolean) => React.ReactNode;
}) {
  const c = useColors();
  const [expanded, setExpanded] = useState(false);
  if (!items.length) return null;
  const canExpand = items.length > PREVIEW_SIZE;
  return (
    <>
      <Row
        style={styles.heading}
        onPress={canExpand ? () => setExpanded(!expanded) : undefined}
        accessibilityState={canExpand ? { expanded } : undefined}
      >
        <Icon name={icon} color={c.textMuted} size={17} />
        <T variant="secondary" color="textMuted" accessibilityRole="header" weight="semibold" style={styles.fill}>{title} · {items.length}</T>
        {canExpand ? <T variant="secondary" color="accentText">{expanded ? 'Show less' : 'Show all'}</T> : null}
      </Row>
      {(expanded ? items : items.slice(0, PREVIEW_SIZE)).map((item, index) => render(item, index === items.length - 1))}
      {canExpand && !expanded ? (
        <FlowBranch last>
          <Row onPress={() => setExpanded(true)} style={styles.link}>
            <T variant="secondary" color="accentText" style={styles.fill}>Show {items.length - PREVIEW_SIZE} more</T>
            <Icon name="chevron-down" size={14} color={c.accentText} />
          </Row>
        </FlowBranch>
      ) : null}
    </>
  );
}

/** Only this focused task loads full history. The map itself works from the lightweight snapshot. */
export function TaskFlow({ id, onSelect }: { id: string; onSelect: (id: string) => void }) {
  const c = useColors();
  const { live, task, detail, loadError, load } = useTaskDetail(id);
  const tasks = useRealtime(selectTasks);
  const repos = reposById(useRealtime(selectRepos));
  const active = useRealtime((s) => selectRunningRun(s, id));
  const flow = useMemo(() => task && taskFlow(task, tasks, detail, active), [task, tasks, detail, active]);
  const { refreshControl } = useRefresh(async () => (await resync()) && load());
  if (!task || !flow) {
    return (
      <ScrollView contentInsetAdjustmentBehavior="automatic" refreshControl={refreshControl}>
        <StatusStrip />
        <ListPlaceholder phase={!live ? 'ready' : loadError ? 'error' : 'loading'} error={loadError} onRetry={() => void load()} title="Reconnect to see this task’s flow." />
      </ScrollView>
    );
  }
  const repo = repos.get(task.repoId);
  const link = (item: TaskLink, last: boolean) => <LinkNode key={item.id} item={item} last={last} onSelect={onSelect} />;
  return (
    <>
      <Stack.Screen options={{ title: `Flow · ${taskRef(task)}` }} />
      <ScrollView contentInsetAdjustmentBehavior="automatic" stickyHeaderIndices={[0]} refreshControl={refreshControl}>
        <StatusStrip />
        <View style={styles.content}>
          <View style={[styles.root, { backgroundColor: c.surface, borderColor: c.borderStrong }]}>
            {repo && (
              <Row style={styles.repository} onPress={() => router.push({ pathname: '/workspace', params: { repo: task.repoId } })} accessibilityHint="Opens this repository in the workspace.">
                <Icon name="repository" color={c.accentText} />
                <T variant="secondary" color="accentText" numberOfLines={1} ellipsizeMode="middle" style={styles.fill}>{repoLabel(repo)}</T>
                <Icon name="chevron-right" color={c.textFaint} size={14} />
              </Row>
            )}
            <View style={styles.run}>
              <T weight="semibold" accessibilityRole="header">{task.title}</T>
              <StatusBadge state={displayState(task)} wait={taskWait(task, active)} plan={!!task.planRequest} />
              {task.branch ? <T variant="mono" numberOfLines={1} ellipsizeMode="middle" color="textMuted">{task.branch}</T> : null}
              {task.stateReason ? <T variant="secondary" color="textMuted">{task.stateReason}</T> : null}
              <View style={styles.line}>
                <Button label="Open task" variant="primary" hint="See checks, files and task controls." style={styles.button} onPress={() => router.push({ pathname: '/tasks/[id]', params: { id } })} />
                <Button label="Chat" hint="Read and direct the agent." disabled={!live} style={styles.button} onPress={() => chat(id)} />
              </View>
            </View>
          </View>
          <Branches icon="lock" title="Prerequisites" items={flow.upstream} render={link} />
          <Branches icon="agent" title="Agent runs, latest first" items={flow.runs} render={(run, last) => <RunNode key={run.id} run={run} hasLog={flow.logs.has(run.id)} last={last} />} />
          {!flow.historyLoaded ? (
            <View style={styles.note}>
              {live && loadError ? (
                <>
                  <Note tone="danger" icon="warning">{loadError}</Note>
                  <Button label="Retry" onPress={() => void load()} />
                </>
              ) : (
                <Note quiet>{live ? 'Loading agent history and blockers…' : 'Reconnect to see agent history and current blockers.'}</Note>
              )}
            </View>
          ) : !flow.runs.length ? (
            <Note style={styles.note} quiet>No runs yet. Open the task to see available actions.</Note>
          ) : null}
          <Branches icon="link" title="Related work" items={flow.downstream} render={link} />
        </View>
      </ScrollView>
    </>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  content: { paddingHorizontal: space[6], paddingTop: space[3], paddingBottom: space[8] },
  root: { borderWidth: 1, borderRadius: radius.lg, overflow: 'hidden' },
  repository: { flexWrap: 'nowrap', columnGap: space[4], paddingHorizontal: space[5] },
  summary: { flex: 1, gap: space[3] },
  line: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: space[4] },
  run: { gap: space[4], padding: space[5] },
  link: { flexWrap: 'nowrap', paddingHorizontal: space[5], columnGap: space[4], borderBottomWidth: 0 },
  heading: { paddingHorizontal: 0, columnGap: space[4], paddingTop: space[6], paddingBottom: space[2], borderBottomWidth: 0 },
  button: { flexGrow: 1, flexBasis: 108 },
  note: { gap: space[4], paddingVertical: space[5] },
});
