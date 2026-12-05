import { Stack } from 'expo-router';

/** The native stack inside each tab: a system header with a large title on iOS, colored by the navigation theme. */
export function TabStack({ title }: { title: string }) {
  return (
    <Stack screenOptions={{ headerLargeTitle: true, headerShadowVisible: false }}>
      <Stack.Screen name="index" options={{ title }} />
    </Stack>
  );
}
