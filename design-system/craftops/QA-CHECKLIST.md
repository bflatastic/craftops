# CraftOps design QA checklist and findings

Independent UI / accessibility review. The reviewer did not build the app and changed no source.

| | |
|---|---|
| Date | 2026-12-05 |
| Standard | `MASTER.md` "Curated direction (authoritative)" and its anti-pattern list; WCAG 2.2 AA; builder claims in `DESKTOP-NOTES.md` and `MOBILE-NOTES.md`; `packages/design-tokens/src/index.ts` |
| Desktop: exercised live | Web UI at `http://localhost:1420` against the demo server (`127.0.0.1:7420`), paired as admin through "Try the demo". 1280×800 dark (all ten routes, table and board view, accessibility tree, keyboard), 1280×800 light (Overview, contrast audit on all routes), 1024×640 light (Overview, Tasks, Tasks + detail pane), 1920×1080 dark (Overview, Tasks), 640×400 dark (Tasks, Overview; equals 200% zoom of 1280×800) |
| Keyboard, live | Tab order, `j`, `x`, Enter, Esc, `?`, Ctrl+K plus typing, `g p`, arrow keys in tabs, Tab cycling inside a confirmation dialog |
| Actions, live | One global Pause, then Resume (automation left running). No task action was sent |
| Desktop: static only | Offline and unauthorized states, viewer role, every error path, the Setup screen (live mode only), the Tauri shell, reduced-motion behavior, all task actions other than global pause |
| Mobile | Static only (`apps/mobile/src`, every screen, component and `lib/selectors.ts`, `lib/actions.ts`, `lib/perform.ts`). Not run on a device or simulator |
| Not read | `design-system/craftops/pages/*.md` beyond a grep of `overview.md` and `task-board.md` (generated generic advice, nothing that overrides a finding); desktop `lib/fuzzy.ts`, `lib/diff.ts`, `lib/yaml.ts`, `platform.ts`; tests |
| Contrast numbers | Text contrast under 4.5:1 was searched by a script in the page (composited backgrounds, both themes, all routes). Ratios marked "hand-computed" were calculated from token values, not measured |

**UI UX Pro Max queries run** (`python .claude/skills/ui-ux-pro-max/scripts/search.py "<query>" ...`)

| Scope | Query |
|---|---|
| `--domain ux` | `accessibility focus keyboard screen reader aria` |
| `--domain ux` | `data table sorting truncation row density` |
| `--domain ux` | `target size touch pointer spacing` |
| `--domain ux` | `contrast color only status` |
| `--domain ux` | `empty loading error state feedback` |
| `--domain ux` | `disabled state explanation` |
| `--stack react` | `grid roving tabindex aria-activedescendant` (no results) |
| `--stack react` | `list virtualization memo rerender` |
| `--stack react-native` | `accessibility label role hint` |
| `--stack react-native` | `safe area keyboard avoiding` |
| `--stack react-native` | `dynamic type font scaling numberOfLines` (results off topic) |

Applied from the results: 24 CSS px minimum target on web, 44pt on iOS; truncated text needs a way to be read in full; submit buttons are not disabled in advance; color is never the only signal.

## Summary

| Severity | Count |
|---|---|
| Blocker | 0 |
| Major | 8 |
| Minor | 26 (20 desktop, 6 mobile) |
| Polish | 14 (11 desktop, 3 mobile) |
| Unverified suspicions (not counted) | 4 |

## Reusable design QA checklist

Run this list before each release. Status is from this review.

