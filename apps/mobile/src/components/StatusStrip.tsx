import { layout, space } from '@craftops/design-tokens';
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
  const offline = staleSince === null ? null : `${connecting ? 'Reconnecting' : 'Offline'} — showing data from ${formatSyncTime(staleSince, Date.now())}`;

  // Going offline and coming back are spoken once, where the connection lives (lib/session.ts): this strip is mounted on every screen.
  return (
    <View style={[styles.strip, { borderBottomColor: c.border }]}>
      {offline === null ? null : (
        <Pressable
          style={({ pressed }) => [styles.line, styles.target, { backgroundColor: pressed ? c.surfaceActive : c.surface }]}
          onPress={() => getActive().client.realtime.retryNow()}
          disabled={connecting}
          accessibilityRole="button"
          accessibilityLabel={offline}
          accessibilityHint={connecting ? undefined : 'Tries to reconnect now.'}
        >
          <Icon name="offline" color={c.warning} size={16} />
          <T variant="secondary" style={styles.fill}>
            {offline}
          </T>
          {connecting ? null : (
            <T variant="secondary" color="accent" weight="medium">
              Retry
            </T>
          )}
        </Pressable>
      )}
      {demo ? (
        <View style={[styles.line, { backgroundColor: c.infoSubtle }]} accessible>
          <Icon name="info" color={c.info} size={16} />
          <T variant="secondary" style={styles.fill}>
            Demo mode — simulated data, nothing is sent to GitHub
          </T>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  strip: { borderBottomWidth: StyleSheet.hairlineWidth },
  line: { flexDirection: 'row', alignItems: 'center', gap: space[4], paddingHorizontal: space[6], paddingVertical: space[4] },
  target: { minHeight: layout.touchTarget },
  fill: { flex: 1 },
});
