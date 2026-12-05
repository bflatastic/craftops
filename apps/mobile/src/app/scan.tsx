import { space } from '@craftops/design-tokens';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { router } from 'expo-router';
import { useRef, useState } from 'react';
import { Linking, StyleSheet, View } from 'react-native';

import { Button, Note, T } from '@/components/ui';
import { haptic } from '@/lib/perform';
import { parsePairingLink } from '@/lib/server-url';

const QR_ONLY = { barcodeTypes: ['qr' as const] };

export default function ScanScreen() {
  const [permission] = useCameraPermissions({ request: true });
  const [unknown, setUnknown] = useState(false);
  // the camera reports the same code many times a second
  const done = useRef(false);

  if (!permission) return null;
  if (!permission.granted) {
    return (
      <View style={styles.content}>
        <T color="textMuted">CraftOps uses the camera only to read the pairing QR code. Camera access is turned off for this app.</T>
        <Button variant="primary" label="Open Settings" onPress={() => void Linking.openSettings()} />
        <Button label="Enter the address by hand" onPress={() => router.replace('/connect')} />
      </View>
    );
  }
  return (
    <View style={styles.fill}>
      <CameraView
        style={styles.fill}
        facing="back"
        barcodeScannerSettings={QR_ONLY}
        onBarcodeScanned={({ data }) => {
          if (done.current) return;
          const link = parsePairingLink(data);
          if (!link) return setUnknown(true);
          done.current = true;
          haptic.confirmed();
          router.replace({ pathname: '/pair', params: link });
        }}
      />
      <View style={styles.content}>
        {unknown ? (
          <Note tone="warning" icon="warning">
            That is not a CraftOps pairing code.
          </Note>
        ) : null}
        <T color="textMuted">In the CraftOps desktop app, open Settings, Devices and create a pairing code. Point the camera at the QR code it shows.</T>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  content: { gap: space[5], paddingHorizontal: space[6], paddingVertical: space[6] },
});