| # | Check | Status | Evidence |
|---|---|---|---|
| 1 | No hardcoded hex or rgb values in app source | Pass | grep of `apps/desktop/src` and `apps/mobile/src`; the two splash literals in `apps/mobile/app.config.ts:6-7` are documented |
| 2 | No card grids for lists, no gradients, no glow | Pass | All ten desktop routes viewed. The board is the only card surface |
| 3 | Status is icon plus label, never color alone | Pass | Lists, badges and the board on desktop; `StatusBadge` and `MarkRow` on mobile. Palette task results show an icon only (POL-1) |
| 4 | Demo mode is visible on every screen | Pass | Strip on all ten routes; mobile strip is weaker (POL-12) |
| 5 | Every count with the same name shows the same number | Fail | MAJ-4 |
| 6 | The first screen shows the most urgent work first | Fail | MAJ-5, MAJ-6 |
| 7 | An action shows pending, then the server value; no optimistic success | Pass | Global pause and resume watched live. Label flicker: MIN-7. Repositories: U-1 |
| 8 | Every action error is visible at the control, not only in a toast | Fail | MAJ-3, POL-2 |
| 9 | Every disabled control states its reason | Fail | Buttons with `disabledReason` pass; MIN-9 (menu items), POL-8 |
| 10 | No placeholder used as the only label | Fail | MIN-11 |
| 11 | Every interactive control is reachable with Tab or a documented key | Fail | MAJ-1 |
| 12 | Every focusable element shows a visible focus indicator | Fail | MAJ-2. Buttons, links, rows, menus, dialogs pass (2px ring) |
| 13 | Focus and reading order match the visual order | Fail | MAJ-8 |
| 14 | Dialogs trap focus, default to the safe choice, restore focus on close | Pass | Cancel-task confirmation and command palette, tested with the pane visible |
| 15 | One Esc closes one layer | Fail | MIN-5 |
| 16 | Route changes move focus and update the window title | Fail | MIN-6 |
| 17 | Text contrast is at least 4.5:1 in both themes | Fail | Script found nothing under 4.5:1 except `text-faint` (MIN-12) and placeholders (MIN-11) |
| 18 | Control boundaries and state indicators reach 3:1 | Fail | MIN-13 |
| 19 | Pointer targets are at least 24×24 CSS px or have that spacing | Fail | MIN-14. Buttons are 28px and pass |
| 20 | Text can be enlarged to 200% without loss | Fail | Layout holds at 640×400 except MIN-3; no zoom path in the shell (MIN-19) |
| 21 | Truncated text can be read in full without a pointer | Fail | MIN-4 |
| 22 | Tables and lists use correct roles; the keyboard cursor is exposed | Pass | Tasks grid: `grid`, `row`, `gridcell`, `columnheader`, `aria-rowcount`, `aria-selected`, `aria-activedescendant`. Board and log: MIN-8, MIN-16 |
| 23 | No horizontal page scroll at the minimum window (1024×640) | Pass | Overview, Tasks, Tasks + detail |
| 24 | Key information stays visible at the minimum window | Fail | MIN-1 |
| 25 | Columns give width to the content that needs it | Fail | MAJ-7, MIN-18 |
| 26 | Long lists are virtualized | Pass | Tasks, Activity, Agents runs, Pull Requests, logs. The Overview attention list is not (MAJ-5) |
| 27 | Motion is removed under `prefers-reduced-motion` | Not verified | Rules exist at `apps/desktop/src/styles.css:104-113`; not emulated |
| 28 | Offline and unauthorized states say what is stale and disable actions with a reason | Not verified | Read in source (`useGate`, mobile `controlBlock`); not triggered |
| 29 | Viewer role sees read-only controls with a reason | Not verified | Read in source only |
| 30 | Mobile: every touch target is at least 44pt | Fail | Rows, buttons, inputs, chips pass (`apps/mobile/src/components/ui.tsx:236-247`); MIN-21 |
| 31 | Mobile: text scales with Dynamic Type, no fixed heights around text | Pass (static) | `T` leaves font scaling on; rows wrap; icons scale to 1.5× (`components/Icon.tsx:49-55`) |
| 32 | Mobile: destructive actions ask for confirmation | Pass (static) | Cancel task, pause of a running task, global pause, sign out (`lib/perform.ts:43-48`, `app/(tabs)/(overview)/index.tsx:235`, `app/(tabs)/settings/index.tsx:49`) |
| 33 | Mobile: state changes and errors are announced on both platforms | Fail (static) | MIN-22 |
| 34 | Mobile: pinned bars respect safe areas and the tab bar | Not verified | U-3 |
| 35 | Mobile: no desktop-dense pattern on the phone | Pass (static) | Lists are wrapping rows, detail is one scrolling screen, diff is left to desktop. Exceptions: POL-14 |

## Findings

Each finding: screen, problem, rule, location, fix. "Live" means seen in the running app; "Static" means read in source only.

### Blocker

None found.

### Major

