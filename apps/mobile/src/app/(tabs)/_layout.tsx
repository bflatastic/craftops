import { NativeTabs } from 'expo-router/native-tabs';

import { countNeedsYou } from '@/lib/selectors';
import { useRealtime } from '@/lib/session';
import { FONT, useColors } from '@/lib/theme';

export default function TabsLayout() {
  const c = useColors();
  // a number, so the tab bar re-renders only when the count itself changes
  const needsYou = useRealtime(countNeedsYou);

  return (
    <NativeTabs
      tintColor={c.accentText}
      backgroundColor={c.bg}
      indicatorColor={c.accentSubtle}
      iconColor={{ default: c.textMuted, selected: c.accentText }}
      labelStyle={{ default: { fontFamily: FONT, color: c.textMuted }, selected: { fontFamily: FONT, color: c.accentText } }}
    >
      <NativeTabs.Trigger name="(overview)">
        <NativeTabs.Trigger.Label>Overview</NativeTabs.Trigger.Label>
        <NativeTabs.Trigger.Icon sf="square.grid.2x2" md="dashboard" />
        <NativeTabs.Trigger.Badge hidden={needsYou === 0}>{String(needsYou)}</NativeTabs.Trigger.Badge>
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="tasks">
        <NativeTabs.Trigger.Label>Tasks</NativeTabs.Trigger.Label>
        <NativeTabs.Trigger.Icon sf="checklist" md="checklist" />
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="activity">
        <NativeTabs.Trigger.Label>Activity</NativeTabs.Trigger.Label>
        <NativeTabs.Trigger.Icon sf="clock.arrow.circlepath" md="history" />
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="settings">
        <NativeTabs.Trigger.Label>Settings</NativeTabs.Trigger.Label>
        <NativeTabs.Trigger.Icon sf="gearshape" md="settings" />
      </NativeTabs.Trigger>
    </NativeTabs>
  );
}
