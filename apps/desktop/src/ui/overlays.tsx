import { ContextMenu as BaseContextMenu } from '@base-ui/react/context-menu';
import { Menu as BaseMenu } from '@base-ui/react/menu';
import { Popover as BasePopover } from '@base-ui/react/popover';
import { Select as BaseSelect } from '@base-ui/react/select';
import { Tabs as BaseTabs } from '@base-ui/react/tabs';
import { Check, ChevronDown } from 'lucide-react';
import type { ReactElement, ReactNode } from 'react';
import { cn, FLOAT, Kbd } from './base';

/* ───────────── Menu + ContextMenu (one item model, one renderer) ───────────── */

export type MenuItemDef =
  | 'separator'
  | {
      id: string;
      label: string;
      icon?: ReactNode;
      onSelect: () => void;
      disabled?: boolean;
      /** why the item is disabled; shown once at the top of the menu and read with the item */
      reason?: string | null;
      danger?: boolean;
      keys?: string;
      /** radio-style mark for single-choice menus */
      checked?: boolean;
    };

const ITEM = 'focus-inset flex h-7 cursor-pointer select-none items-center gap-2 rounded-sm px-2 outline-none data-[highlighted]:bg-active data-[disabled]:cursor-not-allowed data-[disabled]:opacity-55';
const POPUP = cn(FLOAT, 'min-w-44 p-1');

// ContextMenu re-exports the Menu parts, so the same items render in both
function renderItems(items: MenuItemDef[]) {
  const reason = items.find((item) => item !== 'separator' && item.disabled && item.reason);
  return (
    <>
      {reason && reason !== 'separator' && <div className="max-w-64 px-2 py-1 text-sm text-muted">{reason.reason}</div>}
      {items.map((item, i) =>
        item === 'separator' ? (
          <BaseMenu.Separator key={i} className="mx-1 my-1 h-px bg-line" />
        ) : (
          // danger text on the active surface falls just under 4.5:1 in the light theme, so those items highlight on their own tint
          <BaseMenu.Item key={item.id} disabled={item.disabled} aria-description={(item.disabled && item.reason) || undefined} onClick={item.onSelect} className={cn(ITEM, item.danger && 'text-danger data-[highlighted]:bg-danger-subtle!')}>
            {item.icon}
            <span className="flex-1 truncate">{item.label}</span>
            {item.checked && <Check size={14} aria-label="selected" />}
            {item.keys && <Kbd keys={item.keys} />}
          </BaseMenu.Item>
        ),
      )}
    </>
  );
}

export function Menu({ trigger, items, align = 'start' }: { trigger: ReactElement<Record<string, unknown>>; items: MenuItemDef[]; align?: 'start' | 'end' }) {
  return (
    <BaseMenu.Root>
      <BaseMenu.Trigger render={trigger} />
      <BaseMenu.Portal>
        <BaseMenu.Positioner align={align} sideOffset={4} className="z-40">
          <BaseMenu.Popup className={POPUP}>{renderItems(items)}</BaseMenu.Popup>
        </BaseMenu.Positioner>
      </BaseMenu.Portal>
    </BaseMenu.Root>
  );
}

/** Right-click (or the context-menu key) anywhere inside `children`. `items` is read when the menu opens. */
export function ContextMenu({ items, children, className }: { items: MenuItemDef[]; children: ReactNode; className?: string }) {
  return (
    <BaseContextMenu.Root>
      <BaseContextMenu.Trigger className={className}>{children}</BaseContextMenu.Trigger>
      <BaseContextMenu.Portal>
        <BaseContextMenu.Positioner className="z-40">
          <BaseContextMenu.Popup className={POPUP}>{items.length ? renderItems(items) : <div className="px-2 py-1 text-muted">No actions available</div>}</BaseContextMenu.Popup>
        </BaseContextMenu.Positioner>
      </BaseContextMenu.Portal>
    </BaseContextMenu.Root>
  );
}

/* ───────────── Popover ───────────── */

export function Popover({
  trigger,
  children,
  align = 'start',
  open,
  onOpenChange,
  className,
}: {
  trigger: ReactElement<Record<string, unknown>>;
  children: ReactNode;
  align?: 'start' | 'center' | 'end';
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
}) {
  return (
    <BasePopover.Root open={open} onOpenChange={onOpenChange}>
      <BasePopover.Trigger render={trigger} />
      <BasePopover.Portal>
        <BasePopover.Positioner align={align} sideOffset={4} className="z-40">
          <BasePopover.Popup className={cn(FLOAT, 'p-3', className)}>{children}</BasePopover.Popup>
        </BasePopover.Positioner>
      </BasePopover.Portal>
    </BasePopover.Root>
  );
}