**MAJ-1. Tasks: two checkboxes cannot be reached with the keyboard.** Live.
- Problem: "Has blocker" and "Select all visible tasks" render `<span role="checkbox">` with no `tabindex`. Tab goes from the Priority select straight to Sort. `Switch`, which passes no `tabIndex` prop, gets `tabindex="0"`.
- Rule: WCAG 2.1.1 Keyboard; anti-pattern "hover-only actions with no keyboard path".
- Where: cause `apps/desktop/src/ui/forms.tsx:99` (`tabIndex={tabIndex}` passes an explicit `undefined`, which removes the Base UI default). Used at `apps/desktop/src/screens/Tasks.tsx:40` and `:167`.
- Fix: pass the prop only when it is defined: `{...(tabIndex !== undefined && { tabIndex })}`. Row checkboxes that pass `-1` keep working.

**MAJ-2. Task detail and every tabbed view: the tab panel takes focus with no visible indicator.** Live.
- Problem: Tab from the tab list lands on `div[role=tabpanel][tabindex=0]`; computed outline is `none`. Focus disappears for one Tab press.
- Rule: WCAG 2.4.7 Focus Visible.
- Where: `apps/desktop/src/ui/overlays.tsx:271` (`outline-none`).
- Fix: replace `outline-none` with the existing `focus-inset` utility (`apps/desktop/src/styles.css:117-121`).

**MAJ-3. Top bar: a failed Pause or Resume is shown to sighted users only as an 8 second toast.** Static, not triggered.
- Problem: the inline error is rendered with `className="sr-only"`. The only visible trace is `toast.error`, which times out.
- Rule: anti-pattern "toast-only errors". Contradicts `DESKTOP-NOTES.md` checkpoint 3 ("Every action error is inline at the control").
- Where: `apps/desktop/src/app/Shell.tsx:133`; toast at `apps/desktop/src/app/pause.ts:33`; timeout `apps/desktop/src/ui/overlays.tsx:284`.
- Fix: remove `sr-only` and show the error next to the button (or as a danger strip under the top bar) until the next attempt. The mobile pause bar already does this (`apps/mobile/src/app/(tabs)/(overview)/index.tsx:248-251`).

**MAJ-4. "Needs attention" shows two different numbers (desktop and mobile).** Live on desktop, static on mobile.
- Problem: sidebar Tasks badge 4 and Overview Queue row "Needs attention" 4, while the Overview section "Needs your attention" showed 20 on the same data. One definition is blocked + failed; the other adds `ready_for_merge`.
- Rule: truthful state; count consistency.
- Where: blocked + failed at `apps/desktop/src/app/Shell.tsx:65-66` and `apps/desktop/src/screens/Overview.tsx:171-177` (group counts). `ATTENTION_STATES` (`packages/contracts/src/task.ts:36`) at `apps/desktop/src/screens/Overview.tsx:136` and the tray count `apps/desktop/src/app/Shell.tsx:241`. Mobile: tab badge `apps/mobile/src/app/(tabs)/_layout.tsx:23` and "Needs you" `apps/mobile/src/app/(tabs)/(overview)/index.tsx:130` use `ATTENTION_STATES` (`apps/mobile/src/lib/selectors.ts:24-29`); the Queue row "Needs attention" at `(overview)/index.tsx:158-168` uses the group (`selectors.ts:33-41`).
- Fix: keep one meaning per name. Split the Overview section into "Blocked or failed" (count equals the sidebar badge and the Queue row) and "Ready for your merge review" (count equals the Pull Requests badge). Do the same on mobile, or rename the mobile section and badge to "Waiting on you" and show both sub-counts.

**MAJ-5. Overview: the attention list has no cap and buries blocked and failed tasks.** Live.
- Problem: 16 of 20 rows were "Ready for merge review"; the first Blocked row was row 14. At 1280×800 Queue starts at y=1011 and Spend at y=1265. At 1024×640 the first screen holds only merge-ready rows. Upcoming is capped at 8 and Recent at 10; this list is not capped and not virtualized.
- Rule: principle "attention before queue"; information hierarchy.
- Where: `apps/desktop/src/screens/Overview.tsx:136-144` (sort is priority, then update time). Mobile uses the same order with a cap of 20: `apps/mobile/src/lib/selectors.ts:25-28`, `apps/mobile/src/app/(tabs)/(overview)/index.tsx:20,138`.
- Fix: order blocked and failed first, then merge-ready. Cap merge-ready at about 5 rows with an "All N in Pull Requests" link.

