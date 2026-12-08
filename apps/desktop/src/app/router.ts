import { Activity, Bot, ChartColumn, FolderGit2, GitPullRequest, Inbox, LayoutDashboard, ListTodo, type LucideIcon, ScrollText, Settings } from 'lucide-react';
import { useSyncExternalStore } from 'react';

/**
 * Hash routing with the query kept inside the hash (`#/tasks/abc?view=board`), so a deep link is one self-contained
 * fragment that works inside the Tauri webview. Passed to wouter's <Router hook searchHook>.
 */
const subscribe = (cb: () => void) => {
  addEventListener('hashchange', cb);
  return () => removeEventListener('hashchange', cb);
};
const hashParts = () => {
  const [path = '', search = ''] = location.hash.replace(/^#/, '').split('?');
  return { path: path.startsWith('/') ? path : `/${path}`, search };
};

export function navigate(to: string, options?: { replace?: boolean }) {
  const url = `#${to}`;
  if (url === location.hash) return;
  if (options?.replace) history.replaceState(null, '', url);
  else history.pushState(null, '', url);
  // pushState does not fire hashchange on its own
  dispatchEvent(new HashChangeEvent('hashchange'));
}

export const useHashPath = (): [string, typeof navigate] => [useSyncExternalStore(subscribe, () => hashParts().path), navigate];
useHashPath.hrefs = (href: string) => `#${href}`;
export const useHashSearch = (): string => useSyncExternalStore(subscribe, () => hashParts().search);

export interface NavItem {
  /** matches the native menu's `navigate:<id>` payload */
  id: string;
  path: string;
  label: string;
  icon: LucideIcon;
  /** second key of the `g` chord */
  key: string;
}

export const NAV: readonly NavItem[] = [
  { id: 'overview', path: '/', label: 'Overview', icon: LayoutDashboard, key: 'o' },
  { id: 'inbox', path: '/inbox', label: 'Inbox', icon: Inbox, key: 'i' },
  { id: 'tasks', path: '/tasks', label: 'Tasks', icon: ListTodo, key: 't' },
  { id: 'pull-requests', path: '/pull-requests', label: 'Pull Requests', icon: GitPullRequest, key: 'p' },
  { id: 'agents', path: '/agents', label: 'Agents', icon: Bot, key: 'a' },
  { id: 'repositories', path: '/repositories', label: 'Repositories', icon: FolderGit2, key: 'r' },
  { id: 'activity', path: '/activity', label: 'Activity', icon: Activity, key: 'y' },
  { id: 'usage', path: '/usage', label: 'Usage', icon: ChartColumn, key: 'u' },
  { id: 'rules', path: '/rules', label: 'Rules', icon: ScrollText, key: 'l' },
  { id: 'settings', path: '/settings', label: 'Settings', icon: Settings, key: 's' },
];

/** `/tasks/abc` belongs to Tasks; `/` only matches itself. */
export const navForPath = (path: string) => NAV.find((n) => (n.path === '/' ? path === '/' : path === n.path || path.startsWith(`${n.path}/`))) ?? NAV[0]!;

/** In place of a task's id: the pane where a new task is written. */
export const NEW_TASK_ID = 'new';
export const taskPath = (id: string, search = '') => `/tasks/${encodeURIComponent(id)}${search ? `?${search}` : ''}`;
