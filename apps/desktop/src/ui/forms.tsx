import { Checkbox as BaseCheckbox } from '@base-ui/react/checkbox';
import { Field } from '@base-ui/react/field';
import { Switch as BaseSwitch } from '@base-ui/react/switch';
import { Check, Minus, Search } from 'lucide-react';
import type { ComponentProps, ReactNode, Ref } from 'react';
import { cn } from './base';

// `faint` is the only neutral that reaches 3:1 on bg and raised in both themes, which a control boundary needs
const CONTROL = 'w-full rounded-md border border-faint bg-raised px-2 text-fg placeholder:text-muted hover:border-muted data-[invalid]:border-danger disabled:cursor-not-allowed disabled:opacity-55';

interface FieldShellProps {
  /** always visible; a placeholder is never the label */
  label: string;
  description?: ReactNode;
  /** shown below the field; marks it invalid */
  error?: string | null;
  className?: string;
}

function FieldShell({ label, description, error, className, children }: FieldShellProps & { children: ReactNode }) {
  return (
    <Field.Root invalid={!!error} className={cn('flex min-w-0 flex-col gap-1', className)}>
      <Field.Label className="text-sm font-medium text-muted">{label}</Field.Label>
      {children}
      {description && <Field.Description className="text-sm text-muted">{description}</Field.Description>}
      <Field.Error match={!!error} className="text-sm text-danger">
        {error}
      </Field.Error>
    </Field.Root>
  );
}

type ControlProps = Omit<ComponentProps<typeof Field.Control>, 'className' | 'onChange' | 'value'> & { value: string; onChange: (value: string) => void; mono?: boolean };

/** `narrow` caps the input, not its description: short values (numbers) should not get a full-width box. */
export function TextField({ label, description, error, className, value, onChange, mono, narrow, ...rest }: FieldShellProps & ControlProps & { narrow?: boolean }) {
  return (
    <FieldShell label={label} description={description} error={error} className={className}>
      <Field.Control {...rest} value={value} onValueChange={onChange} className={cn(CONTROL, 'h-7', mono && 'font-mono', narrow && 'max-w-40')} />
    </FieldShell>
  );
}

export function TextArea({ label, description, error, className, value, onChange, mono, rows = 6, ...rest }: FieldShellProps & ControlProps & { rows?: number }) {
  return (
    <FieldShell label={label} description={description} error={error} className={className}>
      <Field.Control {...rest} render={<textarea rows={rows} spellCheck={false} />} value={value} onValueChange={onChange} className={cn(CONTROL, 'min-h-0 flex-1 resize-none py-1.5 leading-relaxed', mono && 'font-mono text-sm')} />
    </FieldShell>
  );
}

/**
 * One-line filter box for toolbars. A search icon names it by default; `visibleLabel` prints the label inside the box
 * instead, for filters that are not a plain search. The placeholder is only ever a hint.
 */
export function SearchInput({ label, value, onChange, inputRef, className, placeholder, visibleLabel }: { label: string; value: string; onChange: (value: string) => void; inputRef?: Ref<HTMLInputElement>; className?: string; placeholder?: string; visibleLabel?: boolean }) {
  return (
    <label className={cn(CONTROL, 'flex h-7 cursor-text items-center gap-1.5 focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-ring', className)}>
      {visibleLabel ? <span className="shrink-0 text-muted">{label}</span> : <Search size={14} aria-hidden className="shrink-0 text-muted" />}
      <input ref={inputRef} type="search" aria-label={label} placeholder={placeholder ?? (visibleLabel ? undefined : label)} value={value} onChange={(e) => onChange(e.target.value)} className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted" />
    </label>
  );
}

export function Switch({ label, checked, onChange, disabled, hideLabel }: { label: string; checked: boolean; onChange: (checked: boolean) => void; disabled?: boolean; hideLabel?: boolean }) {
  const control = (
    <BaseSwitch.Root
      checked={checked}
      onCheckedChange={onChange}
      disabled={disabled}
      aria-label={hideLabel ? label : undefined}
      className="flex h-4 w-7 shrink-0 items-center rounded-full bg-faint p-0.5 transition-colors duration-100 data-[checked]:bg-accent data-[disabled]:cursor-not-allowed data-[disabled]:opacity-55"
    >
      <BaseSwitch.Thumb className="size-3 rounded-full bg-bg transition-transform duration-100 data-[checked]:translate-x-3" />
    </BaseSwitch.Root>
  );
  return hideLabel ? (
    control
  ) : (
    <label className="inline-flex cursor-pointer items-center gap-2">
      {control}
      {label}
    </label>
  );
}

export function Checkbox({
  label,
  checked,
  indeterminate,
  onChange,
  hideLabel,
  tabIndex,
}: {
  label: string;
  checked: boolean;
  indeterminate?: boolean;
  onChange: (checked: boolean) => void;
  hideLabel?: boolean;
  tabIndex?: number;
}) {
  const control = (
    <BaseCheckbox.Root
      checked={checked}
      indeterminate={indeterminate}
      onCheckedChange={onChange}
      aria-label={hideLabel ? label : undefined}
      // an explicit `tabIndex={undefined}` would remove the component's own default and take it out of the tab order
      {...(tabIndex !== undefined && { tabIndex })}
      className="flex size-3.5 shrink-0 items-center justify-center rounded-sm border border-faint bg-raised data-[checked]:border-accent data-[checked]:bg-accent data-[indeterminate]:border-accent data-[indeterminate]:bg-accent"
    >
      <BaseCheckbox.Indicator className="text-on-accent">{indeterminate ? <Minus size={10} strokeWidth={3} aria-hidden /> : <Check size={10} strokeWidth={3} aria-hidden />}</BaseCheckbox.Indicator>
    </BaseCheckbox.Root>
  );
  return hideLabel ? (
    control
  ) : (
    <label className="inline-flex cursor-pointer items-center gap-2">
      {control}
      {label}
    </label>
  );
}
