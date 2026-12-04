import { useVirtualizer } from '@tanstack/react-virtual';
import { memo, useImperativeHandle, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode, type Ref } from 'react';
import { cn } from './base';

/** Scroll offsets survive unmounts (list → detail → back) keyed by `scrollKey`. */
const savedOffsets = new Map<string, number>();

const ROW_ROLE = { grid: 'row', listbox: 'option', list: 'listitem', log: undefined } as const;

export interface VirtualListHandle {
  scrollToIndex: (index: number) => void;
  scrollToEnd: () => void;
}

export interface VirtualListProps<T> {
  items: readonly T[];
  getKey: (item: T) => string;
  /** `active` is the keyboard cursor. Keep the returned element memoized. */
  renderRow: (item: T, index: number, active: boolean) => ReactNode;
  /** accessible name of the list */
  label: string;
  rowHeight?: number;
  role?: keyof typeof ROW_ROLE;
  /** sticky header row rendered inside the scroller (tables) */
  header?: ReactNode;
  scrollKey?: string;
  /** the list global j/k shortcuts drive when nothing else has focus */
  primary?: boolean;
  isSelected?: (item: T) => boolean;
  /** Enter on the active row */
  onOpen?: (item: T) => void;
  /** x or Space on the active row */
  onToggle?: (item: T, index: number, shiftKey: boolean) => void;
  onEndReached?: () => void;
  /** fires when the viewport reaches or leaves the end (log tailing) */
  onAtEndChange?: (atEnd: boolean) => void;
  handleRef?: Ref<VirtualListHandle>;
  /** CSS min-width of the content (e.g. `120ch`): rows share it and the list scrolls horizontally */
  contentWidth?: string;
  className?: string;
}

