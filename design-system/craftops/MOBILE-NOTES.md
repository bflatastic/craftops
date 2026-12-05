# Mobile design notes

How the Expo app (`apps/mobile`) applies the design system. Order of authority used: the curated direction in `MASTER.md`, then platform accessibility, then generated advice. The four generated `pages/mobile-*.md` files describe a marketing site (hero video, 12-column grid, "Contact Sales") and were not applied; only their three "avoid" lines are relevant and are covered below.

## UI UX Pro Max queries run

`PYTHONIOENCODING=utf-8 python .claude/skills/ui-ux-pro-max/scripts/search.py "<query>" …`

| Query | Mode | Applied | Rejected, and why |
|---|---|---|---|
| `list performance flatlist memo` | `--stack react-native` | FlatList for Tasks and Activity, stable `keyExtractor`, `memo` rows, stable `renderItem` | — |
| `dynamic type font scaling` | `--stack react-native` | (off-topic result) `getItemLayout` advice considered | `getItemLayout`: no row is fixed height, because rows grow with Dynamic Type and with the cause text. A fixed height would clip. |
| `accessibility label touch target` | `--stack react-native` | `Pressable` everywhere, label + role + hint on every control and row, 44pt minimum targets | `hitSlop` on small targets: targets are sized to 44pt instead, so the visible and touchable areas agree |
| `navigation tabs safe area` | `--stack react-native` | Deep linking (`craftops://tasks/<id>`), typed routes | "Use React Navigation / createStackNavigator": Expo Router's native stack and native tabs are used instead |
| `destructive action confirmation` | `--domain ux` | Native confirmation with specific button labels ("Cancel task" / "Keep task"), only for actions that discard work (cancel, pause mid-run, global pause, sign out) | "Saved successfully" toast and Undo: success is shown by the server's own state changing, never by a visible client-side message (screen readers do get a spoken confirmation, see the fix pass) |
| `haptic feedback` | `--domain ux` | Haptics only for a server-confirmed action and for errors | `navigator.vibrate` example (web) |
| `disabled button explanation` | `--domain ux` | Buttons stay enabled and validate on press in the pairing forms; disabled only while a request is in flight | Bare reduced-opacity disabled state: every disabled control here sits next to a sentence saying why (viewer role, offline) |
| `pull to refresh loading skeleton` | `--domain ux` | Skeleton rows before the first sync, no spinner over content, stable layout | "Disable pull to refresh where not needed": kept on Overview, Tasks, Activity and task detail because the brief requires it |
| `offline stale data banner` | `--domain ux` | No relevant match (bulk actions, video, maps) | Fell back to the curated direction: a persistent strip with the time of the data |
| `notification permission request` | `--domain ux` | No match in the database | Fell back to platform guidance: ask in context, from the Settings button only |

## Decisions

- **One accent.** Accent marks the primary button, the selected filter chip, links and the active tab. Status colors appear only on status icons, the spend bar and `+/−` counts, always next to text.
- **Lists, not cards.** Every screen is rows with hairline separators and small section labels. The only bordered containers are buttons and text fields.
- **Status is icon + label.** `STATE_META` supplies label, tone and icon. `src/components/Icon.tsx` holds the single mapping from `StateIcon` to an SF Symbol (iOS) and a Material Symbol (Android). The compiler checks that every `StateIcon` is mapped and that both symbol names exist.
- **Icon set.** `expo-symbols` renders Material Symbols on Android itself, so no second icon package was added (`@expo/vector-icons` / `lucide-react-native` were the suggested options).
- **Say why.** Task rows show `stateReason` for waiting, in-review and attention states. Disabled controls show the reason (viewer role or offline) beside them.
- **Truthful state.** No optimistic updates. A control shows progress until the server's own update arrives. Offline and demo are a persistent strip pinned above every list; actions are disabled while not live.
- **Type.** Platform font. Roles map to token sizes 20 / 16 / 14 / 13 and scale with Dynamic Type; no `maxFontSizeMultiplier`, no fixed heights. Icons scale with text up to 1.5×. Monospace only for SHAs, branches, paths, the server address and the pairing command.
- **Large titles.** The brief asks for iOS large titles on the tab roots; `MASTER.md` principle 9 (14–16px page titles) is a desktop rule and was not applied to native headers.
- **Thumb reach.** The global Pause/Resume and the task actions are pinned at the bottom edge; the welcome screen's two choices sit in the lower half.
- **Motion.** There is no custom animation. System transitions follow the OS Reduce Motion setting; the only looping element is the system activity indicator on a pending control.
- **Tokens only.** Colors, spacing and radii come from `@craftops/design-tokens`. Two splash background values are repeated in `app.config.ts` (plain Node cannot import the token package there); `src/lib/app-config.test.ts` fails if they drift.

