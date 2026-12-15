import { Activity, Bot, ChartColumn, FolderGit2, GitPullRequest, Inbox, LayoutDashboard, ListTodo, type LucideIcon, ScrollText, Settings, Workflow } from 'lucide-react';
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

export const WORKSPACE_PATH = '/workspace';
export const NAV: readonly NavItem[] = [
  { id: 'overview', path: '/', label: 'Overview', icon: LayoutDashboard, key: 'o' },
  { id: 'workspace', path: WORKSPACE_PATH, label: 'Workspace', icon: Workflow, key: 'f' },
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
export const TREE_PATH = '/tasks?view=tree';
export const RUNNING_TREE_PATH = `${TREE_PATH}&status=running`;
export const COMPARE_PATH = '/repositories/compare';
export const PR_REVIEW_PATH = '/pull-requests?segment=attention';
export const taskPath = (id: string, search = '') => `/tasks/${encodeURIComponent(id)}${search ? `?${search}` : ''}`;
export const prTaskPath = (id: string, search: string) => taskPath(id, new URLSearchParams({ prQueue: search }).toString());
export const workspaceTaskPath = (id: string, search: string) => taskPath(id, new URLSearchParams({ workspace: search }).toString());

export function workspacePath({ task, run, repo }: { task?: string; run?: string | null; repo?: string } = {}) {
  const params = new URLSearchParams();
  // Open both the task's branch and its inspector, even when the current overview would filter it out.
  if (task) {
    params.set('task', task);
    params.set('focus', task);
  }
  if (run) params.set('run', run);
  if (repo) params.set('repo', repo);
  return params.size ? `${WORKSPACE_PATH}?${params}` : WORKSPACE_PATH;
}

/** Both the keyboard shortcut and command palette keep the current workspace or task filters. */
export function openNewTask() {
  const { path, search } = hashParts();
  if (path === WORKSPACE_PATH) {
    const params = new URLSearchParams(search);
    params.set('new', '1');
    navigate(`${WORKSPACE_PATH}?${params}`);
  } else navigate(taskPath(NEW_TASK_ID, path.startsWith('/tasks') ? search : ''));
}

/** A task opened from another screen keeps a link to the exact view it came from. */
export function taskOrigin(params: URLSearchParams) {
  const workspace = params.get('workspace');
  if (workspace !== null) return { label: 'workspace', path: workspace ? `${WORKSPACE_PATH}?${workspace}` : WORKSPACE_PATH };
  const queue = params.get('prQueue');
  if (queue !== null) return { label: 'pull requests', path: queue ? `/pull-requests?${queue}` : '/pull-requests' };
  return null;
}

/** A temporary inspection keeps the original filters, even when the blocker is outside them. */
export function relatedTaskPath(id: string, from: string, search: string) {
  const params = new URLSearchParams(search);
  params.append('via', from);
  return taskPath(id, params.toString());
}

export function taskBackPath(search: string) {
  const params = new URLSearchParams(search);
  const report = params.get('report');
  if (report) {
    params.delete('report');
    return taskPath(report, params.toString());
  }
  const trail = params.getAll('via');
  const previous = trail.pop();
  if (!previous) return taskOrigin(params)?.path ?? `/tasks${search ? `?${search}` : ''}`;
  params.delete('via');
  for (const id of trail) params.append('via', id);
  return taskPath(previous, params.toString());
}
