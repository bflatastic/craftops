import type { ConnectionStatus } from '@craftops/api-client';
import { space } from '@craftops/design-tokens';
import Constants from 'expo-constants';
import * as Linking from 'expo-linking';
import { useState } from 'react';
import { ScrollView, StyleSheet, Switch, View, useColorScheme } from 'react-native';

import { Icon } from '@/components/Icon';
import { StatusStrip } from '@/components/StatusStrip';
import { Button, Field, Note, Row, SectionHeader, T } from '@/components/ui';
import { ROLE_SUMMARY } from '@/lib/actions';
import { announce } from '@/lib/announce';
import { formatSyncTime } from '@/lib/format';
import { PUSH_KINDS, type PushKind } from '@/lib/notify';
import { confirm, haptic } from '@/lib/perform';
import { enablePush, setNotifyPref, useNotifyPrefs, usePushPermission, type PushPermission } from '@/lib/push';
import { selectServer } from '@/lib/selectors';
import { forgetDevice, getActive, signOut, usePushRegistered, useRealtime } from '@/lib/session';
import { useColors } from '@/lib/theme';

const MINUTE_MS = 60_000;
const CONNECTION_LABELS: Record<ConnectionStatus, string> = { idle: 'Not connected', connecting: 'Connecting', live: 'Live', offline: 'Offline', unauthorized: 'Signed out by the server' };
const PERMISSION_LABELS: Record<PushPermission, string> = { granted: 'Allowed', undetermined: 'Not asked yet', denied: 'Turned off in system settings' };
const capitalize = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

function Server() {
  const { serverUrl } = getActive().session;
  const server = useRealtime(selectServer);
  const status = useRealtime((s) => s.status);
  const error = useRealtime((s) => s.error);
  // to the minute: live traffic moves syncedAt many times a second and this row should not follow it
  const syncedMinute = useRealtime((s) => (s.syncedAt === null ? null : Math.floor(s.syncedAt / MINUTE_MS)));
  return (
    <>
      <SectionHeader title="Server" />
      <Field label="Address" value={serverUrl} mono />
      <Field label="Mode" value={server ? (server.mode === 'demo' ? 'Demo — simulated data' : 'Live') : 'Unknown'} />
      <Field label="Version" value={server?.version ?? 'Unknown'} />
      <Field label="Connection" value={error && status !== 'live' ? `${CONNECTION_LABELS[status]} — ${error}` : CONNECTION_LABELS[status]} />
      <Field label="Last sync" value={syncedMinute === null ? 'Never' : formatSyncTime(syncedMinute * MINUTE_MS, Date.now())} />
    </>
  );
}

function ThisDevice() {
  const { device } = getActive().session;
  const [signingOut, setSigningOut] = useState(false);

  const signOutDevice = async () => {
    if (!(await confirm('Sign out this device?', 'Its token is revoked on the server and removed from this phone. Connecting again needs a new pairing code.', 'Sign out', 'Stay signed in', true))) return;
    setSigningOut(true);
    const failure = await signOut();
    // on success the pairing guard takes this screen away
    if (!failure) return;
    setSigningOut(false);
    haptic.error();
    const removeLocally = await confirm(
      'The server was not told',
      `${failure}\n\nThe token has not been revoked. You can still remove it from this phone; it then stays valid on the server until an admin revokes this device.`,
      'Remove from this phone',
      'Keep it',
      true,
    );
    if (removeLocally) forgetDevice();
  };

  return (
    <>
      <SectionHeader title="This device" />
      <Field label="Name" value={device.name} />
      <Row accessible accessibilityLabel={`Role: ${device.role}. ${ROLE_SUMMARY[device.role]}`}>
        <T color="textMuted">Role</T>
        <T style={styles.value}>{capitalize(device.role)}</T>
        <T variant="secondary" color="textMuted" style={styles.wide}>
          {ROLE_SUMMARY[device.role]}
        </T>
      </Row>
      <Field label="Paired" value={new Date(device.createdAt).toLocaleDateString()} />
      <View style={styles.block}>
        <Button variant="danger" label={signingOut ? 'Signing out…' : 'Sign out this device'} hint="Revokes this device on the server. Asks for confirmation first." pending={signingOut} onPress={() => void signOutDevice()} />
      </View>
    </>
  );
}

