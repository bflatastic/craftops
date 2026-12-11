import { accepted } from '@craftops/api-client';
import { DELETE_NOTE, FOLLOW_UP_NOTE, SKIP_CI_NOTE, TAKE_OVER_NOTE, isActive, taskRef, type Task, type TaskAction } from '@craftops/contracts';
import * as Haptics from 'expo-haptics';
import * as Linking from 'expo-linking';
import { Alert } from 'react-native';

import { ACTION_LABELS } from './actions';
import { announce } from './announce';
import { errorMessage, getActive, until } from './session';

const quiet = () => {};
/** Haptics mark outcomes only: a server-confirmed action, or an error. Routine updates stay silent. */
export const haptic = {
  confirmed: () => void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(quiet),
  error: () => void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(quiet),
};

/** Native confirmation. Resolves true only when the person chose `confirmLabel`. */
export function confirm(title: string, message: string, confirmLabel: string, dismissLabel: string, destructive = false): Promise<boolean> {
  return new Promise((resolve) =>
    Alert.alert(
      title,
      message,
      [
        { text: dismissLabel, style: 'cancel', onPress: () => resolve(false) },
        { text: confirmLabel, style: destructive ? 'destructive' : 'default', onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    ),
  );
}

/**
 * Runs a server call and reports its outcome: haptics, and `done` spoken to a screen reader once the server confirmed.
 * Resolves to the error message (the caller shows it, which also speaks it), or null on success.
 */
export async function confirmed(call: () => Promise<unknown>, done?: string): Promise<string | null> {
  try {
    await call();
    haptic.confirmed();
    if (done) announce(done);
    return null;
  } catch (err) {
    haptic.error();
    return errorMessage(err, 'The server did not confirm the action.');
  }
}

/** Asks before the actions that throw work away or let a change through unchecked. Resolves false when the person backed out. */
export async function confirmTaskAction(task: Pick<Task, 'kind' | 'number' | 'state'>, action: TaskAction): Promise<boolean> {
  if (action.action === 'cancel') return confirm(`Cancel ${taskRef(task)}?`, 'The task stops and is marked cancelled. A cancelled task cannot be restarted.', 'Cancel task', 'Keep task', true);
  if (action.action === 'delete')
    return confirm(`Delete ${taskRef(task)}?`, DELETE_NOTE, 'Delete task', 'Keep task', true);
  if (action.action === 'skip_ci') return confirm(`Skip CI for ${taskRef(task)}?`, SKIP_CI_NOTE, 'Skip CI', 'Keep waiting');
  if (action.action === 'take_over') return confirm(`Take over ${taskRef(task)}?`, TAKE_OVER_NOTE, 'Take over', 'Keep waiting');
  if (action.action === 'follow_up') return confirm(`Follow up on ${taskRef(task)}?`, FOLLOW_UP_NOTE, 'Follow up', 'Not now');
  // pausing mid-run discards that run
  if (action.action === 'pause' && isActive(task.state)) return confirm(`Pause ${taskRef(task)}?`, 'The running agent is stopped. The task goes back to the queue when you resume it.', 'Pause', 'Keep running');
  return true;
}

/**
 * Sends one task action and resolves to the error message, or null. On success it resolves only when the
 * server's own update of the task has arrived, so a control can stay pending until what it shows is true.
 */
export async function performTaskAction(task: Pick<Task, 'id' | 'number' | 'version'>, action: TaskAction): Promise<string | null> {
  const failure = await confirmed(async () => accepted(await getActive().client.api.taskAction(task.id, action)), `Task ${task.number}: ${ACTION_LABELS[action.action].toLowerCase()} accepted by the server.`);
  // a deleted task is confirmed by being gone
  if (!failure)
    await until((s) => {
      if (s.status !== 'live' || !s.snapshot) return s.status !== 'live';
      const now = s.snapshot.tasks.find((t) => t.id === task.id);
      return !now || now.version > task.version;
    });
  return failure;
}

/** Task and PR links come from the server; only https is ever handed to the system. */
export function openExternal(url: string | null) {
  if (!url || !/^https:\/\//i.test(url)) return Alert.alert('Cannot open link', 'This item has no valid GitHub link.');
  Linking.openURL(url).catch(() => Alert.alert('Cannot open link', url));
}
