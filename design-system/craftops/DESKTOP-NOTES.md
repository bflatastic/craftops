# Desktop notes

How the desktop app applied `MASTER.md`, and every UI UX Pro Max query that was run for it.
The curated direction at the top of `MASTER.md` wins over generated skill advice; rejections are listed with the reason.

Queries were run with `python .claude/skills/ui-ux-pro-max/scripts/search.py "<query>" --domain ux` unless a domain or stack is given.

## Checkpoint 1 — before building

| Query | Applied | Rejected |
|---|---|---|
| `command palette keyboard navigation sidebar desktop` | Full keyboard path for every action, skip link, one shortcut table drives both the handler and the `?` sheet | A map-navigation result (not relevant) |
| `data table bulk actions row selection` | Checkbox column, action bar for the selection, brief success confirmation | — |
| `loading empty error states feedback` | Skeleton rows with `aria-busy`; one-line empty states with a single next action; errors with Retry | Illustrated empty states (curated direction: no decoration) |

## Checkpoint 2 — per screen

| Screen | Query | Applied | Rejected |
|---|---|---|---|
| Overview | `dashboard overview information hierarchy` | Icon + text for every status, sequential headings, attention before queue | KPI card grid (anti-pattern: card grids for lists) |
| Tasks board | `kanban board drag keyboard alternative` | Columns are keyboard lists; state changes go through menus and buttons | Drag and drop: states are decided by the server, a drag would be a fake control |
| Task detail | `master detail side panel` | No results; 420px pane, full width under 1280px, own route | — |
| Pairing / setup | `onboarding setup wizard steps skip` | Skip and Back always available; the last step is an explicit choice | Progress-bar wizard chrome |
| Pull Requests | `table tabs filter empty state` | An empty state per segment | Card layout per pull request |
| Agents | `live status monitoring running jobs elapsed time` | Elapsed time and heartbeat age per run, text plus icon | Pulsing "live" animation |
| Activity | (no relevant match) | Own design: newest first, explicit "Load older" paging | Smooth auto-scroll |
| Usage | `--domain chart` `bar chart trend over time accessible` | SVG bars with a "Show as table" fallback, peak value stated in text | Line chart, zoom, hardcoded hex series colors |
| Rules / Settings | `settings form validation inline error save`, `destructive action confirmation sign out revoke` | Inline field errors, Save disabled until something changed, confirmation for revoke / sign out / re-pair | — |

## Checkpoint 3 — after P0, against the `MASTER.md` anti-patterns

Query: `toast error feedback inline confirmation`.

| Anti-pattern | Result |
|---|---|
| Card grids for lists | None. Lists are divided rows or virtualized tables; the board is the only card surface |
| Gradient or glow accents | None |
| Color-only status | `StatusBadge` always renders icon + label (tested for every state) |
| Modal chains | One confirmation at a time; cancel, revoke, enable repository, restore policy |
| Toast-only errors | Every action error is inline at the control; the toast is additional. Failed bulk results stay docked until dismissed |
| Placeholder-as-label | Fields have visible labels; search inputs carry an `aria-label` |
| Disabled controls with no explanation | `disabledReason` gives a tooltip and screen-reader text; the blocked "Start automation" step also prints the reason |
| Spinners that block content | Skeletons on first load only; refreshes keep the last good data |
| Icon buttons with no accessible name | `IconButton` requires `label` |
| Hover-only actions | Row actions are also in the context menu (aimed at the keyboard cursor row when opened from the keyboard), the detail pane and the palette |
| Fake / optimistic success | Pause, switches and selects show the server-confirmed value; tested for pause |
| Hardcoded hex values | None in `src` (grep) |

Applied from the query: success may be a toast, an error may not be only a toast.

## Checkpoint 4 — accessibility and responsive audit

Queries: `focus visible keyboard focus not obscured`, `disabled button explanation tooltip`, `text scaling zoom reflow`, `live region status announcement screen reader`, `--stack react` `list virtualization memo rerender`.

