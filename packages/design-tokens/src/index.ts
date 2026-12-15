import { ACCOUNT_PROVIDERS, AccountProvider, isOwnAccount } from '@craftops/contracts';
import type { AgentAccount, PlanLimit, TaskState, TaskWait } from '@craftops/contracts';

/**
 * CraftOps design tokens. Single source for desktop (CSS variables, see tokens.css) and mobile (imported directly).
 * Curated from design-system/craftops/MASTER.md: quiet neutral surfaces, hairline borders, one restrained accent, faint top-down lighting.
 * Text/background pairs meet WCAG AA (4.5:1 for text, 3:1 for `faint` which is decorative/secondary only).
 */
export interface ThemeColors {
  /** app background */
  bg: string;
  /** panels, sidebar, cards */
  surface: string;
  /** hover rows, inputs, inset wells */
  surfaceRaised: string;
  /** selected rows, pressed controls */
  surfaceActive: string;
  border: string;
  borderStrong: string;
  text: string;
  textMuted: string;
  textFaint: string;
  /** the brand color as a fill: buttons, checked controls, indicators */
  accent: string;
  /** text/icon on an accent fill */
  onAccent: string;
  /** the accent as text or a small icon: links, active labels. The fill itself is under 4.5:1 on dark surfaces. */
  accentText: string;
  /** tinted accent background for selected nav / badges */
  accentSubtle: string;
  focusRing: string;
  success: string;
  warning: string;
  danger: string;
  info: string;
  successSubtle: string;
  warningSubtle: string;
  dangerSubtle: string;
  infoSubtle: string;
  /** diff backgrounds */
  diffAdd: string;
  diffRemove: string;
  overlay: string;
  /** lighting: top-down sheen on raised surfaces, the 1px highlight on their top edge, and the glow behind the content */
  sheen: string;
  edge: string;
  glow: string;
}

export const dark: ThemeColors = {
  bg: '#0C0D0E',
  surface: '#121315',
  surfaceRaised: '#191A1D',
  surfaceActive: '#212226',
  border: '#232428',
  borderStrong: '#313238',
  text: '#EDEDEF',
  textMuted: '#A0A1A8',
  textFaint: '#6F7078',
  accent: '#5E6AD2',
  onAccent: '#FFFFFF',
  accentText: '#7C85F3',
  accentSubtle: '#1D1F3A',
  focusRing: '#9BA2F7',
  success: '#4CC38A',
  warning: '#E5A83B',
  danger: '#F2726A',
  info: '#5EB0EF',
  successSubtle: '#10281D',
  warningSubtle: '#2B2110',
  dangerSubtle: '#2E1614',
  infoSubtle: '#10243A',
  diffAdd: '#0F2A1D',
  diffRemove: '#331917',
  overlay: 'rgba(0, 0, 0, 0.6)',
  sheen: 'rgba(255, 255, 255, 0.025)',
  edge: 'rgba(255, 255, 255, 0.045)',
  glow: 'rgba(94, 106, 210, 0.16)',
};

export const light: ThemeColors = {
  bg: '#FFFFFF',
  surface: '#FAFAFB',
  surfaceRaised: '#F3F3F5',
  surfaceActive: '#EAEAED',
  border: '#E7E7EA',
  borderStrong: '#D2D2D8',
  text: '#1A1B1E',
  textMuted: '#5E5F68',
  textFaint: '#85868F',
  accent: '#5E6AD2',
  onAccent: '#FFFFFF',
  accentText: '#4651D8',
  accentSubtle: '#ECEEFD',
  focusRing: '#4651D8',
  success: '#17794A',
  warning: '#8F5B00',
  danger: '#C4372C',
  info: '#1766B8',
  successSubtle: '#E6F5EC',
  warningSubtle: '#FBF1DC',
  dangerSubtle: '#FCEBE9',
  infoSubtle: '#E6F0FB',
  diffAdd: '#E3F6EA',
  diffRemove: '#FDE9E7',
  overlay: 'rgba(20, 20, 25, 0.35)',
  sheen: 'rgba(255, 255, 255, 0)',
  edge: 'rgba(255, 255, 255, 0)',
  glow: 'rgba(94, 106, 210, 0.1)',
};

