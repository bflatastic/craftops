# Diff Review Page Overrides

> **PROJECT:** CraftOps
> **Generated:** 2026-12-05 00:53:48
> **Page Type:** Dashboard / Data View

> ⚠️ **IMPORTANT:** Rules in this file **override** the Master file (`design-system/MASTER.md`).
> Only deviations from the Master are documented here. For all other rules, refer to the Master.

---

## Page-Specific Rules

### Layout Overrides

- **Max Width:** 1400px or full-width
- **Grid:** 12-column grid for data flexibility
- **Sections:** Hero (product + aggregate rating) > Rating breakdown > Individual reviews > Buy/CTA

### Spacing Overrides

- **Content Density:** High — optimize for information display

### Typography Overrides

- No overrides — use Master typography

### Color Overrides

- **Strategy:** Trust colors. Star ratings gold. Verified badge green. Review sentiment colors.

### Component Overrides

- Avoid: Single row actions only
- Avoid: Draw tens of thousands of individual or DOM markers at every zoom level
- Avoid: Auto-play high-resolution loops without pause or captions

---

## Page-Specific Components

- No unique components for this page

---

## Recommendations

- Effects: Hover tooltips, chart zoom on click, row highlighting on hover, smooth filter animations, data loading spinners
- Data Entry: Allow multi-select and bulk edit
- Maps: Cluster points at low zoom with a count label, set clusterMaxZoom, and zoom into a cluster on click or Enter
- Sustainability: Prefer click-to-play; provide pause and captions; stop off-screen and honor reduced motion
- CTA Placement: After reviews summary + Buy button alongside reviews
