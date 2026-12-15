import { radius, space } from '@craftops/design-tokens';
import type { ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';

import { useColors } from '@/lib/theme';

/** The elbow ends at the middle of the card, even as Dynamic Type or expanded run output changes its height. */
export function FlowBranch({ children, last, active = false }: { children: ReactNode; last: boolean; active?: boolean }) {
  const c = useColors();
  const borderColor = active ? c.accent : c.borderStrong;
  return (
    <View style={styles.branch}>
      <View style={styles.rail} pointerEvents="none" aria-hidden>
        {!last && <View style={[styles.stem, { borderColor: c.borderStrong }]} />}
        <View style={[styles.elbow, { borderColor }]} />
      </View>
      <View style={[styles.node, { backgroundColor: c.surface, borderColor: active ? c.accent : c.border }]}>
        {children}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  branch: { flexDirection: 'row', alignItems: 'stretch', paddingLeft: space[4] },
  rail: { width: space[6] },
  stem: { position: 'absolute', top: 0, bottom: 0, borderLeftWidth: 1.5 },
  elbow: { height: '50%', borderLeftWidth: 1.5, borderBottomWidth: 1.5, borderBottomLeftRadius: radius.lg },
  node: { flex: 1, marginVertical: space[2], borderRadius: radius.lg, overflow: 'hidden', borderWidth: 1 },
});
