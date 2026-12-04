import { space } from '@craftops/design-tokens';
import { Pressable, StyleSheet, View } from 'react-native';

import { formatSyncTime } from '@/lib/format';
import { getActive, useRealtime } from '@/lib/session';
import { useColors } from '@/lib/theme';

import { Icon } from './Icon';
import { T } from './ui';

/**
 * The persistent truth-about-the-data strip, pinned above every list: demo mode, and offline with the time of
 * the data being shown. Renders nothing while live against a real server.
 */
export function StatusStrip() {
  const c = useColors();
  const demo = useRealtime((s) => s.snapshot?.server.mode === 'demo');
  // null while live, so realtime traffic (which moves syncedAt constantly) does not re-render the strip
  const staleSince = useRealtime((s) => (s.status === 'live' || !s.snapshot ? null : s.syncedAt));
  const connecting = useRealtime((s) => s.status === 'connecting');
  if (!demo && staleSince === null) return null;

  return (
    <View style={[styles.strip, { backgroundColor: c.surface, borderBottomColor: c.border }]}>
      {staleSince === null ? null : (
        <Pressable
          style={styles.line}
          onPress={() => getActive().client.realtime.retryNow()}
          accessibilityRole="button"
          accessibilityLiveRegion="polite"
          accessibilityHint="Tries to reconnect now."
        >
          <Icon name="offline" color={c.warning} size={16} />
          <T variant="secondary" style={styles.fill}>
            {connecting ? 'Reconnecting' : 'Offline'} — showing data from {formatSyncTime(staleSince, Date.now())}
          </T>
        </Pressable>
      )}
      {demo ? (
        <View style={styles.line} accessible>
          <Icon name="info" color={c.info} size={16} />
          <T variant="secondary" color="textMuted" style={styles.fill}>
            Demo mode — simulated data, nothing is sent to GitHub
          </T>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  strip: { borderBottomWidth: StyleSheet.hairlineWidth, paddingHorizontal: space[6], paddingVertical: space[3] },
  line: { flexDirection: 'row', alignItems: 'center', gap: space[4], paddingVertical: space[3] },
  fill: { flex: 1 },
});