- Applied: visible 2px focus ring everywhere, `scrollPaddingStart` so the sticky table header never covers the focused row, `aria-disabled` with a reason instead of removing controls from the tab order, one polite live region per surface (no per-row live regions), `memo` on row components only.
- Sizes are px tokens, so browser zoom scales them; truncated text carries a `title`.
- Rejected: pre-disabling submit buttons on forms, except for an empty required input.
- Looked at in a browser at 1024×640 and 1600×900, light and dark, and at 640×400 (about 160% zoom of the minimum window): nothing overlaps or becomes unreachable. Below the supported minimum the Tasks filter bar wraps to four rows.

## Checkpoint 5 — final regression (found while looking at rendered screens)

Query: `layout shift content jumping bulk action bar`.

| Found | Fix |
|---|---|
| The bulk bar appeared above the list and moved the rows under the pointer, so the next checkbox click hit the wrong row | Docked below the list |
| Icon-only buttons rendered their icon 8px wide (padding class conflict) | `px-0!` in `IconButton` |
| A disabled primary button brightened on hover | Disabled opacity is `!important` |
| Visually hidden absolute nodes grew the document; focusing one scrolled the whole setup screen out of place | `#root` is a clipping containing block; `Page` is positioned |
| Six tabs did not fit the 420px detail pane | Tab counts are plain numbers, tighter gap |
| Tables at 1024px: truncated status, link and name columns (Pull Requests, Usage, Overview) | Column widths rebalanced |
| Timeline showed raw state ids | Uses the status labels |
| "Failed to fetch" shown to the user | "The server cannot be reached" |

## Deliberate deviations from skill output

- The generated palette, fonts and "API Developer Portal" pattern in the lower half of `MASTER.md` are not used; colors and type come only from `@craftops/design-tokens`.
- "Always use 150–300ms transitions": motion is limited to 100ms color and position changes plus the `--co-motion-fast` open/close of floating layers, and is removed under `prefers-reduced-motion`.
- Mobile breakpoints (375px, 768px) do not apply to a desktop window with a 1024×640 minimum.

## Fix pass — QA-CHECKLIST.md desktop findings

Checked against the real demo server (`http://127.0.0.1:7420`) in the browser at 1280×800 and 1024×640, light and dark. "Live" = seen there; "test" = covered by a unit test; "static" = code only.

