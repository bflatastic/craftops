import { DEFAULT_POLICY, NEEDS_APPROVAL } from '@craftops/contracts';
import type { Repo } from '@craftops/contracts';
import { fakeSha } from '../github';
import { CODE } from './seed-code';
import { GITHUB, YOU, ci, createKit, repoSlugOf, workItem } from './seed-kit';
import type { StoryInit } from './seed-kit';
import type { DemoSeed } from './types';

export { DEMO_BOT_LOGIN } from './seed-kit';

const CI = ['ci / build', 'ci / test (ubuntu)', 'ci / visual-regression'] as const;
const NO_SLOT = 'Waiting for a free agent slot (2 of 2 in use)';
const TITLE = { snap: 'Snap-to-grid ignores rotated frames', svgClip: 'Export: SVG drops clip paths on nested groups' };

/**
 * What a new demo starts from: two weeks of history in the fictional `artcraft-demo` organisation, with every task state on
 * the board. Pure: the same `now` always gives the same seed.
 */
export function buildDemoSeed(now: number): DemoSeed {
  const kit = createKit(now);
  const { ago, day, event, iso } = kit;

  // figcraft works by itself; in photocraft the user picks what is worked on
  const fig = kit.repo('figcraft', { enabled: true, mode: 'draft_pr', autoStart: true, priority: 1, health: 'ok', lastSyncedAt: iso(ago(2)) });
  const photo = kit.repo('photocraft', { enabled: true, health: 'ok', lastSyncedAt: iso(ago(2)) });
  kit.repo('vectorcraft');
  kit.repo('materialcraft', { priority: 3 });

  /** a FigCraft issue a maintainer labelled for the service */
  const issue = (number: number, title: string, init: Omit<StoryInit, 'author'> & { author?: string }) =>
    kit.story(fig, 'issue', number, title, { author: 'halcyon-kit', ...init, labels: ['agent', ...(init.labels ?? [])] });
  const pull = (repo: Repo, number: number, title: string, init: StoryInit) => kit.story(repo, 'pr_review', number, title, { ci: ci('passed', CI[0], CI[1]), ...init });

  /* ───── two weeks of history ───── */

  issue(96, 'Export: PNG export ignores device pixel ratio on HiDPI displays', {
    at: day(13, 9), labels: ['bug'], complexity: 'small', scope: ['src/export/png/'], code: CODE.dpr, tests: 'src/export/png — 17 passed',
    body: 'Exporting a 400×300 frame at 1× on a 2× display gives a PNG that looks soft next to the canvas. The export canvas should account for `devicePixelRatio`.',
    plan: 'Multiply the export scale by the device pixel ratio when the export canvas is created, and round the backing size to whole pixels.',
    reads: ['src/export/png/index.ts', 'src/export/png/raster.test.ts', 'src/canvas/viewport.ts'],
  })
    .triage()
    .implement(14, 1.96)
    .validate()
    .review(6, 0.55, 'The export canvas is sized in device pixels and the context scale matches it. The existing raster tests run at both ratios.', [], {
      notes: ['The on-screen renderer already multiplies by the pixel ratio; only the exporter built its own canvas without it', 'Math.round on both dimensions avoids a transparent seam at fractional sizes'],
    })
    .publish(101, ci('pending', ...CI))
    .ciPassed(9)
    .at(day(12, 10.5))
    .merged();

  issue(98, 'Add CMYK preview mode', {
    at: day(12, 14), labels: ['enhancement'], complexity: 'large', scope: ['src/export/color/'],
    body: 'Print designers want to see a document in CMYK before exporting. A view toggle with a soft-proof transform would do.',
    plan: 'Add a soft-proof colour transform behind a view toggle; the conversion uses a bundled ICC profile.',
    reads: ['src/export/color/profile.ts', 'src/export/color/convert.ts', 'src/canvas/renderer.ts', 'src/ui/panels/view/ViewMenu.tsx'],
    notes: [
      '[Grep] "icc" in src/ — 2 matches, both in src/export/color/profile.ts',
      'profile.ts can embed a profile in an export but nothing converts colours at render time',
      'A soft proof needs a per-pixel transform: doing it on the main thread would stall the canvas',
      '[Read] src/canvas/shaders/composite.frag',
      'Plan: 3D lookup table generated once per profile, sampled in the composite shader',
      '[Write] src/export/color/lut.ts (+64 −0)',
      '[Bash] $ pnpm vitest run src/export/color — 9 passed',
      'Next: wire the view toggle and the shader uniform',
    ],
  })
    .triage()
    .implement(7, 0.41, { fail: ['cancelled', 'The issue was closed on GitHub'] })
    .closed('Closed on GitHub as not planned');

  issue(112, 'Pen tool: closing a path leaves a duplicate anchor point', {
    at: day(8, 10), labels: ['bug'], complexity: 'small', scope: ['src/tools/pen/'], code: CODE.penClose, tests: 'src/tools/pen — 26 passed',
    body: 'Click the first anchor to close a path, then select all anchors: the start point is there twice, and dragging it tears the shape open.',
    plan: 'When the last anchor sits on the first, merge them on close instead of appending another copy of the first anchor.',
    reads: ['src/tools/pen/tool.ts', 'src/tools/pen/path.test.ts', 'src/canvas/geometry.ts'],
  })
    .triage()
    .implement(17, 2.12)
    .validate()
    .review(7, 0.61, 'Closing no longer appends the first anchor, and a path closed by clicking its start keeps one point there. Covered by the updated path tests.', [], {
      notes: ['The renderer draws the closing segment from the `closed` flag, so the repeated first anchor was never needed', 'samePoint compares with the tool tolerance, which matches how the click was hit-tested'],
    })
    .publish(118, ci('pending', ...CI))
    .ciPassed(11)
    .at(day(7, 9.5))
    .merged();

  /* ───── the busy day: most of the week's work landed here ───── */

  issue(120, 'Collab: cursor presence flickers when two users edit the same frame', {
    at: day(4, 7.2), labels: ['bug', 'priority: high'], complexity: 'large', scope: ['src/collab/'], code: CODE.presence, tests: 'src/collab — 58 passed',
    body: 'With two people editing one frame, the other cursor jumps back to where it was a moment ago several times a second.',
    plan: 'Presence updates arrive out of order. Give each client a logical clock and drop updates older than the one already applied.',
    reads: ['src/collab/session.ts', 'src/collab/transport.ts', 'src/collab/presence.test.ts'],
  })
    .triage('queued', 'Ready to start', 0.04)
    .implement(30, 0.84, { fail: ['timeout', 'No answer within 30 minutes'] })
    .implement(24, 2.38, { model: 'claude-opus-5-5' })
    .validate()
    .review(9, 0.62, 'The ordering fix is right, but the clock map it adds is never cleaned up.', [
      ['major', 'src/collab/presence.ts:63', 'Clock entries are never removed', '`clocks` gains an entry per client and nothing deletes it when the client leaves. A long-lived document with many short sessions grows the presence state without bound and re-broadcasts it on every join.', 'Delete the client’s clock where its cursor is removed, in `removeClient`.'],
    ])
    .implement(11, 0.52)
    .validate()
    .review(6, 0.38, 'Stale updates are dropped and a departing client’s clock is removed with its cursor. Both paths are tested.', [], {
      notes: ['removeClient now deletes from `cursors` and `clocks` together', 'The stale-update test fails on main and passes here'],
    })
    .publish(127, ci('pending', ...CI))
    .ciPassed(12)
    .at(day(3, 9.7))
    .merged();

  issue(117, 'Text tool: caret jumps to line start after undo', {
    at: day(4, 8), labels: ['bug'], complexity: 'medium', scope: ['src/tools/text/'], code: CODE.caret, revision: DEFAULT_POLICY.review.maxRevisions - 2, tests: 'src/tools/text — 73 passed',
    body: 'Type a few words in the middle of a paragraph and press undo: the caret lands at the start of the line instead of where the text was.',
    plan: 'Restore the caret from the document offset stored on the history entry, and keep it in view.',
    reads: ['src/tools/text/history.ts', 'src/tools/text/editor.ts', 'src/tools/text/caret.test.ts'],
  })
    .triage()
    .implement(16, 1.67)
    .validate()
    .review(7, 0.46, 'Single-line undo is fixed. Undoing a multi-line edit still puts the caret in the wrong place.', [
      ['blocking', 'src/tools/text/caret.ts:78', 'Undo of a multi-line paste leaves the caret at the end of the document', '`entry.caretOffset` is recorded after the edit. Once undo has removed the pasted text that offset is past the end, so `Math.min` clamps it to `editor.length` instead of returning to where the paste began.', 'Record the caret before and after the edit on `HistoryEntry`; restore `caretBefore` on undo and `caretAfter` on redo.'],
      ['minor', 'src/tools/text/caret.ts:80', 'scrollIntoView runs even when the caret is visible', 'Every undo now scrolls, so the frame jumps although the caret is already on screen.', 'Call it only when `editor.isOffsetVisible(offset)` is false.'],
    ])
    .implement(9, 0.88)
    .validate()
    .review(6, 0.41, 'Undo is right now. Redo uses the same field and is not.', [
      ['blocking', 'src/tools/text/caret.ts:79', 'Redo restores the pre-edit caret', 'The revision added `caretBefore` and reads it for both directions. After undo then redo the caret sits before the re-inserted text instead of after it.', 'Pass the direction into `restoreCaret` and use `caretAfter` for redo; add a redo case to caret.test.ts.'],
    ])
    .implement(8, 0.79)
    .validate()
    .review(6, 0.39, 'Undo and redo are correct for single edits. Coalesced typing still restores the wrong offset; this is one more round on the same bookkeeping.', [
      ['blocking', 'src/tools/text/history.ts:112', 'Coalesced typing keeps the first keystroke’s caretAfter', '`coalesce()` merges consecutive insertions into one entry but copies `caretAfter` from the first. Redoing a typed word puts the caret after its first letter.', 'Take `caretAfter` from the last merged entry. A maintainer may prefer to store the selection on the editor transaction instead of patching each history path.'],
    ]);

  issue(104, 'Layers panel: drag-reorder drops the layer one row too low', {
    at: day(4, 9.5), labels: ['bug'], complexity: 'small', scope: ['src/ui/panels/layers/'], code: CODE.reorder, tests: 'src/ui/panels/layers — 31 passed',
    body: 'Drag a layer downward and release between two rows: it lands one row below the drop indicator. Dragging upward is fine.',
    plan: 'The drop index is computed before the dragged row is removed. Subtract one when the target is below the dragged row.',
    reads: ['src/ui/panels/layers/LayersPanel.tsx', 'src/ui/panels/layers/reorder.test.ts', 'src/ui/panels/layers/useLayerDrag.ts'],
  })
    .triage()
    .implement(12, 1.45)
    .validate()
    .review(6, 0.44, 'The index is right in both directions. One caller still compares against the unadjusted index.', [
      ['major', 'src/ui/panels/layers/useLayerDrag.ts:88', 'Dropping a row onto its own position records an empty undo step', '`dropIndex` now returns `dragged` for a drop just below the row, but `onDrop` decides whether anything moved from the raw index and still commits a history entry.', 'Return early in `onDrop` when the adjusted index equals `dragged`.'],
    ])
    .implement(7, 0.63)
    .validate()
    .review(5, 0.37, 'Downward drops land on the indicator and a drop in place is a no-op with no history entry.', [], {
      notes: ['onDrop compares the adjusted index now', 'New test: drag row 2 to just below itself, expect no history entry'],
    })
    .publish(109, ci('pending', ...CI))
    .ciPassed(10)
    .at(day(2, 11))
    .merged();

  issue(122, 'Shape tool: holding Shift should constrain rectangles to squares', {
    at: day(4, 10.4), labels: ['enhancement'], complexity: 'small', scope: ['src/tools/shape/'], code: CODE.square, tests: 'src/tools/shape — 22 passed',
    body: 'Every other design tool does this: hold Shift while dragging the rectangle tool to get a square. Should work in all four drag directions.',
    plan: 'In `dragRect`, when Shift is held use the longer side for both dimensions and keep the sign of the drag on each axis.',
    reads: ['src/tools/shape/tool.ts', 'src/tools/shape/ellipse.ts', 'src/tools/modifiers.ts'],
  })
    .triage()
    .implement(13, 1.52)
    .validate()
    .review(6, 0.47, 'Shift constrains correctly on its own. Combined with Alt (draw from centre) the result is still a rectangle.', [
      ['major', 'src/tools/shape/rect.ts:50', 'Shift+Alt is not constrained', 'The centre-origin branch below this block doubles the size around the origin from the pointer deltas it captured earlier, so the square constraint is lost when both modifiers are held.', 'Apply the constraint before the centre-origin branch reads width and height, and add a shift+alt test.'],
    ])
    .implement(6, 0.6)
    .validate()
    .review(5, 0.36, 'Shift now constrains in all four directions, with and without Alt. Tests cover each combination.', [], {
      notes: ['ellipse.ts shares dragRect, so Shift now gives circles as well — consistent with the issue', 'The constraint runs before the centre-origin branch'],
    })
    .publish(133, ci('pending', ...CI))
    .ciPassed(8);

  issue(134, 'CI: run export smoke tests on pull requests', {
    at: day(4, 11.6), labels: ['chore'], complexity: 'small', scope: ['src/export/'], code: CODE.smoke, tests: 'src/export/smoke.test.ts — 3 passed',
    body: 'Export regressions keep reaching main. Add a smoke test that exports the sample document in every format and run it on PRs touching `src/export/`.',
    plan: 'Add `src/export/smoke.test.ts` and a workflow that runs it for pull requests touching the exporters.',
    reads: ['src/export/index.ts', 'src/export/fixtures.ts', 'package.json'],
    notes: ['The smoke test is plain vitest and already runs with `pnpm test`', 'Running it on pull requests needs a workflow file under .github/workflows/', 'That path is outside the reserved scope and is a restricted path in the rules: adding it and leaving the decision to a human'],
  })
    .triage()
    .implement(15, 1.84, { stop: { reason: 'Change touches restricted path .github/workflows/export-smoke.yml — needs human review', commit: true } });

  issue(125, 'Rewrite plugin sandbox on top of ShadowRealm', {
    at: day(4, 12.8), labels: ['enhancement'], complexity: 'large', scope: ['src/plugins/'],
    body: 'The iframe sandbox costs ~40 ms per plugin call. ShadowRealm would let plugins run in-process with their own globals.',
    plan: 'Replace the iframe bridge with a ShadowRealm-backed evaluator behind the existing `Sandbox` interface.',
    reads: ['src/plugins/sandbox.ts', 'src/plugins/bridge.ts', 'src/plugins/api.ts', 'src/plugins/sandbox.test.ts'],
    notes: [
      '[Grep] "postMessage" in src/plugins/ — 14 matches',
      'bridge.ts serialises every call through postMessage; that is where the 40 ms goes',
      'ShadowRealm only passes primitives and callables across the boundary: the plugin API hands out objects',
      'Every API object would need a callable wrapper — that is most of src/plugins/api.ts',
      '[Write] src/plugins/realm.ts (+71 −0)',
      '[Edit] src/plugins/sandbox.ts (+12 −3)',
      '[Bash] $ pnpm vitest run src/plugins — 4 failed, 37 passed',
      'Failing: plugins that read `figcraft.selection` get a wrapper where they expect an array',
    ],
  })
    .triage('queued', 'Ready to start', 0.03)
    .implement(13, 0.94, { fail: ['cancelled', 'Cancelled by you'] })
    .to('cancelled', 'Cancelled by you', { actor: YOU });

  issue(136, 'Plugins: manifest loader rejects valid v2 manifests', {
    at: day(4, 13.6), labels: ['bug'], complexity: 'small', scope: ['src/plugins/'], code: CODE.manifest, tests: 'src/plugins — 43 passed',
    body: 'A plugin with `"manifestVersion": 2` fails to load with "unrecognized key". The v2 schema exists but the loader never picks it.',
    plan: 'Read `manifestVersion` first and parse with the matching schema; only v1 manifests go through `upgrade`.',
    reads: ['src/plugins/manifest-schema.ts', 'src/plugins/loader.ts', 'src/plugins/manifest.test.ts', 'src/plugins/upgrade.ts'],
    notes: [
      '[Grep] "ManifestV2" in src/ — 2 matches, neither in manifest.ts',
      'parseManifest always validates against the v1 schema, which is strict about unknown keys',
      'A v2 manifest has `manifestVersion` and `permissions.network`, both unknown to v1',
      'upgrade() already returns the v2 shape, so v2 input can skip it',
      '[Bash] $ pnpm vitest run src/plugins/manifest.test.ts — 11 passed',
      'Plan: branch on manifestVersion before parsing, add a v2 fixture to the tests',
      'Editing src/plugins/manifest.ts',
    ],
  })
    .triage()
    .implement(4, 0.31, { fail: ['provider_error', 'Claude returned HTTP 529 (overloaded)'] })
    .wait(1)
    .implement(30, 0.97, { fail: ['timeout', 'No answer within 30 minutes'] })
    .wait(2)
    .implement(5, 0.36, { fail: ['provider_error', 'Claude returned HTTP 500 (internal error)'] })
    .to('failed', 'Gave up after 3 attempts: Claude returned HTTP 500 (internal error)');

  pull(fig, 129, 'Fix zoom-to-fit padding on wide viewports', {
    at: day(4, 15), author: 'pixelwren', code: CODE.zoomFit, pr: { headRef: 'fix/zoom-fit-padding', fork: true },
    body: 'Zoom-to-fit subtracted `padding / viewport.width` from the zoom factor, so the margin grew with the window. On a 3440 px display the content floated in the middle. This applies the padding in screen pixels.',
    reads: ['src/canvas/viewport.test.ts', 'src/canvas/zoom.ts', 'src/ui/toolbar/ZoomMenu.tsx'],
  })
    .triage()
    .validate()
    .review(6, 0.58, 'Padding is applied in screen pixels on both axes, so the margin no longer depends on the viewport width. CI is green on this commit.', [
      ['nit', 'src/canvas/viewport.ts:86', '`padding * 2` is written twice', 'Purely cosmetic; the two expressions are easy to get out of sync later.', 'Hoist it into a local.'],
    ], { notes: ['clampZoom keeps the result inside the limits ZoomMenu offers', 'viewport.test.ts gains a 3440×1440 case that fails on main'] });

  pull(photo, 61, 'Curves: add per-channel histogram overlay', {
    at: day(4, 15.5), author: 'inkfinch', code: CODE.curves, pr: { headRef: 'feature/channel-histogram', fork: true },
    body: 'Adds R/G/B tabs to the Curves panel and tints the histogram to match the selected channel.',
    reads: ['src/adjust/curves/CurveEditor.tsx', 'src/adjust/curves/histogram.test.ts', 'src/theme/tokens.ts'],
  })
    .triage()
    .validate()
    .review(8, 0.74, 'The per-channel histogram itself is correct. Two things would regress the panel for everyone and need to change before merge; two are optional.', [
      ['blocking', 'src/adjust/curves/CurvesPanel.tsx:49', 'The histogram is recomputed on every render', 'The `useMemo` was removed, so `histogram()` walks every pixel on each render. The panel re-renders on every pointer move while a curve point is dragged: about 90 ms per frame on a 24-megapixel photo.', 'Keep the memo and add `channel` to its dependencies: `useMemo(() => histogram(pixels, channel), [pixels, channel])`.'],
      ['blocking', 'src/adjust/curves/CurvesPanel.tsx:53', 'Switching the channel does not switch the curve being edited', 'The tabs change the histogram, but `CurveEditor` still edits the composite curve. A user who selects Red sees the red histogram and unknowingly changes all three channels.', 'Pass `channel` to `CurveEditor` (it already accepts one) or make the tabs display-only and label them so.'],
      ['minor', 'src/adjust/curves/histogram.ts:10', 'No test for the new channel parameter', 'histogram.test.ts only exercises the default. A wrong `CHANNEL_OFFSET` entry would go unnoticed.', 'One case per channel on a 2×2 fixture is enough.'],
      ['nit', 'src/adjust/curves/CurvesPanel.tsx:54', 'Channel colours are hard-coded', '`CHANNEL_COLOR` uses hex literals; the rest of the panel reads from the theme, so these will not follow the dark theme.', 'Use the `channelRed/Green/Blue` tokens in src/theme/tokens.ts.'],
    ]);

  issue(139, 'Make exports faster', {
    at: day(4, 16.6), labels: ['enhancement'], author: 'mossfield', complexity: 'medium', scope: ['src/export/'],
    body: 'Exports feel slow on big files. Can we speed them up?',
    plan: 'Profile the exporters on a large document and address the dominant cost.',
    reads: ['src/export/index.ts', 'src/export/png/raster.ts', 'src/export/svg/serialize.ts', 'src/export/pdf/writer.ts'],
    notes: [
      '[Grep] "performance.now" in src/export/ — 0 matches: there is no timing to start from',
      '[Bash] $ pnpm vitest bench src/export — no benchmark files found',
      'PNG spends its time rasterising, SVG in string concatenation, PDF in font subsetting: three unrelated bottlenecks',
      'The issue names no format, no document and no target time',
      '[Read] src/export/fixtures.ts — the sample document exports in under 200 ms in every format',
      'Optimising one exporter at random could leave the reported case exactly as slow',
      'A fix for all three would touch most of src/export/ with no way to tell when it is done',
      'Stopping here rather than guessing: this needs an answer from the reporter',
      'Question for the reporter: which format, on which document, and how fast is fast enough?',
    ],
  })
    .triage()
    .implement(6, 0.47, { stop: { reason: 'Asked @mossfield on the issue — it does not say which export format is slow or how fast is fast enough', commit: false, asks: true } });

  issue(131, 'Zoom-to-fit leaves a margin on ultrawide canvases', {
    at: day(3, 11), labels: ['bug'], author: 'mossfield', complexity: 'small', scope: ['src/canvas/'],
    body: 'On an ultrawide monitor, zoom-to-fit leaves a big empty margin around the content.',
  })
    .triage(null)
    .to('superseded', 'Open pull request #129 "Fix zoom-to-fit padding on wide viewports" already covers this');

  /* ───── yesterday ───── */

  pull(photo, 52, 'Fix EXIF orientation on rotated JPEG import', {
    at: day(1, 14), author: 'lumen-otter', code: CODE.exif, pr: { headRef: 'fix/exif-orientation', fork: true },
    body: 'Portrait photos from phones import with the sensor dimensions, so the canvas is sideways-sized. Swaps width and height for the quarter-turn orientations.',
    reads: ['src/import/decode.ts', 'src/import/exif.test.ts', 'src/import/index.ts'],
  })
    .triage()
    .validate()
    .review(5, 0.52, 'Correct and minimal: orientations 5–8 are exactly the quarter-turn cases, and the decoder already rotates the pixels.', [], {
      notes: ['Orientations 1–4 are flips and half turns: the size is unchanged, as the patch assumes', 'decode.ts rotates the bitmap before this function runs, so only the reported size was wrong'],
    });

  pull(fig, 141, 'Add keyboard shortcut to toggle rulers', {
    at: day(1, 16), author: 'quietvector', code: CODE.rulerShortcut, pr: { headRef: 'feature/ruler-shortcut', fork: true },
    body: 'Shift+R shows and hides the rulers, like the grid shortcut next to it.',
    reads: ['src/shortcuts/registry.test.ts', 'src/settings/useSetting.ts', 'src/ui/rulers/RulerLayer.tsx'],
  })
    .triage()
    .validate()
    .review(6, 0.49, 'The shortcut is registered correctly, but the rulers do not react to it.', [
      ['blocking', 'src/ui/rulers/Rulers.tsx:16', 'Visibility is read from localStorage during render', 'The shortcut toggles `app.settings`, while the component reads `localStorage` directly and subscribes to nothing. Pressing Shift+R changes the setting and the rulers stay as they were until something else re-renders them.', 'Use the existing `useSetting(\'rulers\')` hook, which subscribes to the settings store.'],
      ['minor', 'src/shortcuts/registry.ts:59', 'No test for the new shortcut', 'Every other entry in the registry has a case in registry.test.ts.', 'The `press()` helper there makes this a three-line test.'],
    ])
    .at(ago(9))
    .pushed(CODE.rulerShortcutFixed);

  /* ───── today ───── */

  issue(143, 'Inspector: numeric fields should accept math expressions', {
    at: ago(70), labels: ['enhancement'], complexity: 'medium', scope: ['src/ui/panels/inspector/'], code: CODE.mathInput,
    body: 'Typing `120*2` or `50%` into width/height should evaluate, as in other design tools.',
    plan: 'Parse the field with a small arithmetic grammar (no eval); `%` is relative to the current value.',
  })
    .triage()
    .at(ago(55))
    .to('paused', 'Paused by you', { actor: YOU });

  issue(128, 'Rulers: tick labels overlap at zoom levels below 25%', {
    at: ago(58), labels: ['bug'], complexity: 'small', scope: ['src/ui/rulers/'], code: CODE.ticks, tests: 'src/ui/rulers — 14 passed',
    body: 'Zoom out past 25% and the ruler labels run into each other until they are unreadable.',
    plan: 'Derive the tick step from the zoom so labels stay at least 48 screen pixels apart, snapping to 1/2/5 × 10ⁿ.',
    reads: ['src/ui/rulers/RulerLayer.tsx', 'src/ui/rulers/ticks.test.ts', 'src/canvas/viewport.ts'],
  })
    .triage()
    .implement(13, 1.34)
    .validate()
    .review(6, 0.43, 'The step now follows the zoom and always lands on a 1/2/5 multiple. Labels stay apart from 2% to 6400% in the new table test.', [], {
      notes: ['At zoom 0.1 the raw gap is 480 document pixels, which rounds up to a 500 step', 'The `?? magnitude * 10` fallback is unreachable but harmless'],
    })
    .publish(137, [...ci('passed', CI[0], CI[2]), ...ci('pending', CI[1])]);

  issue(146, 'Toolbar: tooltips show wrong shortcut on Windows', {
    at: ago(52), labels: ['bug', 'priority: low'], complexity: 'small', scope: ['src/ui/toolbar/'], code: CODE.tooltip, author: 'mossfield',
    body: 'Tooltips say "⌘D" on Windows. They should read "Ctrl+D".',
    plan: 'Render the modifier per platform and join keys with "+" outside macOS.',
  })
    .triage()
    .explain(NO_SLOT);

  const svgClip = issue(145, TITLE.svgClip, {
    at: ago(47), labels: ['bug', 'priority: high'], complexity: 'medium', scope: ['src/export/svg/'], code: CODE.svgClip, tests: 'src/export/svg — 49 passed',
    body: 'A clipped group inside another group exports without its clip path: the SVG shows the full, unclipped artwork. Top-level clipped groups export correctly.',
    plan: 'Emit the `<clipPath>` definition and the `clip-path` attribute in `serializeGroup` itself, so it applies at any depth.',
    reads: ['src/export/svg/defs.ts', 'src/export/svg/index.ts', 'src/canvas/scene.ts', 'src/export/svg/attrs.ts'],
  })
    .triage()
    .implement(16, 1.71)
    .validate()
    .at(ago(6.5))
    .review(0, 0, '', [], {
      running: 'Read: src/export/svg/defs.ts',
      notes: [
        'serializeGroup now registers the clip path itself, at every depth',
        'defs.clipPath(id, path) is keyed by group id: two groups sharing one clip shape get two definitions — correct, if verbose',
        '[Grep] "clipPath(" in src/export/ — 3 call sites',
        'index.ts still registers clip paths for top-level groups before serializing: checking whether those are now emitted twice',
        'The new test expects exactly one <clipPath> for a nested group; there is no test for a clipped top-level group after this change',
        'Reading defs.ts to see whether a repeated id is deduplicated or written twice',
      ],
    });

  const snap = issue(142, TITLE.snap, {
    at: ago(33), labels: ['bug', 'priority: high'], complexity: 'medium', scope: ['src/canvas/'], code: CODE.snap, tests: 'src/canvas — 38 passed',
    body: 'Rotate a frame 90° and drag it with snapping on: it snaps to positions between grid lines. Unrotated frames snap correctly.',
    plan: 'Snap the rotated bounding box (what the user sees) rather than the unrotated origin, then translate the frame by the same delta.',
    reads: ['src/canvas/transform.ts', 'src/canvas/viewport.ts', 'src/canvas/frame.ts'],
    notes: [
      '[Grep] "snapToGrid" in src/ — 6 matches in 4 files',
      'snapToGrid rounds frame.position, which is the origin before rotation is applied',
      'For a 40×20 frame rotated 90° the visible corner is 10 px away from that origin on both axes',
      'transform.ts already exports rotatedBounds(bounds, degrees): reuse it instead of new trigonometry',
      '[Bash] $ pnpm vitest run src/canvas/snap.test.ts — 9 passed',
      'Plan: snap the rotated box, apply the same delta to position; rotation 0 keeps the old fast path',
      '[Edit] src/canvas/snap.ts (+5 −2)',
      'Adding a test with a frame rotated 90° before running the suite',
    ],
  })
    .triage()
    .explain(NO_SLOT)
    .at(ago(21))
    .implement(0, 0, { running: 'Edit: src/canvas/snap.test.ts (+6 −0)' });

  issue(138, 'Color picker: hex input rejects 3-digit shorthand', {
    at: ago(28), labels: ['bug'], complexity: 'small', scope: ['src/ui/panels/color/'], code: CODE.hex, tests: 'src/ui/panels/color — 19 passed',
    body: 'Typing `#abc` into the hex field does nothing. It should be read as `#aabbcc`.',
    plan: 'Accept three-digit hex in `parseHex` and expand each digit before converting.',
    reads: ['src/ui/panels/color/HexField.tsx', 'src/ui/panels/color/hex.test.ts', 'src/ui/panels/color/ColorPanel.tsx'],
  })
    .triage()
    .implement(10, 0.92)
    .validate()
    .review(6.4, 0.46, 'Parsing is correct, but the field parses on every keystroke, so accepting three digits changes what happens while a six-digit value is being typed.', [
      ['blocking', 'src/ui/panels/color/HexField.tsx:31', 'Typing a six-digit colour commits its first three digits', '`HexField` calls `parseHex` on every change and commits any valid result. With shorthand accepted, typing `#1a2b3c` now applies `#11aa22` after the third digit and pushes a history entry mid-typing.', 'Commit on blur or Enter only; keep the live swatch preview if wanted, without touching the document.'],
      ['minor', 'src/ui/panels/color/hex.ts:19', 'No test for the shorthand', 'hex.test.ts covers six-digit input only.', 'Add `#abc`, `ABC` and an invalid `#ab`.'],
    ]);

  issue(150, 'Plugins: upgrade manifest schema validator to zod 4', {
    at: ago(26), labels: ['chore'], complexity: 'medium', scope: ['src/plugins/', 'package.json', 'pnpm-lock.yaml'], code: CODE.zod,
    body: 'The plugin manifest schemas are the last zod 3 code in the repo. Upgrade and fix the renamed APIs.',
    plan: 'Bump zod, replace `.nonempty()` and `z.string().url()` with their v4 forms, run the plugin tests.',
  })
    .triage()
    .explain(NO_SLOT);

  issue(153, 'Export: add clip-path support to PDF export', {
    at: ago(24), labels: ['enhancement'], complexity: 'medium', scope: ['src/export/pdf/'], dependsOn: [svgClip.task.id], code: CODE.pdfClip,
    body: 'PDF export ignores clip paths entirely. Depends on #145: the PDF writer should reuse the clip handling introduced there.',
    plan: 'Write the clip path and a `W n` operator inside the group’s graphics state, mirroring the SVG exporter.',
  }).triage('waiting_dependency', `Waiting for #145 "${TITLE.svgClip}" to complete`);

  issue(147, 'Collab: reconnect loses pending operations after sleep', {
    at: ago(19), labels: ['bug', 'priority: high'], complexity: 'medium', scope: ['src/collab/'], code: CODE.reconnect,
    body: 'Close the laptop lid mid-edit, reopen: edits made in the last seconds before sleep are gone after the session reconnects.',
    plan: 'Rebase operations queued while offline on the server state fetched at reconnect, then send them.',
  })
    .triage()
    .at(ago(7))
    .implement(0.4, 0, { fail: ['rate_limit', 'Claude returned HTTP 429: retry after 600 seconds'] })
    .to('rate_limited', 'Claude asked us to slow down — retrying in ~3 min');

  issue(148, 'Smart guides don’t show when dragging multiple selections', {
    at: ago(17), labels: ['bug'], complexity: 'small', scope: ['src/canvas/'], code: CODE.guides,
    body: 'Alignment guides appear for one selected frame but never for a multi-selection.',
    plan: 'Compute guides from the union bounds of the selection and exclude the selected frames from the candidates.',
  })
    .triage()
    .wait(0.3)
    .to('waiting_scope_lock', `Waiting for #142 "${TITLE.snap}" to release src/canvas/`, { data: { blockedByTaskIds: [snap.task.id] } });

  issue(154, 'Crash when pasting an empty clipboard into a text frame', {
    at: ago(5), labels: ['bug', 'priority: urgent'], complexity: 'small', scope: ['src/tools/text/'], code: CODE.paste,
    body: 'Copy nothing (or an image), focus a text frame, press paste: "Cannot read properties of undefined (reading \'trimEnd\')" and the editor unmounts.',
    plan: 'Return early for an empty clipboard and insert the remaining lines instead of only the first.',
  })
    .triage()
    .explain(NO_SLOT);

  issue(155, 'Pressure sensitivity not applied to pencil strokes on pen tablets', {
    at: ago(1.5), labels: ['bug'], code: CODE.pencil, author: 'mossfield',
    body: 'Pencil strokes have a constant width with a pen tablet. `PointerEvent.pressure` is available but unused.',
  });

  issue(156, 'Should the plugin API move to a marketplace model?', {
    at: day(2, 9), labels: ['question'], author: 'mossfield',
    body: 'Other editors have a marketplace for plugins. Is that the direction here? Curious what people think before I write more plugins.',
  }).triage('set_aside', 'Triage: a discussion about direction, with no concrete change to make');

  issue(151, 'Find an icon by drawing it', {
    at: day(1, 15), labels: ['enhancement'], author: 'mossfield', complexity: 'medium', scope: ['src/panels/icons/'],
    body: 'I would like to sketch the icon I am looking for and get the closest ones back.',
  }).triage('blocked', `${NEEDS_APPROVAL}searching icons by drawing is a new feature outside the scope this repository's rules name`);

  /* ───── everything that is not one task's story ───── */

  const figOnly = { repoId: fig.id };
  event(day(13, 8), 'device.paired', 'Device "Studio desktop" paired as admin', { actor: YOU, data: { platform: 'windows', role: 'admin' } });
  event(day(13, 8.1), 'policy.updated', 'Rules saved (version 1): two agents at once, $25 daily budget, draft PRs only', { actor: YOU, data: { version: 1, repoId: null } });
  event(day(13, 8.2), 'repo.updated', `${repoSlugOf(fig)} enabled in draft PR mode`, { ...figOnly, actor: YOU, data: { enabled: true, mode: 'draft_pr' } });
  event(day(13, 8.3), 'repo.updated', `${repoSlugOf(photo)} enabled read-only`, { repoId: photo.id, actor: YOU, data: { enabled: true, mode: 'read_only' } });
  event(day(11, 19.4), 'device.paired', 'Device "Phone" paired as operator', { actor: YOU, data: { platform: 'ios', role: 'operator' } });
  event(day(9, 12), 'github.sync_failed', `Could not sync ${repoSlugOf(photo)}: GitHub returned 502 Bad Gateway. The next sync succeeded.`, { level: 'error', repoId: photo.id, actor: GITHUB });
  event(day(7, 3.2), 'github.webhook', 'Ignored a delivery with an invalid signature', { level: 'warn', actor: GITHUB, data: { reason: 'signature_mismatch' } });
  event(day(6, 17), 'server.paused', 'Automation paused: checking the rules before the weekend', { level: 'warn', actor: YOU, data: { reason: 'checking the rules before the weekend' } });
  event(day(5, 8.5), 'server.resumed', 'Automation resumed', { actor: YOU });
  event(day(5, 10), 'admission.skipped', 'Skipped issue #119 "Dark mode for the export dialog": Needs a trusted label (agent) applied by a maintainer', { ...figOnly, data: { number: 119, reason: 'missing_trusted_label' } });
  event(day(3, 9.8), 'notification.failed', 'Push notification to "Phone" was rejected: the device token expired', { level: 'error', data: { kind: 'prReady' } });
  event(ago(44), 'admission.skipped', 'Skipped issue #144 "Support .sketch import": Needs a trusted label (agent) applied by a maintainer', { ...figOnly, data: { number: 144, reason: 'missing_trusted_label' } });
  event(ago(38), 'github.webhook', `check_run.completed "${CI[0]}" on #137 in ${repoSlugOf(fig)}`, { ...figOnly, actor: GITHUB, data: { action: 'completed', number: 137 } });

  // the alert is derived from the runs, so the two cannot disagree
  const { dailyUsd, alertAtFraction } = DEFAULT_POLICY.budgets;
  const busyDay = iso(day(4, 0)).slice(0, 10);
  let spent = 0;
  const crossing = kit.seed.runs
    .filter((run) => run.endedAt?.startsWith(busyDay))
    .sort((a, b) => (a.endedAt! < b.endedAt! ? -1 : 1))
    .find((run) => (spent += run.usage.costUsd) >= dailyUsd * alertAtFraction);
  if (crossing) {
    event(Date.parse(crossing.endedAt!) + 1_000, 'budget.alert', `Today’s spend reached $${spent.toFixed(2)} of the $${dailyUsd.toFixed(2)} daily budget (${alertAtFraction * 100}%)`, { level: 'warn', data: { scope: 'daily', spentUsd: Number(spent.toFixed(2)), limitUsd: dailyUsd } });
  }

  /* ───── found in PhotoCraft, where the user picks the work: nothing has run for these ───── */

  kit.story(photo, 'issue', 66, 'Crop tool: keep the aspect ratio while Shift is held', {
    at: ago(22), author: 'lumen-otter', labels: ['agent', 'enhancement', 'priority: high'],
    body: 'Dragging a crop handle with Shift held should keep the ratio the crop had when the drag began.',
  });
  kit.story(photo, 'issue', 67, 'Histogram is empty for 16-bit TIFF files', {
    at: ago(15), author: 'halcyon-kit', labels: ['agent', 'bug'],
    body: 'The histogram panel stays blank for 16-bit TIFFs. 8-bit files are fine.',
  });
  pull(photo, 68, 'Batch export: remember the last output folder', {
    at: ago(6), author: 'nadir-loop', code: CODE.exportFolder, pr: { headRef: 'feature/remember-export-folder', fork: true },
    body: 'Stores the folder chosen in the batch export dialog and offers it again next time.',
  });

  /* ───── what happens on GitHub after the demo starts ───── */

  const fresh = (number: number, title: string, init: Omit<StoryInit, 'at' | 'author'> & { author?: string }) =>
    ({ kind: 'new_item', work: workItem(fig, number, title, { author: 'halcyon-kit', ...init, labels: init.pr ? [] : ['agent', ...(init.labels ?? [])] }, iso(now)) }) as const;
  const tickPr = fresh(162, 'Fix off-by-one in ruler tick spacing', {
    author: 'nadir-loop', code: CODE.tickSpacing, ci: ci('passed', CI[0], CI[1]), pr: { headRef: 'fix/ruler-last-tick', fork: true },
    body: 'The last tick of a ruler is missing whenever the visible range ends exactly on a step.',
  });
  kit.seed.incoming = [
    { afterSeconds: 20, note: 'Two unrelated issues arrive together: both agents can work in parallel', ...fresh(157, 'Eyedropper samples the wrong pixel on scaled canvases', { labels: ['bug'], code: CODE.eyedropper, body: 'With browser zoom at 125% the eyedropper picks the colour a few pixels up and left of the cursor.' }) },
    { afterSeconds: 22, note: 'The second of the pair touches different files', ...fresh(158, 'Shortcuts: Cmd+D should duplicate in place', { labels: ['enhancement'], code: CODE.duplicate, body: 'Cmd/Ctrl+D currently does nothing. It should duplicate the selection in place and select the copy.' }) },
    { afterSeconds: 60, note: 'Overlaps src/canvas/, which #142 holds: it waits for the scope', ...fresh(159, 'Snap-to-grid: add a toggle for snapping to the pixel grid', { labels: ['enhancement'], code: CODE.pixelSnap, body: 'Add a "snap to pixel grid" option next to the grid size, for icon work at high zoom. Lives in `src/canvas/snap.ts`.' }) },
    { afterSeconds: 90, note: 'First half of a dependency pair', ...fresh(160, 'Export: extract a shared path serializer', { labels: ['chore'], code: CODE.serializer, body: 'SVG and PDF each walk path commands in their own way. Extract one serializer into `src/export/shared/`.' }) },
    { afterSeconds: 95, note: 'Second half: it waits until #160 is done', ...fresh(161, 'Export: use the shared serializer in PDF export', { labels: ['chore'], code: CODE.pdfSerializer, body: 'Depends on #160. Replace the hand-written path loop in the PDF writer with the shared serializer.' }) },
    { afterSeconds: 150, note: 'A community pull request arrives and is reviewed read-only', ...tickPr },
    { afterSeconds: 210, note: 'The pending CI check on draft PR #137 turns green: #128 becomes ready for merge', kind: 'ci', repoId: fig.id, number: 137, ci: ci('passed', ...CI) },
    { afterSeconds: 270, note: 'Codex asks the service to slow down for 45 seconds: reviews wait, implementation continues', kind: 'rate_limit', provider: 'codex', forSeconds: 45 },
    { afterSeconds: 330, note: 'The contributor pushes a fix to #162: the stored review goes stale and it is reviewed again', kind: 'push', repoId: fig.id, number: 162, headSha: fakeSha(`${tickPr.work.item.pr!.headSha}:next`), ...CODE.tickSpacingTested },
    { afterSeconds: 390, note: 'A maintainer merges draft PR #133: #122 is completed', kind: 'merge', repoId: fig.id, number: 133 },
    { afterSeconds: 450, note: 'A maintainer closes #146 as a duplicate: its task is closed', kind: 'close', repoId: fig.id, number: 146 },
  ];

  return kit.finish();
}
