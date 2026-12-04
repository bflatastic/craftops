import type { ActivityEvent } from '@craftops/contracts';
import { space, type Tone } from '@craftops/design-tokens';
import { router } from 'expo-router';
import { memo } from 'react';
import { StyleSheet, View } from 'react-native';

import { formatSyncTime } from '@/lib/format';
import { eventMessage, type Level } from '@/lib/selectors';
import { toneColor, useColors } from '@/lib/theme';

import { Icon, type IconName } from './Icon';
import { Row, T } from './ui';

export const LEVELS: Record<Level, { label: string; icon: IconName; tone: Tone }> = {
  info: { label: 'Info', icon: 'info', tone: 'neutral' },
  warn: { label: 'Warning', icon: 'warning', tone: 'warning' },
  error: { label: 'Error', icon: 'octagon-alert', tone: 'danger' },
};

/** One audit/timeline event. Shows the clock time rather than "5m ago", so a memoized row never goes stale. */
export const EventRow = memo(function EventRow({ event, linkToTask = true }: { event: ActivityEvent; linkToTask?: boolean }) {
  const c = useColors();
  const level = LEVELS[event.level];
  const time = formatSyncTime(Date.parse(event.ts), Date.now());
  const message = eventMessage(event);
  const taskId = linkToTask ? event.taskId : null;
  return (
    <Row
      onPress={taskId ? () => router.push({ pathname: '/tasks/[id]', params: { id: taskId } }) : undefined}
      accessible
      accessibilityLabel={`${level.label}. ${message}. ${time}.`}
      accessibilityHint={taskId ? 'Opens the task.' : undefined}
      style={styles.row}
    >
      <Icon name={level.icon} color={toneColor(c, level.tone)} size={16} />
      <View style={styles.body}>
        {/* never cut: an event without a task has nowhere else to be read in full */}
        <T variant="secondary">{message}</T>
        <T variant="caption" color="textMuted" style={styles.tabular}>
          {event.level === 'info' ? '' : `${level.label} · `}
          {time}
        </T>
      </View>
    </Row>
  );
});

const styles = StyleSheet.create({
  row: { flexWrap: 'nowrap', alignItems: 'flex-start' },
  body: { flex: 1, gap: space[1] },
  tabular: { fontVariant: ['tabular-nums'] },
});
