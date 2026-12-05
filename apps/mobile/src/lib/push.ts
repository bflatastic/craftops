import Constants from 'expo-constants';
import * as Notifications from 'expo-notifications';
import { router } from 'expo-router';
import Storage from 'expo-sqlite/kv-store';
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { AppState, Platform } from 'react-native';

import { foregroundPresentation, parsePrefs, taskIdFromData, type NotifyPrefs, type PushKind } from './notify';
import { KV, errorMessage, getActive, markPushRegistered } from './session';
import { createStore } from './tiny-store';

const prefs = createStore<NotifyPrefs>(parsePrefs(Storage.getItemSync(KV.notifyPrefs)));

export const useNotifyPrefs = () => useSyncExternalStore(prefs.subscribe, prefs.get);
export function setNotifyPref(kind: PushKind, enabled: boolean) {
  const next = { ...prefs.get(), [kind]: enabled };
  prefs.set(next);
  void Storage.setItem(KV.notifyPrefs, JSON.stringify(next)).catch(() => {});
}

// While the app is open: honour the local switches, and never play a sound or raise a banner for routine kinds.
Notifications.setNotificationHandler({
  handleNotification: async (notification) => {
    const { banner, list } = foregroundPresentation(prefs.get(), notification.request.content.data);
    return { shouldShowBanner: banner, shouldShowList: list, shouldPlaySound: banner, shouldSetBadge: false };
  },
});

export type PushResult = { ok: true } | { ok: false; reason: string; denied?: boolean };

/** Asks for permission (only ever from the Settings button), gets the Expo push token and registers it with the server. */
export async function enablePush(): Promise<PushResult> {
  const projectId: unknown = Constants.expoConfig?.extra?.eas?.projectId ?? Constants.easConfig?.projectId;
  if (typeof projectId !== 'string' || !projectId) {
    return { ok: false, reason: 'Push needs a development or store build made with an EAS project id. Expo Go, and builds without a project id, cannot receive it.' };
  }
  try {
    // Android 13+ only shows the permission prompt once a channel exists
    if (Platform.OS === 'android') await Notifications.setNotificationChannelAsync('default', { name: 'CraftOps', importance: Notifications.AndroidImportance.DEFAULT });
    let permission = await Notifications.getPermissionsAsync();
    if (!permission.granted && permission.canAskAgain) permission = await Notifications.requestPermissionsAsync();
    if (!permission.granted) return { ok: false, denied: true, reason: 'Notifications are turned off for CraftOps in system settings.' };
    const token = await Notifications.getExpoPushTokenAsync({ projectId });
    await getActive().client.api.registerPushToken(token.data);
    markPushRegistered();
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: errorMessage(err, 'Could not register for push notifications.') };
  }
}

export type PushPermission = 'granted' | 'denied' | 'undetermined';

/** The system permission as it is now; re-read when the app returns from system settings. */
export function usePushPermission(): [PushPermission | null, () => void] {
  const [permission, setPermission] = useState<PushPermission | null>(null);
  const refresh = useCallback(
    () =>
      void Notifications.getPermissionsAsync().then(
        (result) => setPermission(result.granted ? 'granted' : result.canAskAgain ? 'undetermined' : 'denied'),
        () => {},
      ),
    [],
  );
  useEffect(() => {
    refresh();
    const subscription = AppState.addEventListener('change', (next) => next === 'active' && refresh());
    return () => subscription.remove();
  }, [refresh]);
  return [permission, refresh];
}

/** Opens the task a tapped notification points at — the same route as `craftops://tasks/<id>`. Mount once, in the root layout. */
export function useNotificationTaps() {
  useEffect(() => {
    const open = (response: Notifications.NotificationResponse | null) => {
      const taskId = taskIdFromData(response?.notification.request.content.data);
      if (taskId) router.push({ pathname: '/tasks/[id]', params: { id: taskId } });
    };
    // the tap that launched the app arrives before any listener exists
    open(Notifications.getLastNotificationResponse());
    Notifications.clearLastNotificationResponse();
    const subscription = Notifications.addNotificationResponseReceivedListener(open);
    return () => subscription.remove();
  }, []);
}
