import type { AgentRole } from '@craftops/contracts';

export const ROLE_LABELS: Record<AgentRole, string> = { triage: 'Triage agent', implement: 'Implementation agent', review: 'Review agent', validate: 'Validation', plan: 'Roadmap agent' };

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "<1m", "12m", "1h 05m" — for how long a run has been going. */
export function formatElapsed(ms: number): string {
  if (ms < MINUTE) return '<1m';
  const minutes = Math.floor(ms / MINUTE);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

/** "now", "5m ago", "3h ago", "2d ago", then the date. */
export function timeAgo(iso: string, now: number): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return '';
  const diff = now - then;
  if (diff < MINUTE) return 'now';
  if (diff < HOUR) return `${Math.floor(diff / MINUTE)}m ago`;
  if (diff < DAY) return `${Math.floor(diff / HOUR)}h ago`;
  if (diff < 7 * DAY) return `${Math.floor(diff / DAY)}d ago`;
  return new Date(then).toLocaleDateString();
}

/** Clock time for today, date and time for anything older. */
export function formatSyncTime(at: number, now: number): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return date.toDateString() === new Date(now).toDateString() ? time : `${date.toLocaleDateString()} ${time}`;
}

export const formatBytes = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
export const formatUsd = (value: number) => `$${value.toFixed(2)}`;
export const shortSha = (sha: string) => sha.slice(0, 7);

/** Share of a limit as a whole percent; null when there is no limit to compare against. */
export const percentOf = (spent: number, limit: number) => (limit > 0 ? Math.round((spent / limit) * 100) : null);
