import { space } from '@craftops/design-tokens';
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';

import { Button, Input, T } from '@/components/ui';
import { ROLE_SUMMARY } from '@/lib/actions';
import { defaultDeviceName, pairDevice } from '@/lib/pairing';

export default function PairScreen() {
  // `code` comes with `url` from the desktop app's QR code (the in-app scanner, or a craftops://pair link)
  const { url, code: scanned } = useLocalSearchParams<{ url?: string; code?: string }>();
  const [code, setCode] = useState(scanned ?? '');
  const [name, setName] = useState(defaultDeviceName);
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<{ field: 'code' | 'name'; message: string } | null>(null);

  // opened without a tested address (a stray deep link): start from the address
  if (!url) return <Redirect href="/connect" />;

  const submit = async () => {
    if (code.trim().length < 4) return setProblem({ field: 'code', message: 'Enter the pairing code the server printed.' });
    if (!name.trim()) return setProblem({ field: 'name', message: 'Give this device a name so you can recognise it in the server\'s device list.' });
    setPending(true);
    setProblem(null);
    const failure = await pairDevice(url, code.trim(), name.trim());
    // on success the pairing guard replaces this screen
    if (!failure) return;
    setPending(false);
    setProblem({ field: 'code', message: failure });
  };

  return (
    <ScrollView contentInsetAdjustmentBehavior="automatic" automaticallyAdjustKeyboardInsets keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
      <View style={styles.group}>
        <T color="textMuted">{scanned ? 'The QR code filled in the pairing code. This phone will connect to:' : 'In the CraftOps desktop app, open Settings, Devices and create a pairing code. This phone will connect to:'}</T>
        <T variant="mono" selectable>
          {url}
        </T>
      </View>
      <Input
        label="Pairing code"
        helper="Letters and digits; the dash is optional. On a server without the desktop app: craftops pair-code --role operator"
        value={code}
        onChangeText={setCode}
        error={problem?.field === 'code' ? problem.message : null}
        mono
        autoCapitalize="characters"
        autoCorrect={false}
        autoComplete="off"
        maxLength={64}
        returnKeyType="go"
        onSubmitEditing={() => void submit()}
      />
      <Input label="Device name" helper="Shown in the server's device list." value={name} onChangeText={setName} error={problem?.field === 'name' ? problem.message : null} maxLength={80} autoCorrect={false} />
      <View style={styles.group}>
        <T variant="secondary" weight="medium">
          What this phone will be able to do
        </T>
        <T variant="secondary" color="textMuted">
          That depends on the role the code was created with. Operator: {ROLE_SUMMARY.operator} Viewer: {ROLE_SUMMARY.viewer}
        </T>
        <T variant="secondary" color="textMuted">
          No role can merge a pull request from here. The device token is kept in the system keychain and can be revoked from the server at any time.
        </T>
      </View>
      <Button variant="primary" label={pending ? 'Pairing…' : 'Pair this device'} pending={pending} onPress={() => void submit()} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { gap: space[6], paddingHorizontal: space[6], paddingVertical: space[6] },
  group: { gap: space[3] },
});
