import type { Task, TaskAction } from '@craftops/contracts';
import { STATE_META, space } from '@craftops/design-tokens';
import { Link } from 'expo-router';
import { memo } from 'react';
import { Alert, Platform, StyleSheet, View } from 'react-native';

import { ACTION_LABELS, legalActions, type ActionId } from '@/lib/actions';
import { confirmTaskAction, openExternal, performTaskAction } from '@/lib/perform';

import { Row, StatusBadge, T } from './ui';

type RowAction = Exclude<ActionId, 'reprioritize'>;

/** States that are waiting on something or someone: the row says why, not only the detail screen. */
const SHOWS_CAUSE = new Set(['waiting', 'review', 'attention']);

/**
 * One task in a list. Memoized: the realtime reducer keeps the object identity of every task that did not change,
 * so an update re-renders only its own row.
 */
export const TaskRow = memo(function TaskRow({ task, repo, block }: { task: Task; repo: string; block: string | null }) {
  const meta = STATE_META[task.state];
  const cause = SHOWS_CAUSE.has(meta.group) ? task.stateReason : null;
  // priority has four choices, so it is changed from the task screen rather than a menu item
  const actions = block ? [] : legalActions(task.state).filter((action): action is RowAction => action !== 'reprioritize');

  const run = async (action: RowAction) => {
    const request: TaskAction = { action };
    if (!(await confirmTaskAction(task, request))) return;
    const error = await performTaskAction(task.id, request);
    if (error) Alert.alert(`${ACTION_LABELS[action]} failed`, error);
  };
  const openOnGitHub = () => openExternal(task.prUrl ?? task.url);

  // iOS gets the native context menu below; elsewhere a long press offers the two most useful choices (a native alert holds three buttons).
  const fallbackMenu = () => {
    const first = actions[0];
    Alert.alert(`#${task.number} ${task.title}`, block ?? undefined, [
      { text: 'Open on GitHub', onPress: openOnGitHub },
      ...(first ? [{ text: ACTION_LABELS[first], onPress: () => void run(first) }] : []),
      { text: 'Close', style: 'cancel' as const },
    ]);
  };

  return (
    <Link href={{ pathname: '/tasks/[id]', params: { id: task.id } }} asChild>
      <Link.Trigger>
        <Row
          onLongPress={Platform.OS === 'ios' ? undefined : fallbackMenu}
          accessibilityLabel={`${meta.label}. Number ${task.number}, ${task.title}. ${repo}.${cause ? ` ${cause}` : ''}`}
          accessibilityHint="Opens the task. Touch and hold for actions."
        >
          <View style={styles.body}>
            <T numberOfLines={2}>{task.title}</T>
            <View style={styles.meta}>
              <StatusBadge state={task.state} />
              <T variant="secondary" color="textMuted" style={styles.tabular}>
                #{task.number}
              </T>
              <T variant="secondary" color="textMuted" numberOfLines={1} style={styles.shrink}>
                {repo}
              </T>
            </View>
            {cause ? (
              <T variant="secondary" color="textMuted" numberOfLines={3}>
                {cause}
              </T>
            ) : null}
          </View>
        </Row>
      </Link.Trigger>
      <Link.Menu title={block ?? undefined}>
        <Link.MenuAction title="Open on GitHub" icon="arrow.up.right.square" onPress={openOnGitHub} />
        {actions.map((action) => (
          <Link.MenuAction key={action} title={ACTION_LABELS[action]} destructive={action === 'cancel'} onPress={() => void run(action)} />
        ))}
      </Link.Menu>
    </Link>
  );
});

const styles = StyleSheet.create({
  body: { flex: 1, gap: space[2] },
  meta: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: space[5], rowGap: space[1] },
  shrink: { flexShrink: 1 },
  tabular: { fontVariant: ['tabular-nums'] },
});
