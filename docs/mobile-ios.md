# CraftOps mobile app (iOS first, Android compatible)

`apps/mobile` is an Expo SDK 58 app (React Native 0.88, Expo Router). It is a client of the CraftOps
service: it pairs with a server you run, shows its state and sends it commands. It never talks to GitHub
or to an agent provider itself.

| Path | What it is |
|---|---|
| `apps/mobile/app.config.ts` | Name, bundle identifier, URL scheme `craftops://`, plugins, network security settings |
| `apps/mobile/eas.json` | Build profiles (below). No credentials and no project id |
| `apps/mobile/src/app` | Routes: `welcome`, `connect`, `pair`, the four tabs, `tasks/[id]` |
| `apps/mobile/src/lib` | Session (SecureStore), offline cache, push, pure logic and its tests |
| `design-system/craftops/MOBILE-NOTES.md` | Design decisions for the app |

## What you need

- Node 24, pnpm 9, `pnpm install` at the repository root.
- An [Expo account](https://expo.dev) and the EAS CLI: `npm install -g eas-cli`, then `eas login`.
- For iOS: an Apple Developer Program membership. No Mac is needed; EAS builds in the cloud.

Every `eas` command below is run from `apps/mobile`.

## Why Expo Go is not enough

Expo Go cannot receive remote push notifications, and it ships a fixed set of native modules and a fixed
`Info.plist`. This app needs its own push entitlement, its own bundle identifier and URL scheme, and the
network settings in `app.config.ts`. Use a development build: the same app with the Expo developer menu,
loading JavaScript from your computer.

## One-time setup: `eas init`

```sh
eas init
```

This creates the project on your Expo account and prints a project id. `app.config.ts` is a dynamic
config, so EAS cannot write the id into it. It is read from `extra.eas.projectId`:

```ts
extra: { eas: { projectId: process.env.EAS_PROJECT_ID } },
```

Either set `EAS_PROJECT_ID` (locally in your shell, and for cloud builds as an EAS environment variable),
or replace the expression with the literal id and commit it. The id is an identifier, not a secret.
Without it the app builds and runs, but Settings → Notifications says that push is not configured.

Before the first store build, change `ios.bundleIdentifier` and `android.package` from the placeholder
`dev.craftops.mobile` to identifiers you own. They cannot be changed after the app is on the store.
The Signal artwork in `apps/mobile/assets` comes from the [shared icon generator](desktop-build.md#icons).
Rebuild the native app for launcher, splash and notification changes. The iOS launcher uses an opaque
square image. Android uses separate background, foreground and monochrome layers.

## Apple Developer setup (the account owner does this)

1. Join the Apple Developer Program.
2. On the first iOS build, EAS asks to sign in with the Apple ID and offers to create the App ID,
   distribution certificate and provisioning profile. Accept; EAS stores them on your Expo account.
   Nothing is written to this repository.
3. Push: when asked, let EAS create an APNs key (or run `eas credentials` → iOS → Push Notifications).
   The Push Notifications capability is added by the `expo-notifications` plugin.
4. For TestFlight: create the app record in App Store Connect with the same bundle identifier.

## Register test devices

Internal builds (`development`, `preview`) install only on registered devices.

```sh
eas device:create
```

Open the link (or QR code) it prints on each iPhone and install the profile. Rebuild after adding a
device: the provisioning profile lists devices at build time.

## Build profiles

| Profile | Command | Result |
|---|---|---|
| `development` | `eas build -p ios --profile development` | Development build for registered devices. Loads JavaScript from `pnpm dev:mobile` |
| `development-simulator` | `eas build -p ios --profile development-simulator` | Same, for the iOS Simulator (needs a Mac to run) |
| `preview` | `eas build -p ios --profile preview` | Standalone release build for registered devices, JavaScript bundled |
| `production` | `eas build -p ios --profile production` | Store build; the build number is incremented by EAS (`appVersionSource: remote`) |

## Running a development build from Windows

1. `eas build -p ios --profile development`, then install it on the iPhone from the link EAS prints.
   On the phone, turn on Settings → Privacy & Security → Developer Mode.
2. On the computer: `pnpm dev:mobile` (this is `expo start`).
3. Open the CraftOps development build and pick the dev server, or scan the QR code with the camera.
   Phone and computer must be on the same network; otherwise use `pnpm --filter @craftops/mobile start --tunnel`.

Rebuild only when native configuration changes (`app.config.ts`, a new native dependency). JavaScript
changes reload live.

## TestFlight

```sh
eas build -p ios --profile production
eas submit -p ios --profile production
```

`eas submit` asks for the Apple ID and the App Store Connect app. After Apple finishes processing the
build, add testers in App Store Connect → TestFlight. External testers need Beta App Review. The app
declares `usesNonExemptEncryption: false`, so there is no export compliance question per build.

## Connecting the app to a server

The server listens on `127.0.0.1:7420` by default, which a phone cannot reach. Two ways to expose it:

**Tailscale (recommended).** Phone and computer on the same tailnet.

- The desktop app does this itself: creating a pairing code under Settings, Devices publishes the server on the
  tailnet and puts the address in the QR code. It takes the first https port nothing else is published on
  (443, 8443 or 10000), so another program's `tailscale serve` is not replaced.
- By hand, without the desktop app: `tailscale serve 7420` publishes the loopback server as
  `https://<machine>.<tailnet>.ts.net`. Enter that address in the app. The server still sees a loopback bind.
- Or bind the Tailscale address directly: `CRAFTOPS_HOST=<tailscale ip>` and
  `CRAFTOPS_TRUSTED_PRIVATE_NETWORK=1`. Enter the IP address in the app.

**LAN.** `CRAFTOPS_HOST=<lan ip>` (or `0.0.0.0`) and either `CRAFTOPS_TLS_CERT` + `CRAFTOPS_TLS_KEY`, or
`CRAFTOPS_TRUSTED_PRIVATE_NETWORK=1`. The server refuses a non-loopback bind without one of them. Plain
http on a shared network is readable by others on it; prefer Tailscale or TLS.

Rules that decide whether the phone can connect:

- **iOS and plain http.** The app sets `NSAllowsLocalNetworking`. Plain `http://` works for IP addresses,
  `.local` names and single-label host names. Any other host name (including `*.ts.net`) must be `https`
  with a certificate iOS trusts. The connect screen says so when this is the cause.
- **Local network permission.** iOS asks for it on the first connection to a LAN address. If it was
  denied: Settings → Privacy & Security → Local Network.
- **Port.** `7420` is assumed when the address has no port and no `https://`.

Pairing:

- First start of a network-bound server prints a single-use admin code, valid for 10 minutes.
- Later: `craftops pair-code --role operator` (or `viewer`, `admin`) on the server.
- `craftops devices` lists paired devices; `craftops revoke <device-id>` removes one. Signing out in the app revokes
  its own token.

**Demo.** `pnpm demo` starts a server with simulated data. The fixed demo code is accepted only when the
demo server is bound to loopback, so "Try the demo" pairs without a code only through `tailscale serve`.
A demo server bound to a network address prints a one-time code instead; the app offers "Enter a pairing
code instead" when the demo code is refused.

## Push notifications

- Needs a development, preview or production build on a real device, the project id from `eas init`, and
  APNs credentials on the Expo account.
- The app asks for permission only when you press "Turn on notifications" in Settings. It then registers
  its Expo push token with the server it is paired with.
- The server decides what to send (pull request ready, blocker, failure, cost threshold, health). Tapping
  a notification opens the task. The per-kind switches in Settings affect notifications that arrive
  while the app is open; delivery in the background follows the server's policy.

## Android

The code is shared. Differences:

- Build: `eas build -p android --profile development` (APK for internal profiles). No device registration.
- Push needs FCM credentials: create a Firebase project, add `google-services.json`
  (`android.googleServicesFile` in `app.config.ts`), and upload the FCM V1 service account key with
  `eas credentials`. This is not set up in the repository.
- Plain http is allowed by `android:usesCleartextTraffic`, set by the inline plugin in `app.config.ts`.
- Icons are Material Symbols rendered by `expo-symbols`. Task row actions are a long-press bottom sheet, where
  iOS has a native context menu.

## Checks

```sh
pnpm --filter @craftops/mobile typecheck
cd apps/mobile && npx expo-doctor
cd apps/mobile && npx expo export --platform ios --output-dir <a directory outside the repository>
```

Unit tests are `apps/mobile/src/**/*.test.ts` (vitest, pure logic only, no network): `pnpm vitest run apps/mobile`.

## Verified

Checked on Windows 11 on 2026-12-05, with no Mac, no iOS Simulator, no Android emulator and no device.

Run, with result:

- `pnpm --filter @craftops/mobile typecheck`: passed, no errors.
- `pnpm vitest run apps/mobile`: 7 files, 47 tests passed.
- `npx expo-doctor`: "20/20 checks passed. No issues detected!"
- `npx expo export --platform ios`: succeeded, one Hermes bundle of 3.6 MB. Code from the three workspace
  packages is in the bundle. No `metro.config.js` was needed.
- `npx expo export --platform android`: succeeded, one Hermes bundle of 3.7 MB.
- `npx oxlint apps/mobile`: exit code 0.
- `npx expo config`: resolves `app.config.ts`.
- The app's data layer against a demo server on `127.0.0.1`, from a Node script (not the app, not iOS):
  demo pairing, the live connection, the app's own filters and counts on the real snapshot, event paging,
  a task pause seen as a server update, global pause and resume, task detail, device revocation. All passed.

Not run:

- On an iPhone, only the welcome and server screens of a development build have been seen. Nothing else
  on screen has been checked: native tabs, large titles, the offline strip, context menus, the pairing
  redirect, Dynamic Type, VoiceOver, landscape, dark mode.
- The task chat and the searchable repository sheet: written and type-checked, never seen on a device.
  Attaching photos and files uses two native modules (`expo-image-picker`, `expo-file-system`), so the
  development build has to be rebuilt once before attaching works.
- Repositories and Rules (Settings, Automation): written and type-checked, never seen on a device. The
  server calls they make (save, a refused save, a repository override, enable, mode, priority, sync) ran
  against the demo server from a script. Changing anything there needs a device paired as admin.
- Of the `eas` commands, only `eas build -p ios --profile development` has run (it produced installable
  builds). `submit`, TestFlight and the other profiles follow the EAS documentation and have not been
  exercised for this project.
- Any screen against a running server: the check above exercised the client and the pure logic, not the
  interface.
- Screen readers: what VoiceOver and TalkBack actually speak, and the row accessibility actions.
- Push: permission prompt, token registration, delivery, opening a task from a notification.
- SecureStore and the SQLite key-value cache at runtime.
- Android beyond the JavaScript bundle export.
