import { useSyncExternalStore } from 'react';

export type ThemeChoice = 'light' | 'dark' | 'system';
const KEY = 'craftops.theme';
const listeners = new Set<() => void>();

const read = (): ThemeChoice => {
  const stored = localStorage.getItem(KEY);
  return stored === 'light' || stored === 'dark' ? stored : 'system';
};

/** tokens.css follows the OS when `data-theme` is absent, so "system" is simply no attribute. */
const apply = (theme: ThemeChoice) => {
  if (theme === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
};

export function setTheme(theme: ThemeChoice) {
  if (theme === 'system') localStorage.removeItem(KEY);
  else localStorage.setItem(KEY, theme);
  apply(theme);
  listeners.forEach((l) => l());
}

/** Called once before the first render so there is no flash of the wrong theme. */
export const initTheme = () => apply(read());

const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => void listeners.delete(cb);
};

export const useTheme = (): ThemeChoice => useSyncExternalStore(subscribe, read);

/** light → dark → system → light */
export const nextTheme = (theme: ThemeChoice): ThemeChoice => (theme === 'light' ? 'dark' : theme === 'dark' ? 'system' : 'light');
