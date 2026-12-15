import { runActivity, taskRef, type Task } from '@craftops/contracts';
import { STATE_META, space } from '@craftops/design-tokens';
import { router } from 'expo-router';
import { memo } from 'react';
import { StyleSheet, View } from 'react-native';

import { ROLE_LABELS } from '@/lib/format';
import { displayState, repoLabel, reposById, selectQueueRepos, selectRunningRun } from '@/lib/selectors';
import { useRealtime } from '@/lib/session';
import { useColors } from '@/lib/theme';
import type { WorkspaceRow } from '@/lib/workspace';

import { FlowBranch } from './FlowBranch';
import { Icon } from './Icon';
import { Row, StatusBadge, T } from './ui';

export const openFlow = (task: string) => router.push({ pathname: '/workspace', params: { task } });

const TaskNode = memo(function TaskNode({ task, last }: { task: Task; last: boolean }) {
  const c = useColors();
  const run = useRealtime((s) => selectRunningRun(s, task.id));
  const ref = task.kind === 'pr_review' ? `PR ${taskRef(task)}` : taskRef(task);
  const state = displayState(task);
  const note = run ? [ROLE_LABELS[run.role], runActivity(run) || run.model].filter(Boolean).join(' · ') : task.stateReason;
  return (
    <FlowBranch last={last} active={!!run}>
      <Row
        onPress={() => openFlow(task.id)}
        accessibilityLabel={[`${ref} ${task.title}`, STATE_META[state].label, note].filter(Boolean).join('. ')}
        accessibilityHint="Shows agent handoffs, blockers and related work."
        style={styles.node}
      >
        <View style={styles.summary}>
          <View style={styles.meta}>
            <T variant="secondary" weight="semibold" color="textMuted">{ref}</T>
            <StatusBadge state={state} />
          </View>
          <T numberOfLines={2} weight="medium">{task.title}</T>
          {note ? (
            <View style={styles.line}>
              {run ? <Icon name={run.role === 'validate' ? 'flask-conical' : 'agent'} size={15} color={c.accentText} /> : null}
              <T variant="secondary" color={run ? 'accentText' : 'textMuted'} numberOfLines={2} style={styles.fill}>{note}</T>
            </View>
          ) : null}
        </View>
        <Icon name="chevron-right" size={14} color={c.textFaint} />
      </Row>
    </FlowBranch>
  );
});

export function WorkspaceNode({ item, onToggle, onFocus }: { item: WorkspaceRow; onToggle: (id: string) => void; onFocus: (id: string) => void }) {
  return (
    <View style={styles.margin}>
      {item.type === 'task'
        ? <TaskNode task={item.task} last={item.last} />
        : <RepositoryNode item={item} onToggle={onToggle} onFocus={onFocus} />}
    </View>
  );
}

function RepositoryNode({ item, onToggle, onFocus }: { item: Exclude<WorkspaceRow, { type: 'task' }>; onToggle: (id: string) => void; onFocus: (id: string) => void }) {
  const c = useColors();
  const source = useRealtime((s) => reposById(selectQueueRepos(s)).get(item.id));
  const name = source ? repoLabel(source) : item.id;
  if (item.type === 'more') {
    return (
      <FlowBranch last>
        <Row style={styles.node} onPress={() => onFocus(item.id)} accessibilityHint={`Focuses on ${name}.`}>
          <T variant="secondary" color="accentText" weight="medium" style={styles.fill}>Show {item.remaining} more</T>
          <Icon name="chevron-right" size={14} color={c.accentText} />
        </Row>
      </FlowBranch>
    );
  }
  return (
    <Row
      style={styles.root}
      onPress={() => onToggle(item.id)}
      accessibilityState={{ expanded: !item.folded }}
    >
      <Icon name="repository" color={c.accentText} />
      <View style={styles.fill}>
        <T numberOfLines={1} ellipsizeMode="middle" weight="semibold">{name}</T>
        <T variant="caption" color="textMuted">{item.count} {item.count === 1 ? 'task' : 'tasks'} · {item.working} running</T>
      </View>
      <Icon name={item.folded ? 'chevron-right' : 'chevron-down'} size={15} color={c.textMuted} />
    </Row>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  margin: { marginHorizontal: space[6] },
  root: { flexWrap: 'nowrap', paddingHorizontal: 0, borderBottomWidth: 0, paddingTop: space[6], paddingBottom: space[2] },
  node: { flexWrap: 'nowrap', paddingHorizontal: space[5], columnGap: space[4], borderBottomWidth: 0 },
  summary: { flex: 1, gap: space[3] },
  line: { flexDirection: 'row', alignItems: 'center', gap: space[3] },
  meta: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', columnGap: space[4], rowGap: space[2] },
});