export const themes = { dark, light } as const;
export type ThemeName = keyof typeof themes;

/** 4px grid. */
export const space = { 0: 0, 1: 2, 2: 4, 3: 6, 4: 8, 5: 12, 6: 16, 7: 20, 8: 24, 9: 32, 10: 48 } as const;
export const radius = { sm: 4, md: 6, lg: 8, full: 999 } as const;

/** Desktop is dense (13px base); mobile uses the platform text styles and scales with Dynamic Type. */
export const fontSize = { xs: 11, sm: 12, base: 13, md: 14, lg: 16, xl: 20, xxl: 24 } as const;
export const lineHeight = { tight: 1.25, normal: 1.45, relaxed: 1.6 } as const;
export const fontWeight = { regular: 400, medium: 500, semibold: 600 } as const;
export const fontFamily = {
  sans: '"Figtree Variable", Figtree, -apple-system, BlinkMacSystemFont, "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif',
  mono: 'ui-monospace, "SF Mono", "Cascadia Code", "JetBrains Mono", Menlo, Consolas, monospace',
} as const;

export const layout = { rowHeight: 32, rowHeightCompact: 28, sidebarWidth: 224, topbarHeight: 44, touchTarget: 44, detailPaneWidth: 420 } as const;
/** Motion is functional only; everything collapses to 0ms under prefers-reduced-motion. */
export const motion = { fast: 100, base: 160, slow: 240, easing: 'cubic-bezier(0.2, 0, 0, 1)' } as const;

export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'info';
/** lucide icon names; status is always icon + label, never color alone */
export type StateIcon = 'circle-dashed' | 'circle-dot' | 'circle' | 'loader' | 'flask-conical' | 'scan-eye' | 'pencil-line' | 'git-pull-request-draft' | 'clock' | 'git-pull-request-arrow' | 'message-square-warning' | 'circle-check' | 'link' | 'lock' | 'pause' | 'hourglass' | 'octagon-alert' | 'circle-x' | 'ban' | 'copy-minus' | 'archive' | 'message-circle-question' | 'circle-minus';

export interface StateMeta {
  label: string;
  /** one-line meaning shown in tooltips and empty states */
  description: string;
  tone: Tone;
  icon: StateIcon;
  /** board column / filter group */
  group: 'backlog' | 'active' | 'waiting' | 'review' | 'attention' | 'aside' | 'done';
}

