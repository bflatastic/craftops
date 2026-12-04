import { describe, expect, it } from 'vitest';

import { formatElapsed, formatUsd, percentOf, shortSha, timeAgo } from './format';

const NOW = Date.parse('2026-12-05T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();

describe('format', () => {
  it('formats elapsed run time', () => {
    expect(formatElapsed(20_000)).toBe('<1m');
    expect(formatElapsed(12 * 60_000)).toBe('12m');
    expect(formatElapsed(65 * 60_000)).toBe('1h 05m');
  });

  it('formats relative time', () => {
    expect(timeAgo(ago(5_000), NOW)).toBe('now');
    expect(timeAgo(ago(5 * 60_000), NOW)).toBe('5m ago');
    expect(timeAgo(ago(3 * 3_600_000), NOW)).toBe('3h ago');
    expect(timeAgo(ago(2 * 86_400_000), NOW)).toBe('2d ago');
    expect(timeAgo('not a date', NOW)).toBe('');
  });

  it('formats money, commits and limit shares', () => {
    expect(formatUsd(3.2)).toBe('$3.20');
    expect(shortSha('0123456789abcdef')).toBe('0123456');
    expect(percentOf(8.2, 10)).toBe(82);
    expect(percentOf(5, 0)).toBeNull();
  });
});
