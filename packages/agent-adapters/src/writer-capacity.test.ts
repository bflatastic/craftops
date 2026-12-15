import { afterEach, expect, it, vi } from 'vitest';
import { buildSlot, writerCapacity } from './build-gate';

const host = vi.hoisted(() => ({ idle: 0, user: 0, gb: 64 }));
vi.mock('node:os', async (original) => ({
  ...await original<typeof import('node:os')>(),
  availableParallelism: () => 32,
  freemem: () => host.gb * 1024 ** 3,
  cpus: () => [{ times: { idle: host.idle, user: host.user, nice: 0, sys: 0, irq: 0 } }],
}));

afterEach(() => vi.useRealTimers());

it('lends up to two extra writer slots only during sustained headroom and resets on a queue or pressure', async () => {
  vi.useFakeTimers();
  function sample(seconds: number, busy = 0.35) {
    host.idle += seconds * (1 - busy);
    host.user += seconds * busy;
    vi.advanceTimersByTime(seconds * 1000);
    return writerCapacity(6).extraWriters;
  }
  expect(sample(0)).toBe(0);
  expect(sample(59)).toBe(0);
  expect(sample(1)).toBe(1);
  expect(sample(180)).toBe(2);
  const signal = new AbortController().signal;
  const release = await buildSlot(1, signal);
  const queued = buildSlot(1, signal);
  release();
  (await queued)();
  expect(sample(5)).toBe(0);
  expect(sample(60)).toBe(1);
  expect(sample(5, 0.8)).toBe(0);
  expect(sample(10)).toBe(0);
  expect(sample(60)).toBe(1);
  host.gb = 10;
  expect(sample(5)).toBe(0);
});
