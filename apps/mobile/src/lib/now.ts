import { useSyncExternalStore } from 'react';

const MINUTE = 60_000;
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  timer ??= setInterval(() => listeners.forEach((notify) => notify()), MINUTE);
  return () => {
    listeners.delete(listener);
    if (!listeners.size && timer) {
      clearInterval(timer);
      timer = null;
    }
  };
}
const thisMinute = () => Math.floor(Date.now() / MINUTE) * MINUTE;

/** The current time to the minute, so a relative time ("5m ago") stays true while its row is on screen. One timer serves every row. */
export const useMinute = (): number => useSyncExternalStore(subscribe, thisMinute);