/** One presentation mapping for every client: label, tone, icon and grouping for each task state. */
export const STATE_META: Record<TaskState, StateMeta> = {
  discovered: { label: 'Discovered', description: 'Found on GitHub, not yet triaged', tone: 'neutral', icon: 'circle-dashed', group: 'backlog' },
  triaged: { label: 'Triaged', description: 'Scoped and prioritized', tone: 'neutral', icon: 'circle-dot', group: 'backlog' },
  queued: { label: 'Queued', description: 'Ready to start when a slot is free', tone: 'neutral', icon: 'circle', group: 'backlog' },
  planning: { label: 'Planning', description: 'An agent is reading the code and planning the change', tone: 'accent', icon: 'loader', group: 'active' },
  implementing: { label: 'Implementing', description: 'An agent is making the change', tone: 'accent', icon: 'loader', group: 'active' },
  validating: { label: 'Validating', description: 'Running build, lint, type checks and tests', tone: 'accent', icon: 'flask-conical', group: 'active' },
  reviewing: { label: 'Reviewing', description: 'An independent agent is reviewing the diff', tone: 'accent', icon: 'scan-eye', group: 'active' },
  revising: { label: 'Revising', description: 'Addressing review findings or failed checks', tone: 'accent', icon: 'pencil-line', group: 'active' },
  draft_pr: { label: 'Draft PR', description: 'Draft pull request opened', tone: 'info', icon: 'git-pull-request-draft', group: 'review' },
  waiting_ci: { label: 'Waiting for CI', description: 'Waiting for the repository’s required checks', tone: 'info', icon: 'clock', group: 'review' },
  ready_for_merge: { label: 'Ready for merge review', description: 'Validated and reviewed — needs your review and merge on GitHub', tone: 'success', icon: 'git-pull-request-arrow', group: 'review' },
  changes_requested: { label: 'Changes requested', description: 'Review found blocking issues — waiting for the author', tone: 'warning', icon: 'message-square-warning', group: 'review' },
  completed: { label: 'Merged', description: 'Its pull request was merged', tone: 'success', icon: 'circle-check', group: 'done' },
  waiting_dependency: { label: 'Waiting on dependency', description: 'Another task must finish first', tone: 'neutral', icon: 'link', group: 'waiting' },
  waiting_scope_lock: { label: 'Waiting on scope', description: 'Another task is changing the same files', tone: 'neutral', icon: 'lock', group: 'waiting' },
  paused: { label: 'Paused', description: 'Paused by you', tone: 'neutral', icon: 'pause', group: 'waiting' },
  rate_limited: { label: 'Rate limited', description: 'The provider asked us to slow down — will retry', tone: 'warning', icon: 'hourglass', group: 'waiting' },
  blocked: { label: 'Blocked', description: 'Needs a decision from you', tone: 'warning', icon: 'octagon-alert', group: 'attention' },
  waiting_reporter: { label: 'Waiting for the reporter', description: 'The reporter was asked on the issue for what is missing — continues when someone answers there', tone: 'neutral', icon: 'message-circle-question', group: 'waiting' },
  set_aside: { label: 'Set aside', description: 'Not work for an agent as it stands — retry it to have one try anyway', tone: 'neutral', icon: 'circle-minus', group: 'aside' },
  failed: { label: 'Failed', description: 'Ran out of retries — can be retried', tone: 'danger', icon: 'circle-x', group: 'attention' },
  cancelled: { label: 'Cancelled', description: 'Cancelled by you', tone: 'neutral', icon: 'ban', group: 'done' },
  superseded: { label: 'Superseded', description: 'Other work already covers this', tone: 'neutral', icon: 'copy-minus', group: 'done' },
  closed: { label: 'Closed', description: 'Closed on GitHub', tone: 'neutral', icon: 'archive', group: 'done' },
};

const QUEUE_META: Record<TaskWait, StateMeta> = {
  agent: { label: 'Waiting for agent', description: 'Ready to run when an agent is free', icon: 'hourglass', tone: 'neutral', group: 'waiting' },
  build: { label: 'Build queued', description: 'An agent is waiting to run a build or test', icon: 'clock', tone: 'info', group: 'waiting' },
};
const PLAN_META: Partial<Record<TaskState, StateMeta>> = {
  discovered: { ...STATE_META.discovered, label: 'Task plan', description: 'The planner will check the repository and propose tasks for you to start.' },
  closed: { ...STATE_META.closed, label: 'Plan ready', description: 'Review the plan and choose what to start.', icon: 'circle-check', tone: 'success' },
};
export const statusMeta = (state: TaskState, wait?: TaskWait, plan = false) =>
  wait ? QUEUE_META[wait] : plan ? PLAN_META[state] ?? STATE_META[state] : STATE_META[state];

export const stateLabel = (id: string) => STATE_META[id as TaskState]?.label ?? id;
/** The server words a transition with state ids ("#12 waiting_ci → ready_for_merge: reason"); show the labels people see everywhere else. */
export function eventMessage(event: { type: string; message: string; data: Record<string, unknown> }): string {
  const { from, to } = event.data;
  return event.type === 'task.transition' && typeof from === 'string' && typeof to === 'string' ? event.message.replace(`${from} → ${to}`, `${stateLabel(from)} → ${stateLabel(to)}`) : event.message;
}

/* ───── subscription accounts: the words and colors both apps show ───── */

export const accountName = (account: Pick<AgentAccount, 'id' | 'email' | 'provider'>) => account.email ?? (isOwnAccount(account) ? `${ACCOUNT_PROVIDERS[account.provider].product} on this computer` : 'New account');
/** The accounts of each provider that has any, in the order the providers are listed, with the provider's words. */
export const accountsByProvider = (accounts: AgentAccount[]) =>
  AccountProvider.options.map((provider) => ({ provider, ...ACCOUNT_PROVIDERS[provider], accounts: accounts.filter((account) => account.provider === provider) })).filter((group) => group.accounts.length > 0);
