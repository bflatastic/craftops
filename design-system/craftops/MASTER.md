# CraftOps Design System — Master

> **Order of authority:** (1) `pages/<page>.md` overrides, (2) the **Curated direction** section below, (3) the generated guidance further down.
> Tokens are implemented in `packages/design-tokens` (TypeScript + generated `tokens.css`). Never hardcode a color, size or radius in a client — use a token.
> Generated with UI UX Pro Max v2.15.0 (project-local copy in `.claude/skills/ui-ux-pro-max`, upstream revision `9ef93c0d`), then curated by hand.

## Curated direction (authoritative)

**Character:** a quiet, fast developer command center. Minimal and clean in the spirit of the best modern issue trackers — calm neutral surfaces, hairline borders, tight typography, one restrained accent, generous alignment. It must feel like a precise instrument, not a SaaS dashboard. Do not copy any other product's layout, iconography or assets.

### Intentional changes from the generated recommendation

| Generated | Curated | Why |
|---|---|---|
| JetBrains Mono headings | Figtree (variable) for all UI text; monospace only for code, logs, SHAs, diffs | Mono headings read as "hacker theme"; the product direction is minimal and neutral |
| Navy `#020617` background + green `#22C55E` CTA | Neutral near-black / white surfaces + one indigo accent | Green is reserved for *success status*; a saturated CTA competes with status colors in an operational tool |
| `--shadow-md/lg/xl` on cards | Borders, not shadows. One soft shadow for floating layers only (menus, popovers, dialogs, command palette) | Flat, crisp surfaces; less visual noise at high density |
| White focus ring | Accent-tinted 2px ring with 2px offset | Visible in both themes (≥ 3:1 on every surface, enforced by a test) |
| Dark only | Dark, light and system themes with identical semantics | Product requirement |

### Principles

1. **Hierarchy through type weight and color, not boxes.** Prefer a list with dividers over a grid of cards. A screen should rarely have more than one level of bordered container.
2. **One accent.** Accent marks the primary action, the current selection and focus. Everything else is neutral. Status colors (success/warning/danger/info) carry meaning only.
3. **Status is never color alone.** Always an icon + a label (`STATE_META` in `@craftops/design-tokens` is the single mapping for every client).
4. **Say why.** Every waiting, blocked or failed item shows its plain-language cause (`task.stateReason`) where the item is listed, not only in detail.
5. **Density with air.** 13px base, 32px rows, 4px spacing grid, but 16–24px gutters between regions. Numbers are tabular (`font-variant-numeric: tabular-nums`).
6. **Truthful state.** Pending, success, failure, offline and stale are all rendered explicitly. Optimistic UI is not used for server actions; a control shows pending until the server confirms.
7. **Keyboard first on desktop, thumb first on mobile.** Every desktop action is reachable from the keyboard and the command palette; mobile primary actions sit in the lower half with ≥ 44pt targets.
8. **Motion is subtle and fast.** Every control eases between states in 100ms; screens, panels and floating layers arrive with a 100–160ms fade and a few pixels of travel; a usable button gives slightly under the press. Opacity, color and transform only; nothing loops except an in-progress indicator; all motion is removed under reduced-motion. Virtual list rows are placed with a transform and never transition it.
9. **Lighting, not decoration.** The only gradients are faint top-down light: a sheen and a 1px top edge on raised surfaces (`sheen`, `edge`), a gloss on accent fills, and one accent glow behind the top of the content (`glow`). No illustrations, emoji-as-icons or oversized headings. Page titles are 14–16px semibold.

### Tokens (summary — the package is the source of truth)

- **Color roles:** `bg`, `surface`, `surfaceRaised`, `surfaceActive`, `border`, `borderStrong`, `text`, `textMuted`, `textFaint`, `accent` (`#5E6AD2`, fills only), `onAccent`, `accentText` (the accent as text or small icons, AA on every base surface), `accentSubtle`, `focusRing`, `success|warning|danger|info` (+ `…Subtle` tints), `diffAdd`, `diffRemove`, `overlay`, and the lighting values `sheen`, `edge`, `glow`. CSS variables are `--co-<kebab-name>`.
- **Type:** Figtree Variable (bundled, no network fetch), 11 / 12 / **13** / 14 / 16 / 20 / 24. Body weight 450 on desktop (Figtree runs light at 13px), 500 for emphasis, 600 for headings. Mono stack for code. Mobile uses the platform font and scales with Dynamic Type.
- **Spacing:** 2, 4, 6, 8, 12, 16, 20, 24, 32, 48. **Radius:** 4 (controls), 6 (inputs, rows), 8 (panels, dialogs).
- **Layout:** title bar 32px (app-drawn on Windows and Linux with the app mark, a drag region and the window buttons; macOS keeps its native one), sidebar 224px, top bar 44px, row 32px (28px compact), detail pane 420px, touch target 44pt.
- **Contrast:** text and muted text ≥ 4.5:1 on all four surfaces, status colors ≥ 4.5:1 on surfaces and on their tints, focus ring ≥ 3:1 — asserted in `packages/design-tokens/src/index.test.ts`.