**MAJ-6. Tasks: the default view mixes finished work with active work (desktop and mobile).** Live on desktop, static on mobile.
- Problem: at `#/tasks` row 2 was Completed; Closed, Cancelled and Superseded rows sat between Blocked and Ready rows. The default is all states sorted by priority only.
- Rule: information design; the default sort must answer "what needs work".
- Where: `apps/desktop/src/lib/tasks.ts:22` (`status: ''`, `sort: 'priority'`) and `:85-89`. Mobile: `apps/mobile/src/lib/selectors.ts:50-59` with the default group `all` at `apps/mobile/src/app/(tabs)/tasks/index.tsx:22`.
- Fix: sort by state group first (order of `STATE_GROUPS`), then priority; or hide the `done` group by default with a visible "Show done" control.

**MAJ-7. Pull Requests at the default 1280×800 window: the title is cut to about ten characters.** Live.
- Problem: on the "Ready for merge" tab titles read "#141 Add keyb…". Status (identical on every row, 176px), Review (all "Approved") and a 192px "Open on GitHub to merge" link repeat on each row. Repository, Author, Head and Updated are hidden below 1440px or 1700px.
- Rule: information design; density must serve the content.
- Where: `apps/desktop/src/screens/PullRequests.tsx:99` (status width), `:103` (title `min-w-48 flex-[4]`), `:114-118`, `:133-135`.
- Fix: drop the Status column inside a single-state segment; make the link an icon button with the label "Open on GitHub to merge"; give the freed width to the title.

**MAJ-8. Overview below 1360px: reading and focus order differ from the visual order.** Live at 1280.
- Problem: DOM order is Status, Attention, Upcoming, Recent, Agents, Queue, Spend. Visual order is Status, Agents, Attention, Queue, Spend, Upcoming, Recent. Tab jumps up and down the page.
- Rule: WCAG 1.3.2 Meaningful Sequence, 2.4.3 Focus Order.
- Where: `apps/desktop/src/screens/Overview.tsx:315-326` (`contents` wrappers plus `order-*` on the sections).
- Fix: render the sections in the single-column visual order and place them in two columns at 1360px and above with `grid-template-areas` (or explicit `col-start` / `row-start`).

### Minor

**MIN-1. Spend is not visible at the 1024×640 minimum window.** Live. The top-bar spend link is hidden at 1100px and below (`apps/desktop/src/app/Shell.tsx:169`) and the Overview Spend section sits at y=1201. Fix: keep a short form in the top bar ("$12 / $40") instead of hiding it.

**MIN-2. Pull Requests opens on the first non-empty segment, not the one the sidebar badge counts.** Live. It opened on "Changes requested" (1 row) while "Ready for merge" had 16 and the badge showed 16. `apps/desktop/src/screens/PullRequests.tsx:160`. Fix: default to `ready` when it has rows.

**MIN-3. Tasks toolbar wraps to four rows at the default window when the detail pane is open.** Live. The list is about 636px wide at 1280×800 with the pane open; at 200% zoom the toolbar takes 144px of a 400px viewport and 4.5 rows remain. `DESKTOP-NOTES.md` checkpoint 4 says this happens only below the supported minimum. `apps/desktop/src/screens/Tasks.tsx:159-192`. Fix: collapse Kind, Priority and "Has blocker" into one "Filters" menu when the list is narrower than about 900px.

**MIN-4. Truncated text often cannot be read from the keyboard.** Live. The Tasks title cell has no `title` at all and was 248px wide at 1280 (`apps/desktop/src/screens/Tasks.tsx:66-72`). Other cells rely on `title` only, which the keyboard cannot open: `Tasks.tsx:82`, `apps/desktop/src/screens/Overview.tsx:68,127,239,290`, `apps/desktop/src/screens/Activity.tsx:101`, `apps/desktop/src/screens/Agents.tsx:44,97`. Device expiry is truncated with no `title` (`apps/desktop/src/screens/Settings.tsx:99`). WCAG 1.4.4 in spirit; skill rule "truncation needs an expand path". Fix: show the full text of the cursor row in the detail pane header or a one-line footer under the list; add the missing `title` attributes.

