import { Button as BaseButton } from '@base-ui/react/button';
import { Tooltip as BaseTooltip } from '@base-ui/react/tooltip';
import type { TaskState, TaskWait } from '@craftops/contracts';
import { statusMeta, type StateIcon as StateIconName, type Tone } from '@craftops/design-tokens';
import {
  Archive,
  Ban,
  Circle,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleMinus,
  CircleX,
  Clock,
  CopyMinus,
  FlaskConical,
  GitPullRequestArrow,
  GitPullRequestDraft,
  Hourglass,
  Link,
  Loader,
  Lock,
  type LucideIcon,
  MessageCircleQuestion,
  MessageSquareWarning,
  OctagonAlert,
  Pause,
  PencilLine,
  ScanEye,
} from 'lucide-react';
import { memo, type ComponentProps, type ReactElement, type ReactNode } from 'react';
import { platform } from '../platform';

export const cn = (...parts: Array<string | false | null | undefined>) => parts.filter(Boolean).join(' ');

export const TONE_TEXT: Record<Tone, string> = {
  neutral: 'text-muted',
  accent: 'text-accent-text',
  success: 'text-success',
  warning: 'text-warning',
  danger: 'text-danger',
  info: 'text-info',
};
export const TONE_BG: Record<Tone, string> = {
  neutral: 'bg-raised',
  accent: 'bg-accent-subtle',
  success: 'bg-success-subtle',
  warning: 'bg-warning-subtle',
  danger: 'bg-danger-subtle',
  info: 'bg-info-subtle',
};

/** Shared surface for every floating layer (menus, popovers, tooltips, dialogs, palette). */
export const FLOAT = 'float-in lit inset-shadow-edge rounded-lg bg-surface text-fg shadow-float outline-none';

/* ───────────── Tooltip ───────────── */

export const TooltipProvider = BaseTooltip.Provider;

export function Tooltip({ label, children, side = 'bottom' }: { label: ReactNode; children: ReactElement<Record<string, unknown>>; side?: 'top' | 'bottom' | 'left' | 'right' }) {
  if (!label) return children;
  return (
    <BaseTooltip.Root>
      <BaseTooltip.Trigger render={children} />
      <BaseTooltip.Portal>
        <BaseTooltip.Positioner side={side} sideOffset={6} className="z-50">
          <BaseTooltip.Popup className={cn(FLOAT, 'flex max-w-72 items-center gap-2 rounded-md px-2 py-1 text-sm')}>{label}</BaseTooltip.Popup>
        </BaseTooltip.Positioner>
      </BaseTooltip.Portal>
    </BaseTooltip.Root>
  );
}

/* ───────────── Kbd ───────────── */

/** `mod` renders as ⌘ on macOS and Ctrl elsewhere; `shift` follows the same platform convention. */
export const keyLabel = (key: string) => (key === 'mod' ? (platform.isMac ? '⌘' : 'Ctrl') : key === 'shift' ? (platform.isMac ? '⇧' : 'Shift') : key);

export function Kbd({ keys }: { keys: string }) {
  return (
    <span className="inline-flex gap-0.5">
      {keys.split(' ').map((k, i) => (
        <kbd key={i} className="min-w-4 rounded-sm border border-line bg-raised px-1 text-center font-sans text-xs text-muted">
          {keyLabel(k)}
        </kbd>
      ))}
    </span>
  );
}

/* ───────────── Button ───────────── */

const VARIANT = {
  primary: 'gloss bg-accent text-on-accent hover:opacity-90',
  secondary: 'border border-line bg-raised text-fg hover:border-line-strong hover:bg-active',
  ghost: 'text-muted hover:bg-raised hover:text-fg data-[popup-open]:bg-raised data-[popup-open]:text-fg',
  // hover stays on the danger tint: danger text on the active surface is just under 4.5:1 in the light theme
  danger: 'border border-line bg-raised text-danger hover:border-line-strong hover:bg-danger-subtle',
  // filled danger only inside a confirmation
  'danger-fill': 'bg-danger text-bg hover:opacity-90',
} as const;

export interface ButtonProps extends Omit<ComponentProps<typeof BaseButton>, 'className'> {
  variant?: keyof typeof VARIANT;
  /** md (32px) is for the primary action of a view */
  size?: 'sm' | 'md';
  /** the request is in flight: shows progress and ignores clicks */
  pending?: boolean;
  /** why the control cannot be used right now; shown as a tooltip and read by screen readers */
  disabledReason?: string | null;
  icon?: ReactNode;
  className?: string;
}

