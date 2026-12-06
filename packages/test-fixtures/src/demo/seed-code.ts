import { changes, patch } from './seed-kit';

/** The changes the demo's agents and contributors "wrote", against FigCraft's (and PhotoCraft's) invented source tree. */
export const CODE = {
  snap: changes(
    patch('src/canvas/snap.ts', 38, `
 export function snapToGrid(frame: Frame, grid: number): Point {
-  const { x, y } = frame.position;
-  return { x: Math.round(x / grid) * grid, y: Math.round(y / grid) * grid };
+  // a rotated frame's position is its unrotated origin: snap what the user sees, the bounding box
+  const box = frame.rotation === 0 ? frame.bounds : rotatedBounds(frame.bounds, frame.rotation);
+  const dx = Math.round(box.x / grid) * grid - box.x;
+  const dy = Math.round(box.y / grid) * grid - box.y;
+  return { x: frame.position.x + dx, y: frame.position.y + dy };
 }
`),
    patch('src/canvas/snap.test.ts', 52, `
   expect(snapToGrid(frame({ x: 13, y: 7 }), 8)).toEqual({ x: 16, y: 8 });
 });
+
+it('snaps the visible corner of a rotated frame', () => {
+  const rotated = frame({ x: 13, y: 7, width: 40, height: 20, rotation: 90 });
+  const snapped = snapToGrid(rotated, 8);
+  expect(rotatedBounds({ ...rotated.bounds, ...snapped }, 90).x % 8).toBe(0);
+});
`, "describe('snapToGrid', () => {"),
  ),
  svgClip: changes(
    patch('src/export/svg/serialize.ts', 91, `
 function serializeGroup(group: GroupNode, ctx: SvgContext): string {
-  const children = group.children.map((child) => serializeNode(child, ctx)).join('');
-  return \`<g\${attrs(group)}>\${children}</g>\`;
+  // clip paths were emitted for top-level groups only; a nested group inherited none
+  const clip = group.clipPath ? ctx.defs.clipPath(group.id, group.clipPath) : null;
+  const children = group.children.map((child) => serializeNode(child, ctx)).join('');
+  return \`<g\${attrs(group)}\${clip ? \` clip-path="url(#\${clip})"\` : ''}>\${children}</g>\`;
 }
`, 'function serializeNode(node: SceneNode, ctx: SvgContext): string {'),
    patch('src/export/svg/serialize.test.ts', 118, `
+it('keeps the clip path of a group nested in another group', () => {
+  const svg = exportSvg(doc(group({ children: [group({ clipPath: rect(0, 0, 10, 10), children: [ellipse()] })] })));
+  expect(svg.match(/<clipPath /g)).toHaveLength(1);
+  expect(svg).toContain('clip-path="url(#clip-');
+});
+
 it('omits empty groups', () => {
`),
  ),
  hex: patch('src/ui/panels/color/hex.ts', 12, `
-const HEX = /^#?([0-9a-f]{6})$/i;
+const HEX = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i;

 export function parseHex(input: string): Rgb | null {
   const match = HEX.exec(input.trim());
   if (!match?.[1]) return null;
-  const value = Number.parseInt(match[1], 16);
+  // #abc is shorthand for #aabbcc
+  const digits = match[1].length === 3 ? [...match[1]].map((c) => c + c).join('') : match[1];
+  const value = Number.parseInt(digits, 16);
   return { r: value >> 16, g: (value >> 8) & 0xff, b: value & 0xff };
 }
`),
  ticks: patch('src/ui/rulers/ticks.ts', 27, `
 export function tickStep(zoom: number): number {
-  return zoom >= 1 ? 10 : 50;
+  // keep labels at least MIN_LABEL_GAP screen pixels apart at any zoom
+  const raw = MIN_LABEL_GAP / zoom;
+  const magnitude = 10 ** Math.floor(Math.log10(raw));
+  return [1, 2, 5, 10].map((m) => m * magnitude).find((step) => step >= raw) ?? magnitude * 10;
 }
`, 'const MIN_LABEL_GAP = 48;'),
  square: changes(
    patch('src/tools/shape/rect.ts', 44, `
 export function dragRect(origin: Point, pointer: Point, modifiers: Modifiers): Rect {
-  const width = pointer.x - origin.x;
-  const height = pointer.y - origin.y;
+  let width = pointer.x - origin.x;
+  let height = pointer.y - origin.y;
+  if (modifiers.shift) {
+    // constrain to a square, keeping the drag direction on each axis
+    const side = Math.max(Math.abs(width), Math.abs(height));
+    width = Math.sign(width || 1) * side;
+    height = Math.sign(height || 1) * side;
+  }
   return normalize({ x: origin.x, y: origin.y, width, height });
 }
`),
    patch('src/tools/shape/rect.test.ts', 30, `
+it('constrains to a square while Shift is held, in every drag direction', () => {
+  expect(dragRect({ x: 0, y: 0 }, { x: 40, y: 10 }, { shift: true })).toMatchObject({ width: 40, height: 40 });
+  expect(dragRect({ x: 0, y: 0 }, { x: -40, y: 10 }, { shift: true })).toMatchObject({ x: -40, width: 40, height: 40 });
+});
+
 it('normalizes negative sizes', () => {
`),
  ),
  dpr: patch('src/export/png/raster.ts', 19, `
 export function createExportCanvas(frame: Frame, scale: number): OffscreenCanvas {
-  const canvas = new OffscreenCanvas(frame.width * scale, frame.height * scale);
+  // export scale is in CSS pixels: multiply by the display's pixel ratio or HiDPI exports come out half size
+  const ratio = scale * (globalThis.devicePixelRatio ?? 1);
+  const canvas = new OffscreenCanvas(Math.round(frame.width * ratio), Math.round(frame.height * ratio));
   const context = canvas.getContext('2d')!;
-  context.scale(scale, scale);
+  context.scale(ratio, ratio);
   return canvas;
 }
`),
  reorder: patch('src/ui/panels/layers/reorder.ts', 63, `
 export function dropIndex(rows: LayerRow[], pointerY: number, dragged: number): number {
   const over = rows.findIndex((row) => pointerY < row.top + row.height / 2);
-  return over === -1 ? rows.length : over;
+  const target = over === -1 ? rows.length : over;
+  // removing the dragged row shifts everything below it up by one
+  return target > dragged ? target - 1 : target;
 }
`),
  penClose: patch('src/tools/pen/path.ts', 102, `
 export function closePath(path: PenPath): PenPath {
-  return { ...path, closed: true, anchors: [...path.anchors, path.anchors[0]!] };
+  const [first] = path.anchors;
+  const last = path.anchors.at(-1);
+  // clicking the first anchor to close already placed a point on top of it: merge instead of duplicating
+  const anchors = first && last && samePoint(first, last) ? path.anchors.slice(0, -1) : path.anchors;
+  return { ...path, closed: true, anchors };
 }
`),
  presence: changes(
    patch('src/collab/presence.ts', 57, `
 export function applyPresence(state: PresenceState, update: PresenceUpdate): PresenceState {
-  return { ...state, cursors: { ...state.cursors, [update.clientId]: update.cursor } };
+  const known = state.clocks[update.clientId] ?? -1;
+  // updates arrive out of order when two clients edit the same frame: drop the stale one instead of jumping back
+  if (update.clock <= known) return state;
+  return {
+    cursors: { ...state.cursors, [update.clientId]: update.cursor },
+    clocks: { ...state.clocks, [update.clientId]: update.clock },
+  };
 }
`),
    patch('src/collab/presence.test.ts', 41, `
+it('ignores a cursor update older than the one already applied', () => {
+  const fresh = applyPresence(empty, { clientId: 'b', clock: 7, cursor: { x: 90, y: 40 } });
+  expect(applyPresence(fresh, { clientId: 'b', clock: 6, cursor: { x: 10, y: 10 } })).toBe(fresh);
+});
`),
  ),
  smoke: changes(
    patch('.github/workflows/export-smoke.yml', 0, `
+name: export-smoke
+on:
+  pull_request:
+    paths: ['src/export/**']
+jobs:
+  smoke:
+    runs-on: ubuntu-latest
+    steps:
+      - uses: actions/checkout@v4
+      - run: corepack enable && pnpm install --frozen-lockfile
+      - run: pnpm vitest run src/export/smoke.test.ts
`),
    patch('src/export/smoke.test.ts', 0, `
+import { expect, it } from 'vitest';
+import { exportPdf, exportPng, exportSvg } from './index';
+import { sampleDocument } from './fixtures';
+
+it.each([exportSvg, exportPng, exportPdf])('%o exports the sample document without throwing', async (run) => {
+  expect((await run(sampleDocument)).byteLength).toBeGreaterThan(0);
+});
`),
  ),
  caret: patch('src/tools/text/caret.ts', 76, `
 export function restoreCaret(editor: TextEditor, entry: HistoryEntry): void {
-  editor.setCaret(entry.lineStart);
+  // the entry stores the caret as a document offset; lineStart was only ever right for single-line frames
+  const offset = Math.min(entry.caretOffset, editor.length);
+  editor.setCaret(offset);
+  editor.scrollIntoView(offset);
 }
`),
  manifest: patch('src/plugins/manifest.ts', 33, `
 export function parseManifest(raw: unknown): PluginManifest {
-  const manifest = ManifestV1.parse(raw);
-  return upgrade(manifest);
+  // v2 manifests carry "manifestVersion": 2 and were rejected by the v1 schema before they could be upgraded
+  const version = typeof raw === 'object' && raw !== null && 'manifestVersion' in raw ? raw.manifestVersion : 1;
+  return version === 2 ? ManifestV2.parse(raw) : upgrade(ManifestV1.parse(raw));
 }
`),
  guides: patch('src/canvas/guides.ts', 21, `
 export function guidesFor(selection: Frame[], others: Frame[]): Guide[] {
-  const [frame] = selection;
-  if (!frame || selection.length > 1) return [];
-  return alignmentGuides(frame.bounds, others);
+  if (!selection.length) return [];
+  // a multi-selection aligns as one box: its union bounds
+  const bounds = selection.length === 1 ? selection[0]!.bounds : unionBounds(selection.map((f) => f.bounds));
+  return alignmentGuides(bounds, others.filter((f) => !selection.includes(f)));
 }
`),
  pdfClip: patch('src/export/pdf/writer.ts', 140, `
 function writeGroup(group: GroupNode, out: PdfStream): void {
   out.save();
+  if (group.clipPath) {
+    // W n: intersect the clipping path, then end the path without painting it
+    writePath(group.clipPath, out);
+    out.op('W n');
+  }
   for (const child of group.children) writeNode(child, out);
   out.restore();
 }
`),
  reconnect: patch('src/collab/reconnect.ts', 48, `
 export async function resume(session: Session): Promise<void> {
   await session.socket.reopen();
-  session.pending = [];
   const remote = await session.fetchSince(session.lastAckedClock);
+  // operations made while offline were dropped here: rebase them on what the server has, then send
+  const rebased = session.pending.map((op) => transform(op, remote));
   session.apply(remote);
+  session.pending = [];
+  for (const op of rebased) session.send(op);
 }
`),
  mathInput: patch('src/ui/panels/inspector/numeric.ts', 15, `
 export function parseNumeric(input: string, current: number): number {
-  const value = Number.parseFloat(input);
-  return Number.isFinite(value) ? value : current;
+  // "120*2", "50%+8": a tiny arithmetic grammar, never eval
+  const value = evaluate(tokenize(input.replaceAll('%', \`*\${current}/100\`)));
+  return value !== null && Number.isFinite(value) ? value : current;
 }
`),
  zod: changes(
    patch('package.json', 31, `
     "y-protocols": "^1.0.6",
-    "zod": "^3.23.8"
+    "zod": "^4.1.5"
   },
`, '"dependencies": {'),
    patch('pnpm-lock.yaml', 88, `
       zod:
-        specifier: ^3.23.8
-        version: 3.23.8
+        specifier: ^4.1.5
+        version: 4.1.5
`),
    patch('src/plugins/manifest-schema.ts', 9, `
-  permissions: z.array(z.string()).nonempty(),
-  entry: z.string().url(),
+  permissions: z.array(z.string()).min(1),
+  entry: z.url(),
 });
`, 'export const ManifestV2 = z.object({'),
  ),
  tooltip: patch('src/ui/toolbar/tooltip.ts', 8, `
 export function shortcutLabel(shortcut: Shortcut, platform: Platform): string {
-  return shortcut.keys.map((key) => (key === 'mod' ? '⌘' : key)).join('');
+  const mac = platform === 'macos';
+  // Windows and Linux spell the modifier out and join keys with "+"
+  return shortcut.keys.map((key) => (key === 'mod' ? (mac ? '⌘' : 'Ctrl') : key)).join(mac ? '' : '+');
 }
`),
  paste: patch('src/tools/text/paste.ts', 22, `
 export async function pasteInto(frame: TextFrame, clipboard: ClipboardLike): Promise<void> {
   const text = await clipboard.readText();
-  const lines = text.split('\\n');
-  frame.insert(lines[0]!.trimEnd());
+  // an empty clipboard has no first line
+  if (text === '') return;
+  const [first = '', ...rest] = text.split('\\n');
+  frame.insert(first.trimEnd());
+  for (const line of rest) frame.insertLine(line.trimEnd());
 }
`),
  pencil: patch('src/tools/pencil/stroke.ts', 30, `
 function widthAt(event: PointerEvent, base: number): number {
-  return base;
+  // mouse events report 0.5 while a button is down; only pens carry real pressure
+  return event.pointerType === 'pen' ? base * (0.25 + event.pressure * 1.5) : base;
 }
`),
  zoomFit: patch('src/canvas/viewport.ts', 84, `
 export function zoomToFit(content: Rect, viewport: Size, padding = 32): Viewport {
-  const zoom = Math.min(viewport.width / content.width, viewport.height / content.height);
-  return centerOn(content, zoom - padding / viewport.width);
+  // subtract the padding in screen pixels on both axes instead of shaving a width-dependent fraction off the zoom
+  const zoom = Math.min((viewport.width - padding * 2) / content.width, (viewport.height - padding * 2) / content.height);
+  return centerOn(content, clampZoom(zoom));
 }
`),
  rulerShortcut: changes(
    patch('src/shortcuts/registry.ts', 58, `
   { id: 'view.zoom-to-fit', keys: ['shift', '1'], run: (app) => app.viewport.zoomToFit() },
+  { id: 'view.toggle-rulers', keys: ['shift', 'r'], run: (app) => app.settings.toggle('rulers') },
   { id: 'view.toggle-grid', keys: ['mod', "'"], run: (app) => app.settings.toggle('grid') },
`),
    patch('src/ui/rulers/Rulers.tsx', 14, `
 export function Rulers() {
   const zoom = useViewport((v) => v.zoom);
+  const visible = localStorage.getItem('rulers') !== 'off';
+  if (!visible) return null;
   return <RulerLayer step={tickStep(zoom)} />;
 }
`),
  ),
  rulerShortcutFixed: changes(
    patch('src/shortcuts/registry.ts', 58, `
   { id: 'view.zoom-to-fit', keys: ['shift', '1'], run: (app) => app.viewport.zoomToFit() },
+  { id: 'view.toggle-rulers', keys: ['shift', 'r'], run: (app) => app.settings.toggle('rulers') },
   { id: 'view.toggle-grid', keys: ['mod', "'"], run: (app) => app.settings.toggle('grid') },
`),
    patch('src/ui/rulers/Rulers.tsx', 14, `
 export function Rulers() {
   const zoom = useViewport((v) => v.zoom);
+  const visible = useSetting('rulers');
+  if (!visible) return null;
   return <RulerLayer step={tickStep(zoom)} />;
 }
`),
    patch('src/shortcuts/registry.test.ts', 22, `
+it('toggles rulers with Shift+R', () => {
+  press(app, ['shift', 'r']);
+  expect(app.settings.get('rulers')).toBe(false);
+});
`),
  ),
  exif: patch('src/import/exif.ts', 36, `
 export function orientedSize(image: DecodedImage): Size {
-  return { width: image.width, height: image.height };
+  // orientations 5–8 are rotated a quarter turn: width and height swap
+  const quarterTurn = image.exif.orientation >= 5;
+  return quarterTurn ? { width: image.height, height: image.width } : { width: image.width, height: image.height };
 }
`),
  exportFolder: patch('src/export/batch/dialog.ts', 21, `
 export function openBatchExport(photos: Photo[]): BatchExportDialog {
-  return new BatchExportDialog(photos, { folder: defaultFolder() });
+  // offer the folder chosen last time, when it still exists
+  return new BatchExportDialog(photos, { folder: settings.get('batchExport.folder') ?? defaultFolder() });
 }
`),
  curves: changes(
    patch('src/adjust/curves/histogram.ts', 10, `
-export function histogram(pixels: Uint8ClampedArray): Uint32Array {
-  const bins = new Uint32Array(256);
-  for (let i = 0; i < pixels.length; i += 4) bins[luma(pixels, i)]++;
+export function histogram(pixels: Uint8ClampedArray, channel: Channel = 'luma'): Uint32Array {
+  const bins = new Uint32Array(256);
+  const offset = CHANNEL_OFFSET[channel];
+  for (let i = 0; i < pixels.length; i += 4) bins[channel === 'luma' ? luma(pixels, i) : pixels[i + offset]]++;
   return bins;
 }
`),
    patch('src/adjust/curves/CurvesPanel.tsx', 48, `
   const pixels = useImagePixels();
-  const bins = useMemo(() => histogram(pixels), [pixels]);
+  const bins = histogram(pixels, channel);
+  const max = Math.max(...bins);
   return (
     <Panel title="Curves">
-      <HistogramPlot bins={bins} />
+      <ChannelTabs value={channel} onChange={setChannel} />
+      <HistogramPlot bins={bins} max={max} color={CHANNEL_COLOR[channel]} />
`),
  ),
  eyedropper: patch('src/tools/eyedropper/sample.ts', 17, `
 export function sampleAt(canvas: HTMLCanvasElement, pointer: Point): Rgb {
-  const [r, g, b] = context(canvas).getImageData(pointer.x, pointer.y, 1, 1).data;
+  // the backing store is larger than the element when the canvas is scaled: map CSS pixels to device pixels
+  const box = canvas.getBoundingClientRect();
+  const x = Math.floor((pointer.x - box.left) * (canvas.width / box.width));
+  const y = Math.floor((pointer.y - box.top) * (canvas.height / box.height));
+  const [r, g, b] = context(canvas).getImageData(x, y, 1, 1).data;
   return { r: r ?? 0, g: g ?? 0, b: b ?? 0 };
 }
`),
  duplicate: patch('src/shortcuts/duplicate.ts', 0, `
+import type { App } from '../app';
+
+/** Mod+D: duplicate the selection exactly where it is; the copy becomes the selection. */
+export function duplicateInPlace(app: App): void {
+  const copies = app.selection.map((node) => app.document.clone(node, { offset: { x: 0, y: 0 } }));
+  app.history.commit('Duplicate', () => app.document.insertAfter(app.selection.at(-1)!, copies));
+  app.select(copies);
+}
`),
  pixelSnap: patch('src/canvas/snap.ts', 12, `
 export interface SnapOptions {
   grid: number;
+  /** snap to whole device pixels instead of the document grid */
+  pixelGrid: boolean;
 }

-export const effectiveGrid = (options: SnapOptions) => options.grid;
+export const effectiveGrid = (options: SnapOptions, zoom: number) => (options.pixelGrid ? 1 / zoom : options.grid);
`),
  serializer: patch('src/export/shared/path-serializer.ts', 0, `
+import type { PathCommand } from '../../canvas/path';
+
+/** One walk over a path's commands for every export format; SVG and PDF only differ in the operators they print. */
+export function serializePath(commands: PathCommand[], ops: Record<PathCommand['type'], string>): string {
+  return commands.map((c) => [...c.points.flatMap((p) => [round(p.x), round(p.y)]), ops[c.type]].join(' ')).join(' ');
+}
+
+const round = (n: number) => Math.round(n * 1000) / 1000;
`),
  pdfSerializer: patch('src/export/pdf/writer.ts', 96, `
 function writePath(path: PathNode, out: PdfStream): void {
-  for (const command of path.commands) {
-    if (command.type === 'move') out.op(\`\${command.points[0]!.x} \${command.points[0]!.y} m\`);
-    else if (command.type === 'line') out.op(\`\${command.points[0]!.x} \${command.points[0]!.y} l\`);
-    else out.op(\`\${command.points.flatMap((p) => [p.x, p.y]).join(' ')} c\`);
-  }
+  out.op(serializePath(path.commands, { move: 'm', line: 'l', curve: 'c', close: 'h' }));
 }
`),
  tickSpacing: patch('src/ui/rulers/ticks.ts', 41, `
 export function tickPositions(start: number, end: number, step: number): number[] {
   const first = Math.ceil(start / step) * step;
-  return Array.from({ length: Math.floor((end - first) / step) }, (_, i) => first + i * step);
+  // the last tick sits exactly on \`end\` when the range is a multiple of the step
+  return Array.from({ length: Math.floor((end - first) / step) + 1 }, (_, i) => first + i * step);
 }
`),
  tickSpacingTested: changes(
    patch('src/ui/rulers/ticks.ts', 41, `
 export function tickPositions(start: number, end: number, step: number): number[] {
   const first = Math.ceil(start / step) * step;
-  return Array.from({ length: Math.floor((end - first) / step) }, (_, i) => first + i * step);
+  if (first > end) return [];
+  // the last tick sits exactly on \`end\` when the range is a multiple of the step
+  return Array.from({ length: Math.floor((end - first) / step) + 1 }, (_, i) => first + i * step);
 }
`),
    patch('src/ui/rulers/ticks.test.ts', 12, `
+it('includes the tick on the end of the range', () => {
+  expect(tickPositions(0, 100, 50)).toEqual([0, 50, 100]);
+  expect(tickPositions(101, 102, 50)).toEqual([]);
+});
`),
  ),
};