**MIN-5. The shortcuts sheet needs two Esc presses.** Live, reproduced three times with the pane visible. Initial focus lands on the Close icon button, its tooltip opens and takes the first Esc. `apps/desktop/src/app/Shell.tsx:271`, tooltip from `apps/desktop/src/ui/base.tsx:149`. Fix: set the dialog `initialFocus` to the popup (or the heading) so no tooltip opens on entry.

**MIN-6. Route changes drop focus to `<body>` and announce nothing.** Live after `g p`. `document.title` stays "CraftOps" on every route (`apps/desktop/index.html:6`). WCAG 2.4.2 Page Titled, 2.4.3. `apps/desktop/src/app/Shell.tsx:300` (path is known here), `:361` (`main` already has `tabIndex={-1}`). Fix: on path change, focus `#main` and set `document.title` to "<Screen> · CraftOps".

**MIN-7. The Pause button shows the opposite verb for one frame.** Live: "Pausing…" then "Paused | Resuming…" then "Paused | Resume" (and the reverse on resume). The pending label reads `pause.paused`, which flips before `pending` clears. `apps/desktop/src/app/Shell.tsx:148`, `apps/desktop/src/app/pause.ts:19-20`. Fix: store the intended direction when the click happens and build the pending label from it.

**MIN-8. Board view: wrong list semantics and wasted width.** Live. Each column is an interactive `role="list"` with `aria-activedescendant`, which that role does not support; cards are `div onClick` (`apps/desktop/src/ui/Virtual.tsx:8,133-143`, `apps/desktop/src/screens/Tasks.tsx:200`). The cause line starts with a state label the column already states and is cut at about 20 characters (`Tasks.tsx:206-209`). Empty columns each take 288px: content was 1820px in a 1056px scroller (`Tasks.tsx:219-227`). Fix: use `role="listbox"` with `option` rows for board columns; drop the repeated state label on the card; collapse empty columns to a narrow header.

**MIN-9. Row context menu opened from the keyboard is detached from its row.** Partly verified: a synthetic `contextmenu` event on the grid was used because the tooling could not send Shift+F10. The menu targets the cursor row but opens at the event position (250px from the row) and the cursor ring disappears, so only the "Open #120" item names the target. `apps/desktop/src/screens/Tasks.tsx:308-315`, `apps/desktop/src/ui/overlays.tsx:60-71`. Disabled items in that menu give no reason (`apps/desktop/src/screens/taskActions.tsx:123-124`), which is the anti-pattern "disabled controls with no explanation". Fix: anchor the menu to the cursor row when the event has no pointer position; keep the cursor ring while the menu is open; add the gate reason as the item hint.

**MIN-10. Grids have one tab stop per row instead of one for the grid.** Live: 22 links in Agents "Recent runs", 25 buttons in Activity, one link per row in Pull Requests. `apps/desktop/src/screens/Agents.tsx:17-21,87`, `apps/desktop/src/screens/Activity.tsx:114,127`, `apps/desktop/src/screens/PullRequests.tsx:135`. Fix: give in-row links and buttons `tabIndex={-1}` and reach them through the row (Enter, or the context menu), as the Tasks grid does.

**MIN-11. Search fields use the placeholder as the only visible label, at low contrast.** Live. Placeholder contrast is about 3.5:1 dark and 3.3:1 light (hand-computed). `apps/desktop/src/ui/forms.tsx:8,53`; `apps/desktop/src/screens/Tasks.tsx:162`; `apps/desktop/src/screens/Activity.tsx:153` ("Type prefix, e.g. task." vanishes on typing, and it is an instruction, not a name). Anti-pattern "placeholder-as-label"; `DESKTOP-NOTES.md` relies on `aria-label`, which sighted users do not see. Fix: add a leading search icon for the Tasks field and a visible "Type" label for the Activity field; use `text-muted` for placeholders.

**MIN-12. `text-faint` carries information.** Live. Upcoming rank numbers measured 3.95:1 dark and 3.62:1 light (`apps/desktop/src/screens/Overview.tsx:232`); zero counts in Queue use the same color (`Overview.tsx:175`). WCAG 1.4.3. Fix: use `text-muted` for both; keep `text-faint` for the "—" placeholder only.

