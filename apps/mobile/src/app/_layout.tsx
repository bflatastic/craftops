import { Stack, ThemeProvider } from 'expo-router';
import { StatusBar, useColorScheme } from 'react-native';

import { useNotificationTaps } from '@/lib/push';
import { usePaired } from '@/lib/session';
import { navigationTheme, useColors } from '@/lib/theme';

export default function RootLayout() {
  const dark = useColorScheme() === 'dark';
  const c = useColors();
  const paired = usePaired();
  useNotificationTaps();

  return (
    <ThemeProvider value={navigationTheme(c, dark)}>
      <StatusBar barStyle={dark ? 'light-content' : 'dark-content'} />
      <Stack screenOptions={{ headerShadowVisible: false, headerBackButtonDisplayMode: 'minimal' }}>
        <Stack.Protected guard={paired} redirectTo="/welcome">
          <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
          <Stack.Screen name="workspace" options={{ title: 'Workspace' }} />
          <Stack.Screen name="merged" options={{ title: 'Merged PRs' }} />
          <Stack.Screen name="performance" options={{ title: 'Model performance' }} />
          <Stack.Screen name="tasks/[id]" options={{ title: 'Task' }} />
          <Stack.Screen name="chat/[id]" options={{ title: 'Chat' }} />
          <Stack.Screen name="new-task" options={{ title: 'New task' }} />
          <Stack.Screen name="compare" options={{ title: 'Compare reference app' }} />
          <Stack.Screen name="repositories" options={{ title: 'Repositories' }} />
          <Stack.Screen name="rules" options={{ title: 'Rules' }} />
          <Stack.Screen name="accounts" options={{ title: 'Claude accounts' }} />
        </Stack.Protected>
        <Stack.Protected guard={!paired} redirectTo="/">
          <Stack.Screen name="welcome" options={{ headerShown: false }} />
          <Stack.Screen name="connect" options={{ title: 'Server' }} />
          <Stack.Screen name="scan" options={{ title: 'Scan pairing code' }} />
          <Stack.Screen name="pair" options={{ title: 'Pair this device' }} />
        </Stack.Protected>
      </Stack>
    </ThemeProvider>
  );
}
