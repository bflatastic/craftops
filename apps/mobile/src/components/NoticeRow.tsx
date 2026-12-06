import { NOTICES, noticeOf, noticeState, type ActivityEvent, type Task } from '@craftops/contracts';
import { STATE_META, space } from '@craftops/design-tokens';
import { router } from 'expo-router';
import { memo } from 'react';
import { StyleSheet, View } from 'react-native';

import { timeAgo } from '@/lib/format';
import { useMinute } from '@/lib/now';
import { eventMessage } from '@/lib/selectors';
import { toneColor, useColors } from '@/lib/theme';

import { Icon } from './Icon';
import { Row, T } from './ui';

/** One inbox entry, worded like its push notification. `task` is missing once the server no longer sends the task along: the event's own text stands in. */
export const NoticeRow = memo(function NoticeRow({ event, task, unread }: { event: ActivityEvent; task: Task | undefined; unread: boolean }) {
  const c = useColors();
  const now = useMinute();
  const state = noticeState(event);
  if (!state || !event.taskId) return null;
  const { taskId } = event;
  const meta = STATE_META[state];
  const title = NOTICES[state]!.title;
  const body = task ? noticeOf(state, task, typeof event.data.reason === 'string' ? event.data.reason : null)!.body : eventMessage(event);
  const when = timeAgo(event.ts, now);
  return (
    <Row
      onPress={() => router.push({ pathname: '/tasks/[id]', params: { id: taskId } })}
      accessible
      accessibilityLabel={`${unread ? 'New. ' : ''}${title}. ${body}. ${when}.`}
      accessibilityHint="Opens the task."
      style={styles.row}
    >
      <Icon name={meta.icon} color={toneColor(c, meta.tone)} size={16} />
      <View style={styles.body}>
        <View style={styles.head}>
          <T weight="medium" style={styles.title}>
            {title}
          </T>
          {unread ? <View style={[styles.dot, { backgroundColor: c.accent }]} /> : null}
          <T variant="caption" color="textMuted" style={styles.tabular}>
            {when}
          </T>
        </View>
        <T variant="secondary" color="textMuted" numberOfLines={3}>
          {body}
        </T>
      </View>
    </Row>
  );
});

const styles = StyleSheet.create({
  row: { flexWrap: 'nowrap', alignItems: 'flex-start' },
  body: { flex: 1, gap: space[1] },
  head: { flexDirection: 'row', alignItems: 'center', gap: space[3] },
  title: { flex: 1 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  tabular: { fontVariant: ['tabular-nums'] },
});
