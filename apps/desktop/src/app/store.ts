import { accepted, makeRunningTaskSelector, type CraftOpsClient, type RealtimeState, type RunLog } from '@craftops/api-client';
import { ROLE_RANK, taskWait, type AgentAccount, type DeviceRole, type Repo, type Run, type ServerStatus, type Snapshot, type Task, type TaskAction } from '@craftops/contracts';
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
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
export const useServer = () => useRealtime((s) => (s.snapshot ? displayServer(s.snapshot) : null));
export const useUsageSummary = () => useRealtime((s) => s.snapshot?.usage ?? null);
/** the Claude sign-ins work runs on; empty where it runs on keys */
export const useAccounts = () => useRealtime((s) => s.snapshot?.accounts ?? (EMPTY as AgentAccount[]));
export const useConnection = () => useRealtime((s) => s.status);
/** false until the first snapshot arrives: lists show skeletons */
export const useHasSnapshot = () => useRealtime((s) => s.snapshot !== null);

/** A lookup derived from one snapshot slice, computed once per slice and shared by every subscriber (a table has one per row). */
function derived<K extends object, V>(compute: (slice: K) => V) {
  const cache = new WeakMap<K, V>();
  return (slice: K) => {
    let value = cache.get(slice);
    if (value === undefined) cache.set(slice, (value = compute(slice)));
    return value;
  };
}
const tasksById = derived((tasks: readonly Task[]) => new Map(tasks.map((t) => [t.id, t])));
const reposById = derived((repos: readonly Repo[]) => new Map(repos.map((r) => [r.id, r])));
const repoNames = derived((repos: readonly Repo[]) => new Map(repos.map((r) => [r.id, `${r.owner}/${r.name}`])));
const activeRuns = derived((runs: readonly Run[]) => {
  const byTask = new Map<string, Run>();
  let aiActive = 0;
  let validationActive = 0;
  for (const run of runs) {
    if (run.status !== 'running') continue;
    if (!byTask.has(run.taskId)) byTask.set(run.taskId, run);
    if (run.role === 'validate') validationActive++;
    else aiActive++;
  }
  return { byTask, aiActive, validationActive };
});

// A cancelled worker can hold its slot until it exits. For display, count running jobs as the
// Agents screen does, even during a pause. Keep the server's scheduling limits and pause state.
let previousServer: ServerStatus | null = null;
const displayServer = derived(({ server, runs }: Snapshot) => {
  const { aiActive, validationActive } = activeRuns(runs);
  const { slots } = server;
  const previous = previousServer;
  // Activity updates can carry a fresh copy of the same server status on every heartbeat.
  if (previous && previous.slots.aiActive === aiActive && previous.slots.validationActive === validationActive &&
      previous.slots.aiLimit === slots.aiLimit && previous.slots.validationLimit === slots.validationLimit &&
      (Object.keys(server) as (keyof ServerStatus)[]).every((key) => key === 'slots' || server[key] === previous[key])) return previous;
  previousServer = slots.aiActive === aiActive && slots.validationActive === validationActive
    ? server
    : { ...server, slots: { ...slots, aiActive, validationActive } };
  return previousServer;
});
const NO_NAMES: ReadonlyMap<string, string> = new Map();
const NO_REPOS: ReadonlyMap<string, Repo> = new Map();

export const useTask = (id: string | null) => useRealtime((s) => (id && s.snapshot ? (tasksById(s.snapshot.tasks).get(id) ?? null) : null));
/** repo id → "owner/name" */
export const useRepoNames = (): ReadonlyMap<string, string> => useRealtime((s) => (s.snapshot ? repoNames(s.snapshot.repos) : NO_NAMES));
/** repo id → repository */
export const useRepoMap = (): ReadonlyMap<string, Repo> => useRealtime((s) => (s.snapshot ? reposById(s.snapshot.repos) : NO_REPOS));
/** The run working on a task right now, if any. */
export const useRunningRun = (taskId: string | null) => useRealtime((s) => (taskId && s.snapshot ? activeRuns(s.snapshot.runs).byTask.get(taskId) : undefined));
export const useTaskWait = (task: Task | null) => useRealtime((s) => taskWait(task, task && s.snapshot ? activeRuns(s.snapshot.runs).byTask.get(task.id) : undefined));
/** Only handoffs matter to the inspector query, not heartbeats or log activity. */
export const useRunningRunId = (taskId: string | null) => useRealtime((s) => (taskId && s.snapshot ? activeRuns(s.snapshot.runs).byTask.get(taskId)?.id : undefined));
const runningTaskIds = makeRunningTaskSelector();
export const useRunningTasks = (enabled: boolean) => useRealtime((s) => (enabled && s.snapshot ? runningTaskIds(s) : undefined));

/** What the run working on a task has logged so far, followed live while the caller is mounted. */
export function useRunLog(taskId: string): RunLog | undefined {
  const { realtime } = useSession().client;
  // one function per task: a new one on every render would unsubscribe and subscribe again each time
  const subscribe = useCallback((onChange: () => void) => realtime.subscribeLogs(taskId, onChange), [realtime, taskId]);
  return useSyncExternalStore(subscribe, () => realtime.runLog(taskId));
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
export function useQuery<T>(fn: (api: Api) => Promise<T>, deps: readonly unknown[], resource?: string | null): QueryLike<T> {
  const { client } = useSession();
  const live = useConnection() === 'live';
  type Result = Omit<QueryLike<T>, 'reload'> & { resource?: string | null };
  const [state, setState] = useState<Result>({ resource, data: undefined, error: null, loading: resource !== null });
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    if (resource === null) {
      // Closing a detail pane releases its diff and history.
      setState((s) => s.resource === null ? s : { resource, data: undefined, error: null, loading: false });
      return;
    }
    let current = true;
    setState((s) => (s.loading || s.resource !== resource ? s : { ...s, loading: true }));
    fn(client.api).then(
      (data) => current && setState({ resource, data, error: null, loading: false }),
      // keep the last good data on a failed refresh
      (err) => current && setState((s) => ({ resource, data: s.resource === resource ? s.data : undefined, error: errorMessage(err), loading: false })),
    );
    return () => {
      current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, live, nonce, resource, ...deps]);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  // Keep the last result on refresh, never across resources (e.g. when switching tasks).
  if (state.resource !== resource) return { data: undefined, error: null, loading: resource !== null, reload };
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

/** A single-task action. */
export const sendTaskAction = async (api: Api, taskId: string, action: TaskAction) => accepted(await api.taskAction(taskId, action));