export function VirtualList<T>({ items, getKey, renderRow, label, rowHeight = 32, role = 'list', header, scrollKey, primary, isSelected, onOpen, onToggle, onEndReached, onAtEndChange, handleRef, contentWidth, className }: VirtualListProps<T>) {
  const scroller = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const [cursor, setCursor] = useState(-1);
  const active = Math.min(cursor, items.length - 1);
  const headerHeight = header ? rowHeight : 0;
  // a primary list always takes the cursor so global j/k can walk it, even when rows have nothing to open
  const interactive = !!(onOpen || onToggle || primary);

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => rowHeight,
    getItemKey: (i) => getKey(items[i]!),
    overscan: 10,
    scrollMargin: headerHeight,
    scrollPaddingStart: headerHeight,
    initialOffset: (scrollKey && savedOffsets.get(scrollKey)) || 0,
    // first paint (and non-layout environments) renders a screenful instead of nothing
    initialRect: { width: 800, height: 640 },
  });

  useImperativeHandle(handleRef, () => ({
    scrollToIndex: (index) => virtualizer.scrollToIndex(index, { align: 'start' }),
    scrollToEnd: () => {
      const el = scroller.current;
      if (el) el.scrollTop = el.scrollHeight;
    },
  }));

  const onScroll = () => {
    const el = scroller.current!;
    if (scrollKey) savedOffsets.set(scrollKey, el.scrollTop);
    const nowAtEnd = el.scrollHeight - el.scrollTop - el.clientHeight < rowHeight;
    if (nowAtEnd !== atEnd.current) {
      atEnd.current = nowAtEnd;
      onAtEndChange?.(nowAtEnd);
      if (nowAtEnd) onEndReached?.();
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.target !== e.currentTarget) return;
    const last = items.length - 1;
    const item = items[active];
    let next: number;
    switch (e.key) {
      case 'j':
      case 'ArrowDown':
        next = Math.min(last, active + 1);
        break;
      case 'k':
      case 'ArrowUp':
        next = Math.max(0, active - 1);
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = last;
        break;
      case 'Enter':
        if (item && onOpen) {
          e.preventDefault();
          onOpen(item);
        }
        return;
      case 'x':
      case ' ':
        if (item && onToggle) {
          e.preventDefault();
          onToggle(item, active, e.shiftKey);
        }
        return;
      default:
        return;
    }
    e.preventDefault();
    setCursor(next);
    virtualizer.scrollToIndex(next);
  };

  const listId = `vl-${scrollKey ?? label.replace(/\W+/g, '-')}`;
  const activeItem = items[active];
  const rowRole = ROW_ROLE[role];

  return (
    <div
      ref={scroller}
      role={role}
      aria-label={label}
      aria-rowcount={role === 'grid' ? items.length + (header ? 1 : 0) : undefined}
      aria-multiselectable={role === 'grid' && isSelected ? true : undefined}
      aria-activedescendant={interactive && activeItem ? `${listId}-${getKey(activeItem)}` : undefined}
      tabIndex={0}
      data-primary-list={primary || undefined}
      data-active-key={activeItem ? getKey(activeItem) : undefined}
      onScroll={onScroll}
      onKeyDown={interactive ? onKeyDown : undefined}
      onFocus={interactive ? (e) => e.target === e.currentTarget && cursor < 0 && setCursor(0) : undefined}
      className={cn('group/list relative min-h-0 flex-1 overflow-y-auto', contentWidth && 'overflow-x-auto', interactive ? 'outline-none' : 'focus-inset', className)}
    >
      {header && <div className="sticky top-0 z-10 bg-bg">{header}</div>}
      <div className="relative w-full" style={{ height: virtualizer.getTotalSize(), minWidth: contentWidth }}>
        {virtualizer.getVirtualItems().map((v) => {
          const item = items[v.index]!;
          return (
            <div
              key={v.key}
              id={`${listId}-${v.key}`}
              role={rowRole}
              aria-rowindex={role === 'grid' ? v.index + (header ? 2 : 1) : undefined}
              aria-selected={rowRole && isSelected ? isSelected(item) : undefined}
              data-row-key={v.key}
              data-active={v.index === active || undefined}
              onMouseDown={interactive ? () => setCursor(v.index) : undefined}
              className="absolute top-0 left-0 w-full outline-ring group-focus-visible/list:data-[active]:outline-2 group-focus-visible/list:data-[active]:-outline-offset-2"
              style={{ height: v.size, transform: `translateY(${v.start - headerHeight}px)` }}
            >
              {renderRow(item, v.index, v.index === active)}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/* ───────────── table on top of the list ───────────── */

export interface Column<T> {
  id: string;
  header: ReactNode;
  /** width / flex / responsive visibility classes shared by the header and every cell */
  className: string;
  cell: (row: T, selected: boolean) => ReactNode;
}

export const ROW = 'flex h-8 items-center gap-3 border-b border-line px-4';
/** selected / open rows: active surface with the accent inset on the leading edge */
export const ROW_SELECTED = 'bg-active shadow-[inset_2px_0_0_var(--co-accent)]';
const CELL = 'flex min-w-0 items-center gap-1.5 truncate';

interface TableRowProps<T> {
  row: T;
  index: number;
  columns: ReadonlyArray<Column<T>>;
  selected: boolean;
  highlighted: boolean;
  onClick?: (row: T, index: number, e: MouseEvent) => void;
}

function TableRowInner<T>({ row, index, columns, selected, highlighted, onClick }: TableRowProps<T>) {
  return (
    <div onClick={onClick && ((e) => onClick(row, index, e))} className={cn(ROW, onClick && 'cursor-pointer', highlighted ? ROW_SELECTED : 'hover:bg-raised group-focus-visible/list:[[data-active]>&]:bg-raised')}>
      {columns.map((c) => (
        <div key={c.id} role="gridcell" className={cn(CELL, c.className)}>
          {c.cell(row, selected)}
        </div>
      ))}
    </div>
  );
}
const TableRow = memo(TableRowInner) as typeof TableRowInner;

export interface VirtualTableProps<T> extends Omit<VirtualListProps<T>, 'items' | 'renderRow' | 'role' | 'header' | 'isSelected'> {
  rows: readonly T[];
  /** keep this array referentially stable so rows stay memoized */
  columns: ReadonlyArray<Column<T>>;
  /** multi-selection (checkbox column) */
  selected?: ReadonlySet<string>;
  /** the row whose detail is open */
  openKey?: string | null;
  onRowClick?: (row: T, index: number, e: MouseEvent) => void;
}

export function VirtualTable<T>({ rows, columns, selected, openKey, onRowClick, getKey, ...list }: VirtualTableProps<T>) {
  return (
    <VirtualList
      {...list}
      role="grid"
      items={rows}
      getKey={getKey}
      isSelected={selected && ((row) => selected.has(getKey(row)))}
      header={
        <div role="row" aria-rowindex={1} className={cn(ROW, 'text-sm font-medium text-muted')}>
          {columns.map((c) => (
            <div key={c.id} role="columnheader" className={cn(CELL, c.className)}>
              {c.header}
            </div>
          ))}
        </div>
      }
      renderRow={(row, index) => {
        const key = getKey(row);
        const isSel = selected?.has(key) ?? false;
        return <TableRow row={row} index={index} columns={columns} selected={isSel} highlighted={isSel || key === openKey} onClick={onRowClick} />;
      }}
    />
  );
}
