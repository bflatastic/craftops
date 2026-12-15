import { dark, light } from '@craftops/design-tokens';
import { describe, expect, it } from 'vitest';

import config from '../../app.config';

// app.config.ts cannot import the token package (see the comment there), so this keeps its copies honest.
describe('app.config.ts colors', () => {
  it('match the design tokens', () => {
    const splash = config.plugins?.find((plugin): plugin is [string, { backgroundColor: string; dark: { backgroundColor: string } }] => Array.isArray(plugin) && plugin[0] === 'expo-splash-screen');
    expect(splash?.[1].backgroundColor).toBe(light.bg);
    expect(splash?.[1].dark.backgroundColor).toBe(dark.bg);
    expect(config.android?.adaptiveIcon?.backgroundColor).toBe(dark.accent);
    expect(config.plugins).toContainEqual(['expo-notifications', expect.objectContaining({ color: dark.accent, icon: './assets/notification.png' })]);
  });
});
