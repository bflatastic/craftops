import { ApiRequestError } from '@craftops/api-client';
import { DEMO_PAIRING_CODE } from '@craftops/contracts';
import { space } from '@craftops/design-tokens';
import { Stack, router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Platform, ScrollView, StyleSheet } from 'react-native';

import { Button, Input, Note, T } from '@/components/ui';
import { defaultDeviceName, pairDevice, probeServer } from '@/lib/pairing';
import { haptic } from '@/lib/perform';
import { blockedByAts, normalizeServerUrl } from '@/lib/server-url';
import { errorMessage } from '@/lib/session';

type Probe = { state: 'idle' | 'testing' } | { state: 'failed'; message: string } | { state: 'ok'; url: string; version: string; mode: 'demo' | 'live' };

function describeFailure(err: unknown, url: string): string {
  if (!(err instanceof ApiRequestError)) return errorMessage(err, 'The connection test failed.');
  if (!err.network) return `${url} answered, but not as a CraftOps server (${err.status}: ${err.message}).`;
  const ats = Platform.OS === 'ios' && blockedByAts(url) ? ' iOS blocks plain http to this kind of host name: use the IP address, a .local name, or an https address.' : '';
  return `Could not reach ${url} (${err.message}). Check that the server is running and that this phone is on the same network or Tailscale.${ats}`;
}

export default function ConnectScreen() {
  const demo = useLocalSearchParams<{ demo?: string }>().demo === '1';
  const [address, setAddress] = useState('');
  const [probe, setProbe] = useState<Probe>({ state: 'idle' });
  const [pairing, setPairing] = useState(false);
  const [pairError, setPairError] = useState<string | null>(null);

  const test = async () => {
    const url = normalizeServerUrl(address);
    if (!url) return setProbe({ state: 'failed', message: 'Enter an address such as 192.168.1.20, studio.local or https://ops.example.com.' });
    setProbe({ state: 'testing' });
    try {
      const health = await probeServer(url);
      setProbe({ state: 'ok', url, version: health.version, mode: health.mode });
    } catch (err) {
      haptic.error();
      setProbe({ state: 'failed', message: describeFailure(err, url) });
    }
  };
  const enterCode = (url: string) => router.push({ pathname: '/pair', params: { url } });
  const startDemo = async (url: string) => {
    setPairing(true);
    setPairError(null);
    const failure = await pairDevice(url, DEMO_PAIRING_CODE, defaultDeviceName());
    // on success the pairing guard replaces this screen
    if (!failure) return;
    setPairing(false);
    setPairError(failure);
  };

  return (
    <ScrollView contentInsetAdjustmentBehavior="automatic" automaticallyAdjustKeyboardInsets keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
      <Stack.Screen options={{ title: demo ? 'Demo server' : 'Server' }} />
      <T color="textMuted">
        {demo
          ? 'The demo runs on your computer with simulated data; nothing is sent to GitHub. Start it with "pnpm demo" in the CraftOps repository, then enter that computer\'s address. This phone must be able to reach it: the same Wi-Fi network, or both devices on Tailscale.'
          : 'Enter the address of the computer running CraftOps. This phone must be able to reach it: the same network, or both devices on Tailscale.'}
      </T>
      <Input
        label="Server address"
        helper="An IP address or host name. Port 7420 is assumed unless you give one."
        placeholder="192.168.1.20"
        value={address}
        onChangeText={(text) => {
          setAddress(text);
          // a result only ever describes the address it was tested against
          setProbe({ state: 'idle' });
          setPairError(null);
        }}
        error={probe.state === 'failed' ? probe.message : null}
        keyboardType="url"
        textContentType="URL"
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="go"
        onSubmitEditing={() => void test()}
      />
      {probe.state === 'ok' ? (
        <>
          <Note tone="success" icon="circle-check">{`Connected to CraftOps ${probe.version} at ${probe.url}, running in ${probe.mode} mode.`}</Note>
          {demo && probe.mode !== 'demo' ? <Note tone="warning" icon="warning">This server is not in demo mode, so the demo code will not work. Pair with a code from the server instead.</Note> : null}
          {pairError ? (
            <>
              <Note tone="danger" icon="warning">
                {pairError}
              </Note>
              {/* the server honours the demo code only on a loopback bind; a network bind prints its own code */}
              <Note>The demo code is accepted only when the demo server listens on its own machine (for example published with "tailscale serve 7420"). When it listens on a network address it prints a one-time pairing code at startup: enter that instead.</Note>
            </>
          ) : null}
          {demo && probe.mode === 'demo' ? (
            <>
              <Button variant="primary" label={pairing ? 'Starting the demo…' : 'Start the demo'} pending={pairing} onPress={() => void startDemo(probe.url)} />
              {pairError ? <Button label="Enter a pairing code instead" onPress={() => enterCode(probe.url)} /> : null}
            </>
          ) : (
            <Button variant="primary" label="Continue" onPress={() => enterCode(probe.url)} />
          )}
        </>
      ) : (
        <>
          <Button variant="primary" label={probe.state === 'testing' ? 'Testing…' : 'Test connection'} pending={probe.state === 'testing'} onPress={() => void test()} />
          {/* the demo has no QR code: it pairs with a fixed code */}
          {demo ? null : <Button label="Scan the pairing QR code instead" hint="Reads the QR code the CraftOps desktop app shows under Settings, Devices." onPress={() => router.replace('/scan')} />}
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { gap: space[6], paddingHorizontal: space[6], paddingVertical: space[6] },
});