### Component guidance

- **Buttons:** 28px high (32px for the primary action of a view), 6px radius. Variants: primary (accent fill), secondary (surfaceRaised + border), ghost (no border), danger (danger text; fill only inside a confirmation). Icon-only buttons have an accessible name and a tooltip.
- **Rows / tables:** 32px, hover `surfaceRaised`, selected `surfaceActive` with a 2px accent inset on the leading edge. Columns align on a shared grid; secondary columns use `textMuted`.
- **Status badge:** icon (14px) + label, tone-colored icon, neutral text; subtle tint only in dense boards.
- **Inputs:** `surfaceRaised`, 1px `border`, focus ring on keyboard focus, labels always visible (no placeholder-only fields), inline validation text below the field.
- **Overlays:** prefer side panels and inline expansion to modal dialogs. Dialogs only for consequential confirmation (cancel task, revoke device, restore backup, enable publishing).
- **Empty / loading / error:** every list has all three. Skeleton rows for loading (no spinners over content), a one-line explanation plus one action for empty, the actual error message plus Retry for errors.
- **Demo mode:** a persistent, unmissable but calm banner strip — "Demo mode — simulated data, nothing is sent to GitHub".
- **Stale / offline:** a persistent strip with the time of the last sync; actions are disabled with an explanation while offline.

### Anti-patterns (reject in review)

Card grids for lists · decorative gradients beyond the lighting above · color-only status · modal chains · toast-only errors · placeholder-as-label · disabled controls with no explanation · spinners that block content · icon buttons with no accessible name · hover-only actions with no keyboard path · fake/optimistic success · hardcoded hex values.

---

# Generated guidance (UI UX Pro Max)


> **LOGIC:** When building a specific page, first check `design-system/pages/[page-name].md`.
> If that file exists, its rules **override** this Master file.
> If not, strictly follow the rules below.

---

**Project:** CraftOps
**Generated:** 2026-12-05 00:53:47
**Category:** API Developer Portal
**Token files:** `tokens.json` (W3C Design Tokens Community Group JSON).
Token files are master-level only; `--page` overrides do not emit tokens.
**Design Dials:** Variance 3/10 (Centered / Minimal) | Motion 2/10 (Subtle) | Density 8/10 (Dense / Dashboard)

---

## Global Rules

### Color Palette

| Role | Hex | CSS Variable |
|------|-----|--------------|
| Primary | `#0F172A` | `--color-primary` |
| On Primary | `#FFFFFF` | `--color-on-primary` |
| Secondary | `#1E293B` | `--color-secondary` |
| On Secondary | `#FFFFFF` | `--color-on-secondary` |
| Accent/CTA | `#22C55E` | `--color-accent` |
| On Accent/CTA | `#0F172A` | `--color-on-accent` |
| Background | `#020617` | `--color-background` |
| Foreground | `#F8FAFC` | `--color-foreground` |
| Card | `#0E1223` | `--color-card` |
| Card Foreground | `#F8FAFC` | `--color-card-foreground` |
| Muted | `#1A1E2F` | `--color-muted` |
| Muted Foreground | `#94A3B8` | `--color-muted-foreground` |
| Border | `#334155` | `--color-border` |
| Destructive | `#EF4444` | `--color-destructive` |
| On Destructive | `#000000` | `--color-on-destructive` |
| Ring | `#FFFFFF` | `--color-ring` |

**Color Notes:** Code dark + endpoint green + syntax colors

### Typography

- **Heading Font:** JetBrains Mono
- **Body Font:** IBM Plex Sans
- **Mood:** code, developer, technical, precise, functional, hacker
- **Google Fonts:** [JetBrains Mono + IBM Plex Sans](https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@300;400;500;600;700&family=JetBrains+Mono:wght@400;500;600;700&display=swap)

**CSS Import:**
```css
@import url('https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@300;400;500;600;700&family=JetBrains+Mono:wght@400;500;600;700&display=swap');
```

### Spacing Variables

*Density: 8/10 — Dense / Dashboard*

| Token | Value | Usage |
|-------|-------|-------|
| `--space-xs` | `2px` / `0.125rem` | Tight gaps |
| `--space-sm` | `4px` / `0.25rem` | Icon gaps, inline spacing |
| `--space-md` | `8px` / `0.5rem` | Standard padding |
| `--space-lg` | `12px` / `0.75rem` | Section padding |
| `--space-xl` | `16px` / `1rem` | Large gaps |
| `--space-2xl` | `24px` / `1.5rem` | Section margins |
| `--space-3xl` | `32px` / `2rem` | Hero padding |

### Shadow Depths

