// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { useEffect, type EffectCallback } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import { usePerformance } from './performance';

const usage = vi.fn();
vi.mock('expo-router', () => ({ useFocusEffect: (effect: EffectCallback) => useEffect(effect, [effect]) }));
vi.mock('./session', () => ({
  useRealtime: () => 'live',
  getActive: () => ({ client: { api: { usage } } }),
  errorMessage: (error: Error) => error.message,
}));

afterEach(() => {
  cleanup();
  usage.mockReset();
});

it('ignores a previous date range that arrived late and keeps results during a failed refresh', async () => {
  const prior = Promise.withResolvers<unknown>();
  const rows = [{ model: 'astra' }];
  usage.mockReturnValueOnce(prior.promise).mockResolvedValueOnce({ performance: rows }).mockRejectedValueOnce(new Error('Timed out'));
  const { result, rerender } = renderHook((days) => usePerformance(days), { initialProps: 30 });
  rerender(14);
  await waitFor(() => expect(result.current.data).toBe(rows));
  await act(async () => prior.resolve({ performance: [] }));
  expect(result.current.data).toBe(rows);
  await act(async () => { await result.current.refresh(); });
  expect(result.current).toMatchObject({ data: rows, error: 'Timed out' });
  expect(usage.mock.calls).toEqual([[30], [14], [14]]);
});

it('distinguishes an old server from a report that has no finished runs', async () => {
  usage.mockResolvedValueOnce({}).mockResolvedValueOnce({ performance: [] });
  const { result } = renderHook(() => usePerformance(7));
  await waitFor(() => expect(result.current.error).toMatch(/update the CraftOps server/i));
  await act(async () => { await result.current.refresh(); });
  expect(result.current.data).toEqual([]);
  expect(result.current.error).toBeUndefined();
});