**MIN-13. Control boundaries are near invisible.** Hand-computed, about 1.5:1. Unchecked switch track `bg-line-strong` with a background-colored thumb (`apps/desktop/src/ui/forms.tsx:63,65`), checkbox border (`forms.tsx:100`), input border (`forms.tsx:8`). WCAG 1.4.11 Non-text Contrast (3:1). Fix: add a border token that reaches 3:1 against `bg` and `raised` in both themes and use it for form controls.

**MIN-14. The row checkbox target is 16px wide beside the row's own click target.** Live. `apps/desktop/src/screens/Tasks.tsx:47,52` (`w-4`), checkbox 14×14 at `apps/desktop/src/ui/forms.tsx:100`. WCAG 2.5.8 Target Size (24×24). A near miss opens the task. Fix: widen the selection cell to 24px (`w-6`) and let the wrapper fill it.

**MIN-15. Sidebar rail badges are scaled to 75% of 11px text at 1100px and below.** Live at 1024. About 8px numerals. `apps/desktop/src/app/Shell.tsx:94`. Fix: keep the badge at full size and overlap the icon corner, or show a dot plus the count in the tooltip.

**MIN-16. The log list is an implicit live region.** Static. `role="log"` on a virtualized list of up to 2000 lines makes screen readers announce rows as they mount during scrolling. `apps/desktop/src/screens/TaskDetail.tsx:223`, `apps/desktop/src/ui/Virtual.tsx:8`. Fix: use `role="list"` (or `aria-live="off"`) and announce only "N new lines" in one polite region.

**MIN-17. Raw state ids reach the user in activity messages.** Live: "#160 waiting_ci → ready_for_merge" on Overview and Activity. `apps/desktop/src/screens/Overview.tsx:290-292`, `apps/desktop/src/screens/Activity.tsx:100-104`. The task timeline already maps them (`apps/desktop/src/screens/TaskDetail.tsx:142-149`), which `DESKTOP-NOTES.md` checkpoint 5 lists as fixed. Mobile shows the same server message (`apps/mobile/src/components/EventRow.tsx:36-38`). Fix: move the `from → to` formatter into a shared helper and use it in all three places.

**MIN-18. Column widths do not follow the content.** Live. Activity: Message gets 265px of 1041px at 1280 while Level, Type, Repository, Task and Correlation keep 592px and Correlation was "—" on every row (`apps/desktop/src/screens/Activity.tsx:80-133`). Agents: "Why" (flex 3) was empty while Task (flex 2) was 133px (`apps/desktop/src/screens/Agents.tsx:87-91`). Tasks at 1920: the title column is half empty while 21 of 33 causes are truncated (`apps/desktop/src/screens/Tasks.tsx:66,80`). Fix: Activity: hide Correlation unless a row has one and give Message `flex-[4]`. Agents: swap the flex weights. Tasks: give Cause `flex-[3]` and Title `flex-[2]` above 1600px.

**MIN-19. No text scaling path in the shipped shell.** Static; not run in Tauri. Sizes are px tokens and `apps/desktop/src-tauri/tauri.conf.json:12-22` does not set `zoomHotkeysEnabled`, so Ctrl + and Ctrl - do nothing in the window. `DESKTOP-NOTES.md` relies on browser zoom. WCAG 1.4.4 Resize Text. Fix: set `"zoomHotkeysEnabled": true` on the window, or add a text size setting.

**MIN-20. Performance smells.** Static.
- Every Tasks row subscribes to all runs and searches them: `apps/desktop/src/screens/Tasks.tsx:26-30`. Fix: one `taskId → running run` map in a selector.
- Every row builds its own repo-name `Map`: `Tasks.tsx:21-23`, `apps/desktop/src/app/store.ts:34-37`. Fix: build the map once in the table and pass the name down.
- `useTask` runs `tasks.find` for every `TaskLabel` on every store change: `apps/desktop/src/app/store.ts:31`. Fix: index tasks by id in the store.
- Logs rebuild row objects and the width over all lines on every append: `apps/desktop/src/screens/TaskDetail.tsx:204-205`. Fix: keep a running maximum; use the index as the key without a row object.
- Rules re-serializes YAML and re-walks the schema on every keystroke: `apps/desktop/src/screens/Rules.tsx:394-400`. Fix: derive `sections` from the schema, not from the edited values; serialize on blur or on tab change.
- The detail pane refetches policy each time it opens: `apps/desktop/src/screens/TaskDetail.tsx:82`. Fix: cache by `repoId`.