## Fix pass

Findings from `QA-CHECKLIST.md`, static review. None of these fixes has been seen on a device.

| Finding | Result | What changed |
|---|---|---|
| MAJ-4 (mobile half) | Fixed | "Needs you" has one definition, the contract's `ATTENTION_STATES`, in `lib/selectors.ts`. The tab badge and the Overview section count with it. The Queue row and the Tasks chip for the attention group take their label from `STATE_GROUPS` ("Blocked or failed"), so the two numbers no longer share a name. |
| MAJ-5 (mobile part) | Fixed (order) | "Needs you" lists blocked and failed first, then ready for merge review. The list is still capped at 20 rows with "And N more in Tasks"; the 5-row cap with a Pull Requests link is a desktop fix, mobile has no such screen. |
| MAJ-6 (mobile half) | Fixed | The default Tasks filter is "Open": every group but Done. Done is shown only when its chip is selected. Every list is ordered by state group (`STATE_GROUPS` order), then priority, then oldest first. |
| MIN-17 (mobile part) | Fixed | Event rows show state labels in transitions ("Waiting for CI → Ready for merge review"). `eventMessage` in `lib/selectors.ts` repeats the desktop helper in `apps/desktop/src/lib/tasks.ts`; it belongs in a shared package, which this pass could not edit. |
| MIN-21 | Fixed | The offline line is at least 44pt high, shows "Retry" in accent, and darkens while pressed. |
| MIN-22 | Fixed | One helper, `lib/announce.ts` (`AccessibilityInfo`, queued). `Note` speaks every danger and success result when it appears. `confirmed()` in `lib/perform.ts` speaks the result of a server-confirmed action. Offline and back-online are spoken once from `lib/session.ts`, not from the strip, because a strip is mounted on every screen and each one would speak. `accessibilityLiveRegion` is gone, so Android does not announce twice. |
| MIN-23 | Fixed | A task row shows "Pausing…" (or the matching verb) from the tap until the server's update of that task arrives, and offers no further actions meanwhile. `performTaskAction` now does the waiting for both the row and the task screen. |
| MIN-24 | Fixed | Rows expose every legal action as an accessibility action. On Android a long press opens a bottom sheet (`ActionSheet` in `components/ui.tsx`) with all of them. |
| MIN-25 | Fixed | No line limit on event messages or on review finding rationale. |
| MIN-26 | Fixed | Chip counts use `textMuted`. |
| POL-12 | Fixed | The demo line has the `infoSubtle` background and primary text. |
| POL-13 | Fixed | Each notification row is one switch for screen readers and toggles on press anywhere in the row; the inner control is hidden from them. |
| POL-14 | Fixed | Event rows no longer print the event type. Findings show "Major", "Minor" or "Nit" under "Optional findings" and nothing under "Blocking findings". |
| U-2 | Fixed | The pause bar keeps the verb that was asked for until the wait ends. |
| U-3, U-4 | Not fixed | Both need a device: whether the pause bar clears the native tab bar, and whether the search bar and repository menu render on Android. |

Also changed:

- Pull-to-refresh goes through one hook (`useRefresh`). Its spinner ends when the work rejects. Offline, it waits for the reconnect attempt to succeed or fail (10 seconds at most) instead of ending at once, and it skips requests that could hang without a connection.
- A failed task's reason on the task screen is no longer marked as an alert: it is standing state, not a result.