export type AccountGroup = ReturnType<typeof accountsByProvider>[number];
/** A plan as its provider names it ("max", "Claude Ultra"), ready to show. */
export const planName = (plan: string) => plan.charAt(0).toUpperCase() + plan.slice(1).replaceAll('_', ' ');
const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
export function accountStatus(account: Pick<AgentAccount, 'state' | 'outUntil' | 'active'>): { label: string; tone: Tone } {
  if (account.state === 'signing_in') return { label: 'Signing in', tone: 'info' };
  if (account.state === 'signed_out') return { label: 'Signed out', tone: 'warning' };
  if (account.outUntil) return { label: `Out until ${clock(account.outUntil)}`, tone: 'warning' };
  return account.active ? { label: 'In use', tone: 'success' } : { label: 'Standing by', tone: 'neutral' };
}
/** A limit as "72% · resets Sat 10:00"; the reset is left out when the provider did not say. */
export const limitUsed = (limit: PlanLimit) =>
  `${Math.round(limit.percent)}%${limit.resetsAt ? ` · resets ${new Date(limit.resetsAt).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}` : ''}`;
/** Warning past 80%, danger at the limit: the thresholds of the spend meters. */
export const limitTone = (percent: number): Tone => (percent >= 100 ? 'danger' : percent >= 80 ? 'warning' : 'accent');

export const STATE_GROUPS: Array<{ id: StateMeta['group']; label: string }> = [
  { id: 'attention', label: 'Blocked or failed' },
  { id: 'active', label: 'In progress' },
  { id: 'review', label: 'In review' },
  { id: 'waiting', label: 'Waiting' },
  { id: 'backlog', label: 'Backlog' },
  { id: 'aside', label: 'Set aside' },
  { id: 'done', label: 'Done' },
];
/** A list of open work leaves these out until they are asked for: nothing more happens to them by itself, and nothing is asked of you. */
export const isShelved = (state: TaskState) => STATE_META[state].group === 'aside' || STATE_META[state].group === 'done';

const kebab = (s: string) => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
const colorVars = (c: ThemeColors) => Object.entries(c).map(([k, v]) => `  --co-${kebab(k)}: ${v};`);

/** tokens.css is generated from this (`pnpm --filter @craftops/design-tokens build`); a test keeps it in sync. */
export function toCss(): string {
  const scale = (prefix: string, values: Record<string, number>, unit = 'px') => Object.entries(values).map(([k, v]) => `  --co-${prefix}-${k}: ${v}${unit};`);
  return [
    '/* Generated from packages/design-tokens/src/index.ts — do not edit. */',
    ':root {',
    '  color-scheme: dark;',
    ...colorVars(dark),
    ...scale('space', space),
    ...scale('radius', radius),
    ...scale('text', fontSize),
    ...scale('layout', Object.fromEntries(Object.entries(layout).map(([k, v]) => [kebab(k), v]))),
    `  --co-font-sans: ${fontFamily.sans};`,
    `  --co-font-mono: ${fontFamily.mono};`,
    `  --co-motion-fast: ${motion.fast}ms;`,
    `  --co-motion-base: ${motion.base}ms;`,
    `  --co-motion-slow: ${motion.slow}ms;`,
    `  --co-ease: ${motion.easing};`,
    '}',
    ':root[data-theme="light"] {',
    '  color-scheme: light;',
    ...colorVars(light),
    '}',
    '@media (prefers-color-scheme: light) {',
    '  :root:not([data-theme="dark"]) {',
    '    color-scheme: light;',
    ...colorVars(light).map((l) => `  ${l}`),
    '  }',
    '}',
    '@media (prefers-reduced-motion: reduce) {',
    '  :root { --co-motion-fast: 0ms; --co-motion-base: 0ms; --co-motion-slow: 0ms; }',
    '}',
    '',
  ].join('\n');
}
