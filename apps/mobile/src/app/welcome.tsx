import { space } from '@craftops/design-tokens';
import { router } from 'expo-router';
import { ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { CraftOpsIcon } from '@/components/CraftOpsIcon';
import { Button, Note, T } from '@/components/ui';
import { useSessionNotice } from '@/lib/session';
import { useColors } from '@/lib/theme';

export default function WelcomeScreen() {
  const c = useColors();
  const notice = useSessionNotice();
  return (
    <SafeAreaView style={[styles.fill, { backgroundColor: c.bg }]}>
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.intro}>
          <CraftOpsIcon size={64} />
          <T variant="title" accessibilityRole="header">
            CraftOps
          </T>
          <T color="textMuted">See what your agents are doing, what is waiting on you, and pause or resume the work — from your own CraftOps server.</T>
          <T variant="secondary" color="textMuted">
            Merge on GitHub or enable automatic merges in Rules. CraftOps keeps the full commit history when it merges a pull request.
          </T>
          {notice ? (
            <Note tone="warning" icon="warning">
              {notice}
            </Note>
          ) : null}
        </View>
        {/* primary actions sit in the lower half, in thumb reach */}
        <View style={styles.actions}>
          <Button variant="primary" label="Scan the pairing QR code" hint="Reads the QR code the CraftOps desktop app shows under Settings, Devices." onPress={() => router.push('/scan')} />
          <Button label="Enter the server address" onPress={() => router.push('/connect')} />
          <Button label="Try the demo" hint="Connects to a computer running the CraftOps demo server." onPress={() => router.push({ pathname: '/connect', params: { demo: '1' } })} />
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  content: { flexGrow: 1, justifyContent: 'space-between', gap: space[9], paddingHorizontal: space[6], paddingVertical: space[9] },
  intro: { gap: space[5] },
  actions: { gap: space[5] },
});
