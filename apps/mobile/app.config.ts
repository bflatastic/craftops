import type { ExpoConfig } from 'expo/config';
import { withAndroidManifest, type ConfigPlugin } from 'expo/config-plugins';

// Expo's config loader cannot import the TypeScript workspace packages. app-config.test.ts
// checks these native colors against the design tokens.
const SPLASH_LIGHT = '#FFFFFF';
const SPLASH_DARK = '#0C0D0E';
const BRAND = '#5E6AD2';

// The desktop app's typeface, linked into the native project as the family "Figtree" (src/lib/theme.ts).
// One file per weight in the design tokens' `fontWeight`.
// this file runs as CommonJS under Expo's config loader
declare const require: { resolve(id: string): string };
const font = (file: string) => require.resolve(`@expo-google-fonts/figtree/${file}`);
const FIGTREE = [
  { weight: 400, path: font('400Regular/Figtree_400Regular.ttf') },
  { weight: 500, path: font('500Medium/Figtree_500Medium.ttf') },
  { weight: 600, path: font('600SemiBold/Figtree_600SemiBold.ttf') },
];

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
    adaptiveIcon: {
      foregroundImage: './assets/icon-foreground.png',
      backgroundImage: './assets/icon-background.png',
      monochromeImage: './assets/icon-monochrome.png',
      backgroundColor: BRAND,
    },
  },
  plugins: [
    'expo-router',
    'expo-secure-store',
    'expo-sqlite',
    ['expo-font', { ios: { fonts: FIGTREE.map((face) => face.path) }, android: { fonts: [{ fontFamily: 'Figtree', fontDefinitions: FIGTREE }] } }],
    ['expo-notifications', { icon: './assets/notification.png', color: BRAND }],
    // the camera only reads the pairing QR code: no microphone
    ['expo-camera', { cameraPermission: 'CraftOps uses the camera to scan the pairing QR code shown by your CraftOps server.', microphonePermission: false, recordAudioAndroid: false }],
    ['expo-splash-screen', { image: './assets/signal.png', imageWidth: 96, backgroundColor: SPLASH_LIGHT, dark: { backgroundColor: SPLASH_DARK } }],
  ],
  experiments: { typedRoutes: true, reactCompiler: true },
  // `eas init` creates the project id. With a dynamic config it cannot write it for you: pass it as
  // EAS_PROJECT_ID, or replace this expression with the literal id (it is an identifier, not a secret).
  extra: { eas: { projectId: process.env.EAS_PROJECT_ID ?? 'b182b109-4b70-45e2-9378-665320da62a6' } },
};

export default withCleartextTraffic(config);
