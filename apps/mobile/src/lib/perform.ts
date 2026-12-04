import { isActive, type Task, type TaskAction } from '@craftops/contracts';
import * as Haptics from 'expo-haptics';
import * as Linking from 'expo-linking';
import { Alert } from 'react-native';

import { errorMessage, getActive } from './session';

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

/** Runs a server call and reports its outcome with haptics. Resolves to the error message, or null once the server confirmed. */
export async function confirmed(call: () => Promise<unknown>): Promise<string | null> {
  try {
    await call();
    haptic.confirmed();
    return null;
  } catch (err) {
    haptic.error();
    return errorMessage(err, 'The server did not confirm the action.');
  }
}

/** Asks before the two actions that throw work away. Resolves false when the person backed out. */
export async function confirmTaskAction(task: Pick<Task, 'number' | 'state'>, action: TaskAction): Promise<boolean> {
  if (action.action === 'cancel') return confirm(`Cancel #${task.number}?`, 'The task stops and is marked cancelled. A cancelled task cannot be restarted.', 'Cancel task', 'Keep task', true);
  // pausing mid-run discards that run
  if (action.action === 'pause' && isActive(task.state)) return confirm(`Pause #${task.number}?`, 'The running agent is stopped. The task goes back to the queue when you resume it.', 'Pause', 'Keep running');
  return true;
}

/** Sends one task action. Resolves to the error message, or null once the server accepted it; the task itself changes when the server's update arrives. */
export function performTaskAction(taskId: string, action: TaskAction): Promise<string | null> {
  return confirmed(async () => {
    const result = await getActive().client.api.taskAction(taskId, action);
    if (!result.ok) throw new Error(result.error ?? 'The server refused the action.');
  });
}

/** Task and PR links come from the server; only https is ever handed to the system. */
export function openExternal(url: string | null) {
  if (!url || !/^https:\/\//i.test(url)) return Alert.alert('Cannot open link', 'This item has no valid GitHub link.');
  Linking.openURL(url).catch(() => Alert.alert('Cannot open link', url));
}