/* ───────────── Select ───────────── */

export interface SelectOption<V extends string = string> {
  value: V;
  label: string;
}

/**
 * The label is always visible: above the trigger by default, or inside it ("Repo: all") with `inline` for filter bars.
 * `inTable` drops the visible label because the column header already is one; the accessible name stays.
 */
export function Select<V extends string>({
  label,
  value,
  onChange,
  options,
  inline,
  inTable,
  disabled,
  className,
}: {
  label: string;
  value: V;
  onChange: (value: V) => void;
  options: ReadonlyArray<SelectOption<V>>;
  inline?: boolean;
  inTable?: boolean;
  disabled?: boolean;
  className?: string;
}) {
  const compact = inline || inTable;
  const trigger = (
    <BaseSelect.Trigger
      aria-label={label}
      className={cn(
        'inline-flex min-w-0 select-none items-center gap-1.5 rounded-md border border-line bg-raised px-2 hover:border-line-strong data-[disabled]:cursor-not-allowed data-[disabled]:opacity-55 data-[popup-open]:border-line-strong',
        !compact && 'w-full justify-between',
        inTable ? 'h-6 w-full justify-between' : 'h-7',
        compact && className,
      )}
    >
      {inline && <span className="text-muted">{label}</span>}
      <BaseSelect.Value className="truncate" />
      <BaseSelect.Icon className="text-faint">
        <ChevronDown size={14} aria-hidden />
      </BaseSelect.Icon>
    </BaseSelect.Trigger>
  );
  return (
    <BaseSelect.Root items={options} value={value} onValueChange={(v) => v !== null && onChange(v as V)} disabled={disabled}>
      {compact ? (
        trigger
      ) : (
        <div className={cn('flex flex-col gap-1', className)}>
          <BaseSelect.Label className="text-sm font-medium text-muted">{label}</BaseSelect.Label>
          {trigger}
        </div>
      )}
      <BaseSelect.Portal>
        <BaseSelect.Positioner alignItemWithTrigger={false} sideOffset={4} className="z-50">
          <BaseSelect.Popup className={cn(FLOAT, 'max-h-80 min-w-(--anchor-width) overflow-y-auto p-1')}>
            <BaseSelect.List>
              {options.map((o) => (
                <BaseSelect.Item key={o.value} value={o.value} className={ITEM}>
                  <BaseSelect.ItemText className="flex-1 truncate">{o.label}</BaseSelect.ItemText>
                  <BaseSelect.ItemIndicator>
                    <Check size={14} aria-hidden />
                  </BaseSelect.ItemIndicator>
                </BaseSelect.Item>
              ))}
            </BaseSelect.List>
          </BaseSelect.Popup>
        </BaseSelect.Positioner>
      </BaseSelect.Portal>
    </BaseSelect.Root>
  );
}

/* ───────────── Tabs ───────────── */

export interface TabDef<V extends string = string> {
  id: V;
  label: string;
  count?: number;
}

/** Underline tabs. Panels are rendered by the caller with `TabPanel`; an unselected panel is not mounted. */
export function Tabs<V extends string>({ tabs, value, onChange, children, className }: { tabs: ReadonlyArray<TabDef<V>>; value: V; onChange: (value: V) => void; children: ReactNode; className?: string }) {
  return (
    <BaseTabs.Root value={value} onValueChange={(v) => onChange(v as V)} className={cn('flex min-h-0 flex-col', className)}>
      <BaseTabs.List className="relative flex shrink-0 gap-2.5 overflow-x-auto border-b border-line px-4">
        {tabs.map((t) => (
          <BaseTabs.Tab key={t.id} value={t.id} className="focus-inset flex h-9 shrink-0 select-none items-center gap-1 whitespace-nowrap font-medium text-muted hover:text-fg data-[active]:text-fg">
            {t.label}
            {/* plain number, not a pill: six tabs must fit the 420px detail pane */}
            {!!t.count && <span className="font-normal text-muted">{t.count}</span>}
          </BaseTabs.Tab>
        ))}
        <BaseTabs.Indicator className="absolute bottom-0 left-(--active-tab-left) h-0.5 w-(--active-tab-width) bg-accent transition-[left,width] duration-100" />
      </BaseTabs.List>
      {children}
    </BaseTabs.Root>
  );
}

export function TabPanel({ value, children, className }: { value: string; children: ReactNode; className?: string }) {
  return (
    <BaseTabs.Panel value={value} className={cn('focus-inset min-h-0 flex-1', className)}>
      {children}
    </BaseTabs.Panel>
  );
}
