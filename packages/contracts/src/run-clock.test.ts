import { afterEach, expect, it, vi } from 'vitest';
import { RunClock } from './run-clock';

afterEach(() => vi.useRealTimers());

it('shares queue credit across account switches and both deadlines', () => {
  vi.useFakeTimers();
  const clock = new RunClock(90_000);
  const expire = vi.fn();
  const watchdog = vi.fn();
  const clear = clock.after(90_000, expire);
  clock.after(105_000, watchdog);
  vi.advanceTimersByTime(30_000);
  clock.enterQueue();
  vi.advanceTimersByTime(20_000);
  clock.leaveQueue();
  clear();
  clock.after(60_000, expire);
  clock.enterQueue();
  vi.advanceTimersByTime(30_000);
  clock.leaveQueue();
  expect(clock.queueMs).toBe(50_000);
  vi.advanceTimersByTime(59_999);
  expect(expire).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(expire).toHaveBeenCalledTimes(1);
  expect(watchdog).not.toHaveBeenCalled();
  vi.advanceTimersByTime(15_000);
  expect(watchdog).toHaveBeenCalledTimes(1);
});

it('limits credit across repeated waits to one hour for a 90 minute run', () => {
  vi.useFakeTimers();
  const minute = 60_000;
  const clock = new RunClock(90 * minute);
  const expire = vi.fn();
  clock.after(90 * minute, expire);
  for (let i = 0; i < 3; i++) {
    clock.enterQueue();
    vi.advanceTimersByTime(25 * minute);
    clock.leaveQueue();
  }
  expect(clock.queueMs).toBe(75 * minute);
  vi.advanceTimersByTime(75 * minute - 1);
  expect(expire).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(expire).toHaveBeenCalledTimes(1);
});
