#!/usr/bin/env node
// Checks the prerequisites for building the desktop app on this OS.
// Usage: node apps/desktop/scripts/verify-env.mjs   (exit 1 when something required is missing)
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const missing = [];
const optional = [];
const ok = (label) => console.log(`ok       ${label}`);

/** stdout of a command, or null when it is absent or fails */
function output(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

function check(found, label, fix, list = missing) {
  if (found) ok(label);
  else list.push(`${label}: ${fix}`);
}

check(Number(process.versions.node.split('.')[0]) >= 24, `Node ${process.versions.node}`, 'install Node 24 or newer');

const host = output('rustc', ['-vV'])?.match(/^host: (.+)$/m)?.[1];
check(host, `Rust toolchain (${host})`, 'install Rust from https://rustup.rs');
const installed = output('rustup', ['target', 'list', '--installed'])?.split(/\s+/) ?? [];
const wanted = {
  win32: ['x86_64-pc-windows-msvc', 'aarch64-pc-windows-msvc'],
  darwin: ['aarch64-apple-darwin', 'x86_64-apple-darwin'],
  linux: [],
}[process.platform] ?? [];
for (const target of new Set([host, ...wanted].filter(Boolean))) {
  check(installed.includes(target), `Rust target ${target}`, `rustup target add ${target}`, target === host ? missing : optional);
}

if (process.platform === 'win32') {
  const vswhere = join(process.env['ProgramFiles(x86)'] ?? '', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  const hasComponent = (id) =>
    Boolean(output(vswhere, ['-latest', '-products', '*', '-requires', id, '-property', 'installationPath']));
  check(
    hasComponent('Microsoft.VisualStudio.Component.VC.Tools.x86.x64'),
    'MSVC x64 build tools',
    'install "Desktop development with C++" from the Visual Studio Build Tools installer',
  );
  check(
    hasComponent('Microsoft.VisualStudio.Component.VC.Tools.ARM64'),
    'MSVC ARM64 build tools',
    'needed only for --target aarch64-pc-windows-msvc: add "MSVC v143 - VS 2022 C++ ARM64 build tools" in the Visual Studio Installer',
    optional,
  );
  const webview2 = '\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';
  check(
    ['HKLM\\SOFTWARE\\WOW6432Node', 'HKLM\\SOFTWARE', 'HKCU\\Software'].some((root) =>
      output('reg', ['query', root + webview2, '/v', 'pv']),
    ),
    'WebView2 runtime',
    'install the Evergreen Bootstrapper from https://developer.microsoft.com/microsoft-edge/webview2/',
  );
  console.log('note     MSI bundles also need the Windows optional feature "VBSCRIPT" (Settings > Apps > Optional features).');
} else if (process.platform === 'darwin') {
  check(output('xcode-select', ['-p']), 'Xcode Command Line Tools', 'run: xcode-select --install');
} else if (process.platform === 'linux') {
  const hasPkg = (name) => spawnSync('pkg-config', ['--exists', name]).status === 0;
  const fix =
    'install the Tauri system packages, e.g. Debian/Ubuntu: sudo apt install libwebkit2gtk-4.1-dev build-essential curl wget file libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev' +
    ' | Fedora: sudo dnf install webkit2gtk4.1-devel openssl-devel curl wget file libappindicator-gtk3-devel librsvg2-devel libxdo-devel' +
    ' | Arch: sudo pacman -S --needed webkit2gtk-4.1 base-devel curl wget file openssl libappindicator-gtk3 librsvg xdotool';
  check(hasPkg('webkit2gtk-4.1'), 'webkit2gtk 4.1', fix);
  check(hasPkg('ayatana-appindicator3-0.1') || hasPkg('appindicator3-0.1'), 'libappindicator (tray)', fix);
  check(hasPkg('librsvg-2.0'), 'librsvg', fix);
} else {
  missing.push(`unsupported host OS "${process.platform}"`);
}

for (const line of optional) console.log(`optional ${line}`);
for (const line of missing) console.error(`MISSING  ${line}`);
process.exit(missing.length ? 1 : 0);
