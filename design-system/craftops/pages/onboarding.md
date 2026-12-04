# Onboarding Page Overrides

> **PROJECT:** CraftOps
> **Generated:** 2026-12-05 00:53:49
> **Page Type:** Dashboard / Data View

> ⚠️ **IMPORTANT:** Rules in this file **override** the Master file (`design-system/MASTER.md`).
> Only deviations from the Master are documented here. For all other rules, refer to the Master.

---

## Page-Specific Rules

### Layout Overrides

- **Max Width:** 1400px or full-width
- **Grid:** 12-column grid for data flexibility
- **Sections:** Hero (Video/Mission) > Solutions by Industry > Solutions by Role > Client Logos > Contact Sales

### Spacing Overrides

- **Content Density:** High — optimize for information display

### Typography Overrides

- No overrides — use Master typography

### Color Overrides

- **Strategy:** Corporate: Navy/Grey. High integrity. Conservative accents.

### Component Overrides

- Avoid: Force linear unskippable tour
- Avoid: Single row actions only
- Avoid: Draw tens of thousands of individual or DOM markers at every zoom level

---

## Page-Specific Components

- No unique components for this page

---

## Recommendations

- Effects: Hover tooltips, chart zoom on click, row highlighting on hover, smooth filter animations, data loading spinners
- Onboarding: Provide Skip and Back buttons
- Data Entry: Allow multi-select and bulk edit
- Maps: Cluster points at low zoom with a count label, set clusterMaxZoom, and zoom into a cluster on click or Enter
- CTA Placement: Contact Sales (Primary) + Login (Secondary)
