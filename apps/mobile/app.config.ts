import type { ExpoConfig } from 'expo/config';
import { withAndroidManifest, type ConfigPlugin } from 'expo/config-plugins';

// Splash backgrounds. This file is evaluated by plain Node, which cannot import the TypeScript workspace
// packages, so the two values are repeated here; src/lib/app-config.test.ts fails if they drift from the tokens.
const SPLASH_LIGHT = '#FFFFFF';
const SPLASH_DARK = '#0C0D0E';

// Private servers are usually reached over plain http on a LAN or Tailscale address; Android blocks that by default.
const withCleartextTraffic: ConfigPlugin = (config) =>
  withAndroidManifest(config, (mod) => {
    const application = mod.modResults.manifest.application?.[0];
    if (application) application.$['android:usesCleartextTraffic'] = 'true';
    return mod;
  });

const config: ExpoConfig = {
  name: 'CraftOps',
  slug: 'craftops',
  version: '0.1.0',
  scheme: 'craftops',
  // portrait first; landscape is allowed and must not break
  orientation: 'default',
  userInterfaceStyle: 'automatic',
  platforms: ['ios', 'android'],
  icon: './assets/icon.png',
  // The New Architecture is the only architecture in this SDK; there is no flag to set.
  ios: {
    // placeholder: change it before the first store build, it cannot be changed afterwards
    bundleIdentifier: 'dev.craftops.mobile',
    supportsTablet: true,
    config: { usesNonExemptEncryption: false },
    infoPlist: {
      // A self-hosted server is normally reached over plain http on a LAN or Tailscale IP address.
      // NSAllowsLocalNetworking permits exactly that (IP addresses, .local and single-label hosts) and keeps
      // App Transport Security on for every other host, which must use https. Arbitrary loads stay disabled.
      NSAppTransportSecurity: { NSAllowsLocalNetworking: true },
      NSLocalNetworkUsageDescription: 'CraftOps connects to the CraftOps server you run on your own network.',
    },
  },
  android: {
    package: 'dev.craftops.mobile',
    adaptiveIcon: { foregroundImage: './assets/icon-foreground.png', backgroundColor: SPLASH_DARK },
  },
  plugins: [
    'expo-router',
    'expo-secure-store',
    'expo-sqlite',
    'expo-font',
    'expo-notifications',
    ['expo-splash-screen', { image: './assets/icon-foreground.png', imageWidth: 120, backgroundColor: SPLASH_LIGHT, dark: { backgroundColor: SPLASH_DARK } }],
  ],
  experiments: { typedRoutes: true, reactCompiler: true },
  // `eas init` creates the project id. With a dynamic config it cannot write it for you: pass it as
  // EAS_PROJECT_ID, or replace this expression with the literal id (it is an identifier, not a secret).
  extra: { eas: { projectId: process.env.EAS_PROJECT_ID } },
};

export default withCleartextTraffic(config);
