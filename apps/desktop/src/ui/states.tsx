import type { Tone } from '@craftops/design-tokens';
import { RefreshCw } from 'lucide-react';
import { memo, type ReactNode } from 'react';
import { formatDateTime, formatDuration, formatMoney, formatRelative, formatTokens, useNow } from '../lib/format';
import { Button, cn, TONE_BG, TONE_TEXT } from './base';

/** Persistent, calm, full-width status strip (demo mode, offline, paused). `quiet` is for text that never changes: it is not announced. */
export function Strip({ tone, icon, children, action, quiet }: { tone: Tone; icon: ReactNode; children: ReactNode; action?: ReactNode; quiet?: boolean }) {
  return (
    <div role={quiet ? undefined : 'status'} className={cn('flex min-h-8 shrink-0 animate-in items-center gap-2 border-b border-line px-4 py-1', TONE_BG[tone])}>
      <span className={cn('shrink-0', TONE_TEXT[tone])}>{icon}</span>
      <span className="min-w-0 flex-1">{children}</span>
      {action}
    </div>
  );
}

/** One line of explanation plus at most one action. */
export function EmptyState({ title, action }: { title: string; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-start gap-2 px-4 py-6 text-muted">
      <p>{title}</p>
      {action}
    </div>
  );
}

/** The real error message plus Retry. */
export function ErrorState({ error, onRetry }: { error: string; onRetry?: () => void }) {
  return (
    <div role="alert" className="flex flex-col items-start gap-2 px-4 py-6">
      <p className="text-danger">{error}</p>
      {onRetry && (
        <Button icon={<RefreshCw size={14} aria-hidden />} onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
}

const SKELETON_WIDTHS = ['w-2/5', 'w-3/5', 'w-1/2', 'w-1/3', 'w-2/3'];

export function SkeletonRows({ rows = 6 }: { rows?: number }) {
  return (
    <div aria-busy="true" aria-label="Loading" className="px-4">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex h-8 items-center gap-3 border-b border-line">
          <div className="size-3.5 animate-pulse rounded-full bg-raised" />
          <div className={cn('h-2.5 animate-pulse rounded-sm bg-raised', SKELETON_WIDTHS[i % SKELETON_WIDTHS.length])} />
        </div>
      ))}
    </div>
  );
}

export interface QueryLike<T> {
  data: T | undefined;
  error: string | null;
  loading: boolean;
  reload: () => void;
}

/** The three list states in one place: skeleton while loading, real error + Retry, one-line empty. */
export function DataState<T>({ query, empty, isEmpty, rows, children }: { query: QueryLike<T>; empty?: ReactNode; isEmpty?: (data: T) => boolean; rows?: number; children: (data: T) => ReactNode }) {
  if (query.data === undefined) return query.error ? <ErrorState error={query.error} onRetry={query.reload} /> : <SkeletonRows rows={rows} />;
  return (
    <>
      {/* a failed refresh keeps the last good data visible and says so */}
      {query.error && <ErrorState error={query.error} onRetry={query.reload} />}
      {isEmpty?.(query.data) ? empty : children(query.data)}
    </>
  );
}

/** Inline result of an action, announced politely. Errors always render here, next to the control. */
export function ActionError({ error, className }: { error: string | null; className?: string }) {
  return (
    <span aria-live="polite" className={cn('text-danger', className)}>
      {error}
    </span>
  );
}

/* ───────────── formatters ───────────── */

/** `estimated` marks a cost derived from a price table rather than reported by the provider. */
export function Money({ value, estimated }: { value: number; estimated?: boolean }) {
  return (
    <span title={estimated ? 'Includes estimated cost (derived from a price table)' : undefined}>
      {estimated && (
        <>
          <span aria-hidden>~</span>
          <span className="sr-only">approximately </span>
        </>
      )}
      {formatMoney(value)}
    </span>
  );
}

export function Tokens({ value }: { value: number }) {
  return <span title={`${value.toLocaleString()} tokens`}>{formatTokens(value)}</span>;
}

export const RelativeTime = memo(function RelativeTime({ iso }: { iso: string | null }) {
  const now = useNow();
  return iso ? <time dateTime={iso} title={formatDateTime(iso)}>{formatRelative(iso, now)}</time> : <span>—</span>;
});

/** Live elapsed time, ticking each second. */
export const Elapsed = memo(function Elapsed({ since, until }: { since: string; until?: string | null }) {
  const now = useNow(1000);
  return <span>{formatDuration((until ? new Date(until).getTime() : now) - new Date(since).getTime())}</span>;
});

/** Thin budget bar with a text value; warning past 80%, danger at the limit. */
export function Meter({ label, value, max, text, budget = true }: { label: string; value: number; max: number; text?: string; budget?: boolean }) {
  const fraction = max > 0 ? Math.min(1, value / max) : 0;
  return (
    <div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={max} aria-valuenow={Math.min(value, max)} aria-valuetext={text ?? `${formatMoney(value)} of ${formatMoney(max)}`} className="h-1 w-full overflow-hidden rounded-full bg-raised">
      <div className={cn('h-full rounded-full transition-[width,background-color] duration-(--co-motion-slow)', budget && fraction >= 1 ? 'bg-danger' : budget && fraction >= 0.8 ? 'bg-warning' : 'bg-accent')} style={{ width: `${fraction * 100}%` }} />
    </div>
  );
}
