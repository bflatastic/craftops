import { useSyncExternalStore } from 'react';

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const timeOfDay = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });

export const formatMoney = (n: number) => (n > 0 && n < 0.01 ? '<$0.01' : usd.format(n));
export const formatTokens = (n: number) => compact.format(n);
export const formatClock = (ms: number) => timeOfDay.format(ms);
export const formatDateTime = (iso: string) => dateTime.format(new Date(iso));
export const formatPercent = (fraction: number) => `${Math.round(fraction * 100)}%`;
export const formatBytes = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
export const shortSha = (sha: string | null) => (sha ? sha.slice(0, 7) : '—');

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${String(m % 60).padStart(2, '0')}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

export function formatRelative(iso: string, now: number): string {
  const then = new Date(iso).getTime();
  const s = Math.floor((now - then) / 1000);
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.max(1, Math.floor(s / 60))}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 30 * 86_400) return `${Math.floor(s / 86_400)}d ago`;
  return shortDate.format(then);
}

/** Compact age without "ago", for table columns. */
export const formatAge = (iso: string, now: number) => formatRelative(iso, now).replace(' ago', '');

/* One shared 1s timer for every live clock on screen; components pick their own granularity. */
const tickers = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;
const subscribeTick = (cb: () => void) => {
  tickers.add(cb);
  timer ??= setInterval(() => tickers.forEach((t) => t()), 1000);
  return () => {
    tickers.delete(cb);
    if (!tickers.size && timer) {
      clearInterval(timer);
      timer = null;
    }
  };
};

/** Current time, re-rendering the caller at most once per `stepMs`. */
export function useNow(stepMs = 30_000): number {
  return useSyncExternalStore(subscribeTick, () => Math.floor(Date.now() / stepMs) * stepMs);
}