export function Button({ variant = 'secondary', size = 'sm', pending, disabledReason, disabled, icon, className, children, ...rest }: ButtonProps) {
  const blocked = disabled || pending || !!disabledReason;
  const button = (
    <BaseButton
      type="button"
      {...rest}
      disabled={blocked}
      focusableWhenDisabled
      aria-busy={pending || undefined}
      className={cn(
        'inline-flex shrink-0 select-none items-center justify-center gap-1.5 whitespace-nowrap rounded-md px-2.5 font-medium transition duration-100',
        size === 'md' ? 'h-8' : 'h-7',
        VARIANT[variant],
        // important: the fill variants change opacity on hover, which must not brighten a disabled button; only a usable one gives under the press
        blocked ? 'opacity-55!' : 'active:scale-[0.97]',
        className,
      )}
    >
      {pending ? <Loader size={14} className="animate-spin" aria-hidden /> : icon}
      {children}
      {disabledReason && <span className="sr-only"> — {disabledReason}</span>}
    </BaseButton>
  );
  return disabledReason ? <Tooltip label={disabledReason}>{button}</Tooltip> : button;
}

export interface IconButtonProps extends Omit<ButtonProps, 'children' | 'icon' | 'aria-label'> {
  /** accessible name, also the tooltip */
  label: string;
  /** shortcut hint shown in the tooltip */
  keys?: string;
  /** optional only so it can be a `render` target that receives its children later */
  children?: ReactNode;
}

export function IconButton({ label, keys, disabledReason, variant = 'ghost', className, children, ...rest }: IconButtonProps) {
  return (
    <Tooltip
      label={
        disabledReason ?? (
          <>
            {label}
            {keys && <Kbd keys={keys} />}
          </>
        )
      }
    >
      {/* the reason is already the tooltip here, so Button must not wrap a second one */}
      <Button {...rest} variant={variant} aria-label={disabledReason ? `${label} — ${disabledReason}` : label} disabled={rest.disabled || !!disabledReason} className={cn('w-7 px-0!', className)}>
        {children}
      </Button>
    </Tooltip>
  );
}

/* ───────────── Badges ───────────── */

export function Badge({ tone = 'neutral', children, className }: { tone?: Tone; children: ReactNode; className?: string }) {
  return <span className={cn('inline-flex h-5 shrink-0 items-center gap-1 whitespace-nowrap rounded-sm px-1.5 text-xs font-medium', TONE_BG[tone], TONE_TEXT[tone], className)}>{children}</span>;
}

/** Count next to a nav item or tab; reads as part of the label. */
export function Count({ value, tone = 'neutral', className }: { value: number; tone?: Tone; className?: string }) {
  return value > 0 ? <Badge tone={tone} className={cn('min-w-5 justify-center px-1', className)}>{value}</Badge> : null;
}

const STATE_ICONS: Record<StateIconName, LucideIcon> = {
  'circle-dashed': CircleDashed,
  'circle-dot': CircleDot,
  circle: Circle,
  loader: Loader,
  'flask-conical': FlaskConical,
  'scan-eye': ScanEye,
  'pencil-line': PencilLine,
  'git-pull-request-draft': GitPullRequestDraft,
  clock: Clock,
  'git-pull-request-arrow': GitPullRequestArrow,
  'message-square-warning': MessageSquareWarning,
  'circle-check': CircleCheck,
  link: Link,
  lock: Lock,
  pause: Pause,
  hourglass: Hourglass,
  'octagon-alert': OctagonAlert,
  'circle-x': CircleX,
  ban: Ban,
  'copy-minus': CopyMinus,
  archive: Archive,
  'message-circle-question': MessageCircleQuestion,
  'circle-minus': CircleMinus,
};

export const StateIcon = memo(function StateIcon({ state, wait, plan, size = 14 }: { state: TaskState; wait?: TaskWait; plan?: boolean; size?: number }) {
  const meta = statusMeta(state, wait, plan);
  const Icon = STATE_ICONS[meta.icon];
  // the only looping motion in the app: an agent is working right now
  return <Icon size={size} aria-hidden className={cn('shrink-0', TONE_TEXT[meta.tone], meta.icon === 'loader' && 'animate-spin')} />;
});

/** Status is always icon + label. `tinted` adds the subtle tone background used on dense boards. */
export const StatusBadge = memo(function StatusBadge({ state, wait, plan, tinted, className }: { state: TaskState; wait?: TaskWait; plan?: boolean; tinted?: boolean; className?: string }) {
  const meta = statusMeta(state, wait, plan);
  return (
    <span title={meta.description} className={cn('inline-flex min-w-0 items-center gap-1.5', tinted && cn('h-5 rounded-sm px-1.5 text-xs', TONE_BG[meta.tone]), className)}>
      <StateIcon state={state} wait={wait} plan={plan} />
      <span className="truncate">{meta.label}</span>
    </span>
  );
});
