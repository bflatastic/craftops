#!/usr/bin/env node
// Builds the desktop installers for the host OS and prints where they landed.
// Usage: node apps/desktop/scripts/build.mjs [--target <rust-triple>] [--debug] [-- <extra tauri build args>]
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import cli from '@tauri-apps/cli';

const HOSTS = {
  win32: { bundles: 'nsis,msi', triple: 'windows' },
  darwin: { bundles: 'app,dmg', triple: 'apple' },
  linux: { bundles: 'appimage,deb,rpm', triple: 'linux' },
};

function fail(message) {
  console.error(`build: ${message}`);
  process.exit(1);
}

const { values, positionals } = parseArgs({
  options: { target: { type: 'string' }, debug: { type: 'boolean', default: false } },
  allowPositionals: true,
});
const host = HOSTS[process.platform];
if (!host) fail(`unsupported host OS "${process.platform}"`);
if (values.target && !values.target.includes(host.triple)) {
  fail(`${values.target} cannot be bundled on ${process.platform}; build it on its own OS (see docs/desktop-build.md)`);
}

const appDir = fileURLToPath(new URL('..', import.meta.url));
const args = ['build', '--bundles', host.bundles];
if (values.target) args.push('--target', values.target);
if (values.debug) args.push('--debug');
if (!process.env.TAURI_SIGNING_PRIVATE_KEY) {
  console.warn('build: TAURI_SIGNING_PRIVATE_KEY is not set; building without updater artifacts (.sig). Not a releasable build.');
  args.push('--config', JSON.stringify({ bundle: { createUpdaterArtifacts: false } }));
}

args.push(...positionals);

const started = Date.now();
process.chdir(appDir);
await cli.run(args, 'tauri').catch((error) => fail(error.message));

const bundleDir = join(
  process.env.CARGO_TARGET_DIR ?? join(appDir, 'src-tauri', 'target'),
  values.target ?? '',
  values.debug ? 'debug' : 'release',
  'bundle',
);
const artifacts = existsSync(bundleDir)
  ? readdirSync(bundleDir).flatMap((kind) =>
      readdirSync(join(bundleDir, kind))
        .map((name) => join(bundleDir, kind, name))
        // skips leftovers of earlier builds and the bundler's scratch directories
        .filter((path) => statSync(path).mtimeMs >= started && (statSync(path).isFile() || path.endsWith('.app'))),
    )
  : [];
if (artifacts.length === 0) fail(`no artifacts found in ${bundleDir}`);
console.log('\nArtifacts:');
for (const path of artifacts) {
  const { size } = statSync(path);
  console.log(`  ${path}${path.endsWith('.app') ? '' : `  (${(size / 1024 / 1024).toFixed(1)} MB)`}`);
}
