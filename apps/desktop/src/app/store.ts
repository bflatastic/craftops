import type { CraftOpsClient, RealtimeState } from '@craftops/api-client';
import { ROLE_RANK, type DeviceRole, type Repo, type Task, type TaskAction } from '@craftops/contracts';
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { toast, type QueryLike } from '../ui';
import { useSession } from './session';

type Api = CraftOpsClient['api'];
const EMPTY: never[] = [];

/** fetch reports an unreachable server as a TypeError whose wording differs per webview; say what it means instead. */
export const errorMessage = (err: unknown) => (err instanceof TypeError && /fetch|load failed|network/i.test(err.message) ? 'The server cannot be reached' : err instanceof Error ? err.message : String(err));

/**
 * Subscribe to one slice of the realtime store. The selector must return a stable reference for unchanged data
 * (a snapshot field, a primitive) so unrelated changes do not re-render the caller.
 */
export function useRealtime<T>(selector: (state: RealtimeState) => T): T {
  const { realtime } = useSession().client;
  return useSyncExternalStore(realtime.subscribe, () => selector(realtime.getState()));
}

export const useTasks = () => useRealtime((s) => s.snapshot?.tasks ?? (EMPTY as Task[]));
export const useRepos = () => useRealtime((s) => s.snapshot?.repos ?? (EMPTY as Repo[]));
export const useRuns = () => useRealtime((s) => s.snapshot?.runs ?? EMPTY);
export const useRecentEvents = () => useRealtime((s) => s.snapshot?.recentEvents ?? EMPTY);
export const useServer = () => useRealtime((s) => s.snapshot?.server ?? null);
export const useUsageSummary = () => useRealtime((s) => s.snapshot?.usage ?? null);
export const useConnection = () => useRealtime((s) => s.status);
/** false until the first snapshot arrives: lists show skeletons */
export const useHasSnapshot = () => useRealtime((s) => s.snapshot !== null);
export const useTask = (id: string | null) => useRealtime((s) => (id ? (s.snapshot?.tasks.find((t) => t.id === id) ?? null) : null));

/** repo id → "owner/name" */
export function useRepoNames(): ReadonlyMap<string, string> {
  const repos = useRepos();
  return useMemo(() => new Map(repos.map((r) => [r.id, `${r.owner}/${r.name}`])), [repos]);
}

/**
 * Why server actions are unavailable right now, or null when they can be used.
 * Pass the result to a Button's `disabledReason` so a disabled control always explains itself.
 */
export function useGate(minRole: DeviceRole = 'operator'): string | null {
  const status = useConnection();
  const { role } = useSession();
  if (status !== 'live') return 'Offline — actions are disabled until the connection is back';
  // an unknown role is left to the server, which is the authority
  if (role && ROLE_RANK[role] < ROLE_RANK[minRole]) return `Requires the ${minRole} role — this device is paired as ${role}`;
  return null;
}

/** One-shot REST read with loading / error / reload. Refetches when `deps` change and when the connection comes back. */
export function useQuery<T>(fn: (api: Api) => Promise<T>, deps: readonly unknown[]): QueryLike<T> {
  const { client } = useSession();
  const live = useConnection() === 'live';
  const [state, setState] = useState<{ data: T | undefined; error: string | null; loading: boolean }>({ data: undefined, error: null, loading: true });
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let current = true;
    setState((s) => (s.loading ? s : { ...s, loading: true }));
    fn(client.api).then(
      (data) => current && setState({ data, error: null, loading: false }),
      // keep the last good data on a failed refresh
      (err) => current && setState((s) => ({ data: s.data, error: errorMessage(err), loading: false })),
    );
    return () => {
      current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, live, nonce, ...deps]);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return { ...state, reload };
}

/**
 * Run a server action truthfully: `pending` holds the id of the action in flight, the control flips only when the
 * server answers, a failure is kept in `error` for inline display and also toasted.
 */
export function useAction() {
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(async <T>(id: string, fn: () => Promise<T>, success?: string | ((result: T) => string)): Promise<T | undefined> => {
    setPending(id);
    setError(null);
    try {
      const result = await fn();
      if (success) toast.success(typeof success === 'string' ? success : success(result));
      return result;
    } catch (err) {
      const message = errorMessage(err);
      setError(message);
      toast.error('Action failed', message);
      return undefined;
    } finally {
      setPending(null);
    }
  }, []);
  return { pending, error, run };
}

/** A single-task action; a rejected result (`ok: false`) is an error, never a silent no-op. */
export async function sendTaskAction(api: Api, taskId: string, action: TaskAction) {
  const result = await api.taskAction(taskId, action);
  if (!result.ok) throw new Error(result.error ?? 'The server rejected the action');
  return result;
}
