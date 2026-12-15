// Generate native icons from the same vector the desktop title bar and browser use.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';

const native = fileURLToPath(new URL('../src-tauri/', import.meta.url));
const mobile = fileURLToPath(new URL('../../mobile/assets/', import.meta.url));
const source = join(native, 'app-icon.svg');
const artwork = readFileSync(source, 'utf8');
const tile = artwork.match(/<rect id="tile"[^>]*\/>/)?.[0];
const signal = artwork.match(/<g id="signal">[\s\S]*?<\/g>/)?.[0];
if (!tile || !signal) throw new Error('Expected separate tile and signal layers in app-icon.svg');

const output = mkdtempSync(join(tmpdir(), 'craftops-icons-'));
const cli = fileURLToPath(import.meta.resolve('@tauri-apps/cli/tauri.js'));
const render = (input, ...options) => execFileSync(process.execPath, [cli, 'icon', input, '--output', output, ...options], { windowsHide: true });
function raster(name, svg, size = 1024, opaque = false) {
  const input = join(output, `${name}.svg`);
  writeFileSync(input, svg);
  render(input, '--png', String(size));
  const file = join(output, `${size}x${size}.png`);
  const target = join(mobile, `${name}.png`);
  if (!opaque) return copyFileSync(file, target);
  // Apple app icons must have no alpha channel, even when every pixel is fully opaque.
  const pixels = PNG.sync.read(readFileSync(file));
  if (pixels.data.some((v, i) => i % 4 === 3 && v !== 255)) throw new Error(`${name} has transparent pixels`);
  writeFileSync(target, PNG.sync.write(pixels, { colorType: 2 }));
}

try {
  render(source);
  for (const name of ['32x32.png', '128x128.png', '128x128@2x.png', 'icon.png', 'icon.ico', 'icon.icns']) {
    copyFileSync(join(output, name), join(native, 'icons', name));
  }
  copyFileSync(join(output, 'icon.png'), join(mobile, 'signal.png'));

  const square = artwork.replace(tile, tile.replace(/ rx="[^"]+"/, ''));
  const glyph = artwork.replace(tile, '');
  const mono = glyph.replace(/fill="#[a-f\d]{6}"/gi, 'fill="#FFFFFF"');
  // Center the foreground inside Android's adaptive mask, leaving room for launcher motion.
  const adaptive = (svg) => svg.replace('<g id="signal">', '<g transform="translate(11 11) scale(.78)">');
  raster('icon', square, 1024, true);
  raster('icon-background', square.replace(signal, ''), 1024, true);
  raster('icon-foreground', adaptive(glyph));
  raster('icon-monochrome', adaptive(mono));
  raster('notification', mono, 96);
} finally {
  rmSync(output, { recursive: true, force: true });
}