| Level | Value | Usage |
|-------|-------|-------|
| `--shadow-sm` | `0 1px 2px rgba(0,0,0,0.05)` | Subtle lift |
| `--shadow-md` | `0 4px 6px rgba(0,0,0,0.1)` | Cards, buttons |
| `--shadow-lg` | `0 10px 15px rgba(0,0,0,0.1)` | Modals, dropdowns |
| `--shadow-xl` | `0 20px 25px rgba(0,0,0,0.15)` | Hero images, featured cards |

---

## Component Specs

### Buttons

```css
/* Primary Button */
.btn-primary {
  background: #22C55E;
  color: #0F172A;
  padding: 12px 24px;
  border-radius: 8px;
  font-weight: 600;
  transition: all 200ms ease;
  cursor: pointer;
}

.btn-primary:hover {
  opacity: 0.9;
  transform: translateY(-1px);
}

/* Secondary Button */
.btn-secondary {
  background: transparent;
  color: #F8FAFC;
  border: 2px solid #0F172A;
  padding: 12px 24px;
  border-radius: 8px;
  font-weight: 600;
  transition: all 200ms ease;
  cursor: pointer;
}
```

### Cards

```css
.card {
  background: #020617;
  border-radius: 12px;
  padding: 24px;
  box-shadow: var(--shadow-md);
  transition: all 200ms ease;
  cursor: pointer;
}

.card:hover {
  box-shadow: var(--shadow-lg);
  transform: translateY(-2px);
}
```

### Inputs

```css
.input {
  padding: 12px 16px;
  border: 1px solid #E2E8F0;
  border-radius: 8px;
  font-size: 16px;
  transition: border-color 200ms ease;
}

.input:focus {
  border-color: #0F172A;
  outline: none;
  box-shadow: 0 0 0 3px #0F172A20;
}
```

### Modals

```css
.modal-overlay {
  background: rgba(0, 0, 0, 0.5);
  backdrop-filter: blur(4px);
}

.modal {
  background: white;
  border-radius: 16px;
  padding: 32px;
  box-shadow: var(--shadow-xl);
  max-width: 500px;
  width: 90%;
}
```

---

## Style Guidelines

**Style:** Minimalism & Swiss Style

**Keywords:** Clean, simple, spacious, functional, white space, high contrast, geometric, sans-serif, grid-based, essential

**Best For:** Enterprise apps, dashboards, documentation sites, SaaS platforms, professional tools

**Key Effects:** Subtle hover (200-250ms), smooth transitions, sharp shadows if any, clear type hierarchy, fast loading

### Page Pattern

**Pattern Name:** FAQ/Documentation Landing

- **Conversion Strategy:** Reduce support tickets. Track search analytics. Show related articles. Contact escalation path.
- **CTA Placement:** Search bar prominent + Contact CTA for unresolved questions
- **Section Order:** Hero with search bar > Popular categories > FAQ accordion > Contact/support CTA

---

## Motion

**Scroll Reveal** (Subtle) — Trigger: scroll (viewport enter) | Duration: 300-400ms | Easing: `power1.out`

```js
gsap.from(el, { opacity: 0, y: 12, duration: 0.35, ease: 'power1.out', scrollTrigger: { trigger: el, start: 'top 90%', toggleActions: 'play none none reverse' } });
```

**Framework notes:** Requires the ScrollTrigger plugin registered once via gsap.registerPlugin(ScrollTrigger); Use matchMedia('(prefers-reduced-motion: reduce)') to skip non-essential motion and render the final state immediately

- ✅ Keep the y offset small (8-16px) so it reads as a fade, not a slide
- ❌ Don't reveal below-the-fold content needed for SEO/crawlers as invisible-by-default without a no-JS fallback
- ⚡ toggleActions 'play none none reverse' avoids re-triggering on every scroll direction change

---

## Anti-Patterns (Do NOT Use)

- ❌ Buried endpoints
- ❌ Broken version switching
- ❌ missing rate-limit state

### Additional Forbidden Patterns

- ❌ **Emojis as icons** — Use SVG icons (Heroicons, Lucide, Simple Icons)
- ❌ **Missing cursor:pointer** — All clickable elements must have cursor:pointer
- ❌ **Layout-shifting hovers** — Avoid scale transforms that shift layout
- ❌ **Low contrast text** — Maintain 4.5:1 minimum contrast ratio
- ❌ **Instant state changes** — Always use transitions (150-300ms)
- ❌ **Invisible focus states** — Focus states must be visible for a11y

---

## Pre-Delivery Checklist

Before delivering any UI code, verify:

- [ ] No emojis used as icons (use SVG instead)
- [ ] All icons from consistent icon set (Heroicons/Lucide)
- [ ] `cursor-pointer` on all clickable elements
- [ ] Hover states with smooth transitions (150-300ms)
- [ ] Light mode: text contrast 4.5:1 minimum
- [ ] Focus states visible for keyboard navigation
- [ ] `prefers-reduced-motion` respected
- [ ] Responsive: 375px, 768px, 1024px, 1440px
- [ ] No content hidden behind fixed navbars
- [ ] No horizontal scroll on mobile
