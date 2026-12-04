import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/src/**/*.test.ts', 'services/*/src/**/*.test.ts', 'apps/desktop/src/**/*.test.{ts,tsx}', 'apps/mobile/src/**/*.test.ts'],
    testTimeout: 20_000,
  },
});