**MIN-21. Mobile: the offline strip's retry target is under 44pt and does not look tappable.** Static. 6pt vertical padding around one line of 14pt text is about 32pt; there is no "Retry" word or chevron. `apps/mobile/src/components/StatusStrip.tsx:26-37,53`. Fix: `minHeight: layout.touchTarget` on the line and a trailing "Retry" in accent.

**MIN-22. Mobile: errors, connection loss and results are not announced on iOS.** Static. `accessibilityLiveRegion` is Android only and `apps/mobile/src` contains no `AccessibilityInfo.announceForAccessibility` call. Affected: every danger `Note` (`apps/mobile/src/components/ui.tsx:128`), the offline strip (`components/StatusStrip.tsx:30`), the connection test result (`app/connect.tsx:82`). WCAG 4.1.3 Status Messages. Fix: announce in `Note` when `tone === 'danger'` mounts, and when the strip switches to offline.

**MIN-23. Mobile: row actions from the context menu show no pending state.** Static. After the tap nothing changes until the server update arrives; a failure is a modal alert. `apps/mobile/src/components/TaskRow.tsx:27-32`. Rule: truthful state (pending, then server value). Fix: hold a `pending` flag in the row and show "Pausing…" in the meta line until the task version changes, as the task screen does (`app/tasks/[id].tsx:221-230`).

**MIN-24. Mobile: Android gets one action on long press, and rows expose no accessibility actions.** Static. The fallback alert offers "Open on GitHub" plus the first legal action only; for a blocked task that is Retry, so Pause and Cancel need the detail screen. VoiceOver and TalkBack users get only the hint "Touch and hold for actions". `apps/mobile/src/components/TaskRow.tsx:36-43,48-52`. Fix: add `accessibilityActions` with `onAccessibilityAction` for each legal action; on Android open an action sheet with all of them.

**MIN-25. Mobile: text is cut with no way to read the rest.** Static. Review finding rationale is limited to 4 lines (`apps/mobile/src/app/tasks/[id].tsx:73`); event messages are limited to 4 lines and timeline rows have no press action (`apps/mobile/src/components/EventRow.tsx:36`, used at `app/tasks/[id].tsx:165`). Fix: remove the limit on the task screen, or expand on tap.

**MIN-26. Mobile: chip counts use `textFaint`.** Static, hand-computed about 3.4:1 dark and 3.3:1 light on `surfaceRaised`. The count is the information. `apps/mobile/src/components/ui.tsx:179`. WCAG 1.4.3. Fix: `textMuted`.

### Polish

**POL-1. Command palette task results.** Live. Results show a state icon with no label, and loose fuzzy matches rank a Completed task first for "export" (`apps/desktop/src/app/CommandPalette.tsx:90-94`). Success toast copy is "Pause: #145" (`CommandPalette.tsx:69`). Fix: add the state label as the hint; rank non-terminal tasks first; write "Paused #145".

**POL-2. A link that fails to open is reported only by a toast.** Static. `apps/desktop/src/ui/layout.tsx:61`.

**POL-3. Settings: three "Revoke" buttons share one accessible name.** Live. `apps/desktop/src/screens/Settings.tsx:100`. Fix: `aria-label={`Revoke ${device.name}`}`.

**POL-4. Connection indicator.** Live. A focusable `span` with no role; below 1180px only the icon shows and the tooltip gives the sync time, not the state. `apps/desktop/src/app/Shell.tsx:120-124`. Fix: put the state first in the tooltip ("Live · last sync 14:02").

**POL-5. ARIA details.** Static. `aria-label` on a generic `span` for "~" is ignored by some screen readers (`apps/desktop/src/ui/states.tsx:91`; use `sr-only` text). Static info strips use `role="status"` and are announced on mount (`states.tsx:10`, `apps/desktop/src/screens/Rules.tsx:530`).

**POL-6. No sort indicator on the sorted column and no `aria-sort`.** Live. `apps/desktop/src/screens/Tasks.tsx:178`, `apps/desktop/src/ui/Virtual.tsx:230`.

**POL-7. The in-table Select carries both `h-7` and `h-6`; it measured 28px.** Live. `apps/desktop/src/ui/overlays.tsx:199-201`.

