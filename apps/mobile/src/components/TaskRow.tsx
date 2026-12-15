import { awaitsApproval, canRetry, canTakeOver, openedAtOf, taskRef, type Task, type TaskAction } from '@craftops/contracts';
import { statusMeta, space } from '@craftops/design-tokens';
import { Link } from 'expo-router';
import { memo, useState } from 'react';
import { Alert, Platform, StyleSheet, View } from 'react-native';

import { ACTION_LABELS, ACTION_PENDING, legalActions, type ActionId } from '@/lib/actions';
import { timeAgo } from '@/lib/format';
import { useMinute } from '@/lib/now';
import { confirmTaskAction, openExternal, performTaskAction } from '@/lib/perform';
import { displayState, pullRequestOf, selectTaskWait } from '@/lib/selectors';
import { getActive, useRealtime } from '@/lib/session';

import { ActionSheet, Button, Row, StatusBadge, T, type Choice } from './ui';

type RowAction = Exclude<ActionId, 'reprioritize'>;

/** States that are waiting on something or someone, or have an agent at work (which may be resolving a conflict): the row says so, not only the detail screen. */
const SHOWS_CAUSE = new Set(['active', 'waiting', 'review', 'attention', 'aside']);

/**
 * One task in a list. Memoized: the realtime reducer keeps the object identity of every task that did not change,
 * so an update re-renders only its own row. `startable`: the task waits for the user's go-ahead, and the row carries the button for it.
 */
export const TaskRow = memo(function TaskRow({ task, repo, block, startable = false }: { task: Task; repo: string; block: string | null; startable?: boolean }) {
  const state = displayState(task);
  const wait = useRealtime((s) => selectTaskWait(s, task));
  const meta = statusMeta(state, wait, !!task.planRequest);
  const pull = pullRequestOf(task, repo);
  const source = task.kind === 'pr_review' ? `PR ${taskRef(task)}` : taskRef(task);
  const reference = pull && (task.kind !== 'pr_review' || pull.number !== task.number) ? `${source} · PR #${pull.number}` : source;
  const cause = state !== task.state ? 'Merged before CraftOps marked it ready' : SHOWS_CAUSE.has(meta.group) ? task.stateReason : null;
  const now = useMinute();
  // what is finished says when it ended (its badge says how); anything else, how long it has been open
  const when = task.finishedAt ? timeAgo(task.finishedAt, now) : `opened ${timeAgo(openedAtOf(task), now)}`;
  const [pending, setPending] = useState<RowAction | null>(null);
  const approvable = awaitsApproval(task);
  // the one thing the row itself asks of the user, as a button of its own
  const goAhead = startable ? 'start' : approvable ? 'approve' : null;
  const [sheetOpen, setSheetOpen] = useState(false);

  const run = async (action: RowAction) => {
    const request: TaskAction = { action };
    if (!(await confirmTaskAction(task, request))) return;
    setPending(action);
    const error = await performTaskAction(task, request);
    setPending(null);
    if (error) Alert.alert(`${ACTION_LABELS[action]} failed`, error);
  };

  // One list for the iOS context menu, the sheet elsewhere, and the screen-reader actions.
  // Priority has four choices, so it is changed from the task screen rather than a menu item.
  const actions = block || pending ? [] : legalActions(task.state, getActive().session.device.role, startable, canRetry(task), approvable, startable, canTakeOver(task)).filter((action): action is RowAction => action !== 'reprioritize');
  const github = { id: 'github', label: pull?.url ? `Open pull request #${pull.number} on GitHub` : 'Open on GitHub', onPress: () => openExternal(pull?.url ?? task.url) };
  const choices: Choice[] = [
    github,
    ...actions.map((action) => ({ id: action, label: ACTION_LABELS[action], destructive: action === 'cancel' || action === 'delete', onPress: () => void run(action) })),
  ];
  const progress = pending ? ACTION_PENDING[pending] : null;

  return (
    <>
      <Link href={{ pathname: '/tasks/[id]', params: { id: task.id } }} asChild>
        <Link.Trigger>
          <Row
            onLongPress={Platform.OS === 'ios' ? undefined : () => setSheetOpen(true)}
            accessibilityLabel={`${meta.label}. ${reference.replaceAll('#', 'Number ')}, ${task.title}. ${repo}, ${when}.${cause ? ` ${cause}` : ''}${progress ? ` ${progress}` : ''}`}
            accessibilityHint="Opens the task. Touch and hold for actions."
            accessibilityState={{ busy: pending !== null }}
            accessibilityActions={choices.map(({ id, label }) => ({ name: id, label }))}
            onAccessibilityAction={(event) => choices.find((choice) => choice.id === event.nativeEvent.actionName)?.onPress()}
          >
            <View style={styles.body}>
              <T numberOfLines={2}>{task.title}</T>
              <View style={styles.meta}>
                <StatusBadge state={state} wait={wait} plan={!!task.planRequest} />
                <T variant="secondary" color="textMuted" style={styles.tabular}>
                  {reference}
                </T>
                <T variant="secondary" color="textMuted" numberOfLines={1} style={styles.shrink}>
                  {repo}
                </T>
                <T variant="secondary" color="textMuted" style={styles.tabular}>
                  {when}
                </T>
              </View>
              {progress ? (
                <T variant="secondary" color="accent">
                  {progress}
                </T>
              ) : cause ? (
                <T variant="secondary" color="textMuted" numberOfLines={3}>
                  {cause}
                </T>
              ) : null}
            </View>
            {goAhead ? (
              <Button variant="primary" label={pending === goAhead ? ACTION_PENDING[goAhead] : ACTION_LABELS[goAhead]} pending={pending === goAhead} disabled={block !== null || pending !== null} onPress={() => void run(goAhead)} />
            ) : task.state === 'ready_for_merge' && pull?.url ? (
              <Button label="Open PR" hint={github.label} onPress={github.onPress} />
            ) : null}
          </Row>
        </Link.Trigger>
        <Link.Menu title={block ?? undefined}>
          {choices.map((choice) => (
            <Link.MenuAction key={choice.id} title={choice.label} icon={choice.id === 'github' ? 'arrow.up.right.square' : undefined} destructive={choice.destructive} onPress={choice.onPress} />
          ))}
        </Link.Menu>
      </Link>
      {sheetOpen ? <ActionSheet title={`${taskRef(task)} ${task.title}`} message={block} choices={choices} onClose={() => setSheetOpen(false)} /> : null}
    </>
  );
});

const styles = StyleSheet.create({
  body: { flex: 1, gap: space[2] },
  meta: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: space[5], rowGap: space[1] },
  shrink: { flexShrink: 1 },
  tabular: { fontVariant: ['tabular-nums'] },
});
