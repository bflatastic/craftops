import type { AgentAccount } from '@craftops/contracts';
import { accountName, accountStatus, limitTone, limitUsed, planName } from '@craftops/design-tokens';
import { memo } from 'react';
import { StyleSheet, View } from 'react-native';

import { toneColor, useColors } from '@/lib/theme';

import { Bar, Row, T } from './ui';

/** One subscription account: who it is, how it stands, and what its plan has left. */
export const AccountUsage = memo(function AccountUsage({ account, onPress, hint }: { account: AgentAccount; onPress: (account: AgentAccount) => void; hint: string }) {
  const c = useColors();
  const status = accountStatus(account);
  const name = accountName(account);
  const detail = account.detail ?? (account.plan && planName(account.plan));
  return (
    <>
      <Row onPress={() => onPress(account)} accessibilityLabel={`${name}, ${status.label}${detail ? `, ${detail}` : ''}`} accessibilityHint={hint}>
        <View style={styles.fill}>
          <T weight="medium" numberOfLines={1} ellipsizeMode="middle">
            {name}
          </T>
          {detail ? (
            <T variant="secondary" color="textMuted">
              {detail}
            </T>
          ) : null}
        </View>
        <T variant="secondary" style={{ color: toneColor(c, status.tone) }}>
          {status.label}
        </T>
      </Row>
      {account.limits.map((limit) => (
        <Row key={limit.label} accessible accessibilityLabel={`${limit.label}: ${limitUsed(limit)}`}>
          <T style={styles.fill}>{limit.label}</T>
          <T color="textMuted" style={styles.tabular}>
            {limitUsed(limit)}
          </T>
          <Bar percent={limit.percent} tone={limitTone(limit.percent)} />
        </Row>
      ))}
    </>
  );
});

const styles = StyleSheet.create({
  fill: { flex: 1 },
  tabular: { fontVariant: ['tabular-nums'] },
});