**POL-8. Two controls disable with no reason.** Pairing submit under four characters (`apps/desktop/src/screens/Pairing.tsx:171`; the mobile screen validates on submit instead, `apps/mobile/src/app/pair.tsx:21`). Changed-file buttons with no target (`apps/desktop/src/screens/TaskDetail.tsx:277`).

**POL-9. Paused state is shown four times at once.** Live: badge, primary button, strip, Overview status line. `apps/desktop/src/app/Shell.tsx:134-139,214-218`, `apps/desktop/src/screens/Overview.tsx:26-29`. Fix: drop the top-bar badge; the strip and the button label say it.

**POL-10. Danger text on `bg-active` in the light theme is about 4.45:1 on hover and highlight.** Hand-computed. `apps/desktop/src/ui/base.tsx:95`, `apps/desktop/src/ui/overlays.tsx:28,37`.

**POL-11. Redundant or unhelpful content.** Live. Agents "Capacity" repeats numbers shown directly below and in the top bar (`apps/desktop/src/screens/Agents.tsx:135-144`). Usage caption "Top of the chart: $16.36 per day" reads as a label for the axis, not a fact (`apps/desktop/src/screens/Usage.tsx:109`; write "Highest day: $16.36"). The Rules structured tab has 82 controls and no section navigation (`apps/desktop/src/screens/Rules.tsx:540-550`).

**POL-12. Mobile: the demo strip is muted text on the plain surface, weaker than the desktop strip.** Static. `apps/mobile/src/components/StatusStrip.tsx:24,39-45`. Fix: `infoSubtle` background.

**POL-13. Mobile Settings: notification switches read their label twice and the row is not tappable.** Static. The text is its own accessibility element and the `Switch` repeats it as label and hint. `apps/mobile/src/app/(tabs)/settings/index.tsx:129-137`. Fix: make the row one accessible element with `accessibilityRole="switch"` that toggles on press.

**POL-14. Mobile: machine ids on the phone.** Static. Each event row prints `event.type` (for example `task.state_changed`) in the caption (`apps/mobile/src/components/EventRow.tsx:41`); findings print the raw `severity` under a header that already says it (`apps/mobile/src/app/tasks/[id].tsx:70`).

## Unverified suspicions (not counted)

- **U-1. Repositories: a switch may show the old value with no pending state.** After a patch resolves, `pending` clears before the realtime snapshot arrives. `apps/desktop/src/screens/Repositories.tsx:54,119,158-160`. `usePause` solves the same race with `confirmed` (`apps/desktop/src/app/pause.ts:16-20`). Not triggered.
- **U-2. Mobile pause bar may show the opposite verb for a frame**, same pattern as MIN-7: `apps/mobile/src/app/(tabs)/(overview)/index.tsx:257`. Not run.
- **U-3. Mobile Overview pause bar and the native tab bar.** The bar uses `SafeAreaView` from `react-native-screens/experimental` (`apps/mobile/src/app/(tabs)/(overview)/index.tsx:6,246`) while the task screen uses `react-native-safe-area-context` (`app/tasks/[id].tsx:7,327`). Whether the bar clears the tab bar on iOS and Android needs a device.
- **U-4. Mobile Tasks on Android.** Search and the repository filter live in `Stack.SearchBar` and `Stack.Toolbar` (`apps/mobile/src/app/(tabs)/tasks/index.tsx:58-70`). Whether both render on Android was not checked.

## What is good and should not be changed

- Token discipline: no hex or rgb in either app; Tailwind's default palette is removed (`apps/desktop/src/styles.css:6-12`).
- Status is always icon plus label, from one `STATE_META` table, on both platforms.
- Global pause is not optimistic: pending, then the server value, with the strip as the lasting record. The mobile pause bar keeps the error inline.
- The Tasks grid keyboard model: one tab stop, `aria-activedescendant` cursor with a 2px ring, `j` / `k` / `x` / Enter / Esc, and Esc closes the pane without losing the cursor.
- Confirmation dialogs: one at a time, Cancel is the default, focus is trapped and restored. Mobile uses native alerts for the same cases.
- Mobile rows wrap instead of fixing heights, labels are visible on inputs, and offline or viewer state disables actions with the reason printed above them.
