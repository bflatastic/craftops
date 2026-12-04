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
