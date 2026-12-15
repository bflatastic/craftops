import type { ModelPerformance } from '@craftops/contracts';
import { useFocusEffect } from 'expo-router';
import { useCallback, useRef, useState } from 'react';

import { errorMessage, getActive, resync, useRealtime } from './session';

interface Result {
  days: number;
  data?: ModelPerformance[];
  error?: string;
}

/** Load on focus or pull to refresh. Discard late responses from a previous range. */
export function usePerformance(days: number) {
  const status = useRealtime((s) => s.status);
  const [result, setResult] = useState<Result>();
  const generation = useRef(0);
  const live = status === 'live';
  const load = useCallback(async () => {
    const request = ++generation.current;
    try {
      const { performance } = await getActive().client.api.usage(days);
      if (request !== generation.current) return;
      setResult(performance ? { days, data: performance } : { days, error: 'Update the CraftOps server to see model performance.' });
    } catch (err) {
      if (request !== generation.current) return;
      const error = errorMessage(err, 'Could not load model performance.');
      setResult((old) => old?.days === days ? { ...old, error } : { days, error });
    }
  }, [days]);
  useFocusEffect(useCallback(() => {
    if (live) void load();
    return () => { generation.current++; };
  }, [live, load]));
  const current = result?.days === days ? result : undefined;
  const offline = !current?.data && (status === 'offline' || status === 'unauthorized');
  return { data: current?.data, error: offline ? 'Reconnect to load model performance.' : current?.error, refresh: live ? load : resync };
}