| Finding | Result |
|---|---|
| MAJ-1 | Fixed. `Checkbox` passes `tabIndex` only when given. Live: toolbar and header checkboxes are tab stops, row checkboxes are not |
| MAJ-2 | Fixed. `TabPanel` has the inset focus ring. Live |
| MAJ-3 | Fixed. A failed pause or resume is a danger strip under the top bar until the next attempt. Test; the demo server never refused, so not seen live |
| MAJ-4 | Fixed as decided: "Needs your attention" = `ATTENTION_STATES` everywhere it is named; Tasks badge = attention group, labelled from the tokens ("4 blocked or failed"); Pull Requests badge = ready for merge review. Live: badge 4 = Queue row 4, badge 14 = Ready tab 14, "View all 18" = 18 rows in Tasks |
| MAJ-5 | Fixed. Blocked and failed first, then merge-ready; 8 rows; "View all N" opens Tasks with the `needs-you` status filter. Live: Queue and Spend end at y=476 and y=678 of 800 |
| MAJ-6 | Fixed as decided: Done hidden behind "Show done (N)"; default sort is state group, then priority, then age (`sort=state`). Explicit choices still persist and deep-link. Live, test |
| MAJ-7 | Fixed. No Status column in the one-state segments, icon button "Open on GitHub (to merge)". Live: title column 429px at 1280 |
| MAJ-8 | Fixed. The DOM order is the reading order in both layouts (`useMediaQuery`); two columns start at 1200px instead of 1360px. Live |
| MIN-1 | Fixed. Spend stays in the top bar. Live at 1024 |
| MIN-2 | Fixed. Opens on "Ready for merge" when it has rows. Live |
| MIN-3 | Fixed. Kind, Priority and "Has blocker" collapse into "Filters" when the list is narrow. Live: one row at 1280, two rows beside the detail pane and at 1024 (was four). Not rechecked at 640×400 |
| MIN-4 | Fixed. Missing `title`s added; the cursor row's full text is pinned under the list while it has keyboard focus (Tasks, board, Pull Requests, Activity); causes and messages on Overview wrap |
| MIN-5 | Fixed. The sheet focuses its title. Live: one Esc closes it |
| MIN-6 | Fixed. A new screen sets `document.title` and focuses `#main`; list → detail keeps focus. Live |
| MIN-7 | Fixed. `pending` stores the asked direction. Live: Pausing… → Resume → Resuming… → Pause |
| MIN-8 | Fixed, with one exception: board columns are `listbox`/`option`, empty columns are 144px, the cause has two lines. The state label stays on the card: a column holds several states, and the icon alone would be status by icon only |
| MIN-9 | Fixed. From the keyboard the menu opens on the cursor row and the ring stays (`RowContextMenu`, shared by Tasks, Pull Requests, Activity); a disabled item's reason is printed in the menu. Live with a synthetic pointerless `contextmenu` event; a real Shift+F10 could not be sent by the tooling |
| MIN-10 | Fixed. In-row buttons are not tab stops; the row menu has the same actions. Live for Pull Requests and Activity |
| MIN-11 | Fixed. Search fields have an accessible name and an icon or visible label; placeholders use `muted` |
| MIN-12 | Fixed. Rank numbers and zero counts use `muted` |
| MIN-13 | Fixed for text inputs, checkboxes and switches (`faint` boundary, 3:1). Select triggers are filled buttons and were left |
| MIN-14 | Fixed. Selection cell is 24px wide and the wrapper fills it. Live |
| MIN-15 | Fixed. Rail badges keep 11px text on the icon corner. Live |
| MIN-16 | Fixed. The log is a `list`; one polite region says "N new log lines" at most every 10s |
| MIN-17 | Fixed. One `eventMessage` helper for Overview and Activity; the timeline maps only `task.transition`. Live, test |
| MIN-18 | Fixed. Activity and Agents rebalanced; Tasks swaps title/cause weight on a wide list. Not viewed at 1600px in this pass |
| MIN-19 | Not fixed. `zoomHotkeysEnabled` lives in `src-tauri/tauri.conf.json`, outside this area |
| MIN-20 | Five of six fixed: running run and repo name lookups are shared per snapshot, `useTask` reads an index, logs keep a running width and no row objects, Rules serializes on demand. Not done: caching policy for the detail pane. `server.policyVersion` tracks only the global policy, so a cache could show a stale revision limit after a repository override changes |
| POL-1 | Fixed. State label in the hint, open tasks first, toast "#145 paused". Live |
| POL-2 | Fixed. A link that cannot be opened is a toast that stays until dismissed; other error toasts last 10s because the error is also inline |
| POL-3 | Fixed. "Revoke <device name>" |
| POL-4 | Fixed. `role="status"`, state first in the tooltip |
| POL-5 | Fixed. "approximately" for `~`; static strips are not live regions |
| POL-6 | Fixed. `aria-sort` and an arrow on the sorted column. Live |
| POL-7 | Fixed. In-table selects are 24px inside 32px rows |
| POL-8 | Fixed. Pairing validates the code on submit; a changed file with no hunk says "not in the patch" |
| POL-9 | Fixed. No "Paused" badge in the top bar. Live |
| POL-10 | Fixed. Danger menu items highlight on the danger tint |
| POL-11 | Fixed. Agents shows the limits with a link to Rules, Usage names its highest day, Rules has section navigation |

Integration: a 422 from `PUT /policy` shows its issues by path under the fields and at the top (live: `concurrency.global: Must be at least 1.`, nothing saved). Activity says "Filtering N loaded events, M match — load older to search further" (live).

Bundle: the initial chunk went from 793.60 kB to 540.71 kB (gzip 172.38 kB). Screens, pairing and setup are lazy; menus, selects, tabs, forms and the virtual list load with the first screen that uses them (`ui/feedback.tsx` holds what the shell needs; `sideEffects` in `package.json` lets the `ui` barrel be split). What is left is React DOM, zod (the client validates every realtime message) and the Base UI core.

Behaviour changes to know: Rules marks a policy as changed when a value is edited, even if it is typed back to the original; "Discard" clears it.