function Notifications() {
  const c = useColors();
  const [permission, refreshPermission] = usePushPermission();
  const registered = usePushRegistered();
  const prefs = useNotifyPrefs();
  const [enabling, setEnabling] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const enable = async () => {
    setEnabling(true);
    setProblem(null);
    const result = await enablePush();
    refreshPermission();
    setEnabling(false);
    if (result.ok) {
      haptic.confirmed();
      return announce('Push notifications are set up for this device.');
    }
    haptic.error();
    setProblem(result.reason);
  };

  return (
    <>
      <SectionHeader title="Notifications" />
      <Field label="Permission" value={permission ? PERMISSION_LABELS[permission] : 'Checking'} />
      {permission === 'denied' ? (
        <Row onPress={() => void Linking.openSettings()} accessibilityLabel="Open system settings" accessibilityHint="Opens the notification settings for CraftOps.">
          <T color="accent" style={styles.fill}>
            Open system settings
          </T>
          <Icon name="external" color={c.accentText} size={16} />
        </Row>
      ) : null}
      <Field label="Push to this device" value={registered && permission === 'granted' ? 'Registered with the server' : 'Not set up'} />
      <View style={styles.block}>
        {problem ? (
          <Note tone="danger" icon="warning">
            {problem}
          </Note>
        ) : null}
        {registered && permission === 'granted' ? null : <Button label={enabling ? 'Setting up…' : 'Turn on push notifications'} hint="Asks for permission, then registers this device with your server." pending={enabling} onPress={() => void enable()} />}
        <Note>
          Push is sent by your CraftOps server through Expo's push service. The server has to be running and able to reach the internet; a server that is powered off cannot notify you.
        </Note>
      </View>
      {(Object.keys(PUSH_KINDS) as PushKind[]).map((kind) => (
        // one element for screen readers: the whole row is the switch, and the control inside it is hidden from them
        <Row
          key={kind}
          style={styles.switchRow}
          onPress={() => setNotifyPref(kind, !prefs[kind])}
          accessibilityRole="switch"
          accessibilityState={{ checked: prefs[kind] }}
          accessibilityLabel={PUSH_KINDS[kind].label}
          accessibilityHint={PUSH_KINDS[kind].description}
        >
          <View style={styles.fill}>
            <T>{PUSH_KINDS[kind].label}</T>
            <T variant="secondary" color="textMuted">
              {PUSH_KINDS[kind].description}
            </T>
          </View>
          <Switch value={prefs[kind]} onValueChange={(on) => setNotifyPref(kind, on)} trackColor={{ true: c.accent }} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" />
        </Row>
      ))}
      <View style={styles.block}>
        <Note>These switches are kept on this phone and decide what the app shows while it is open. What the server sends when the app is closed is set in the server's notification policy.</Note>
      </View>
    </>
  );
}

export default function SettingsScreen() {
  const scheme = useColorScheme() === 'dark' ? 'Dark' : 'Light';
  return (
    <ScrollView contentInsetAdjustmentBehavior="automatic" stickyHeaderIndices={[0]} contentContainerStyle={styles.content}>
      <StatusStrip />
      <Server />
      <ThisDevice />
      <Notifications />
      <SectionHeader title="Appearance" />
      <Field label="Theme" value={`Follows the system (${scheme})`} />
      <SectionHeader title="About" />
      <Field label="App version" value={Constants.expoConfig?.version ?? 'Unknown'} />
      <View style={styles.block}>
        <Note>CraftOps opens draft pull requests. A person merges them on GitHub, unless the server’s rules let CraftOps merge its own. Nothing in this app can merge.</Note>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  content: { paddingBottom: space[10] },
  value: { flexGrow: 1, textAlign: 'right' },
  wide: { flexBasis: '100%' },
  block: { gap: space[5], paddingHorizontal: space[6], paddingVertical: space[5] },
  switchRow: { flexWrap: 'nowrap' },
});
