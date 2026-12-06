import { Policy, type Change } from '@craftops/contracts';
import type { Core } from '../core/types';
import type { Auth } from './auth';

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
/** Expo accepts at most 100 messages per request. */
const EXPO_BATCH = 100;
const BODY_MAX = 180;

type Flag = Exclude<keyof Policy['notifications'], 'minIntervalSeconds'>;

interface Notice {
  /** the `notifications.*` policy flag that gates it */
  kind: Flag;
  /** dedupe scope within the kind: a task id, or what the alert is about */
  key: string;
  taskId: string | null;
  title: string;
  body: string;
}

export interface PushOptions {
  mode: 'demo' | 'live';
  fetch?: typeof fetch;
  now?: () => number;
  onError?: (err: unknown) => void;
}

const fraction = (spent: number, limit: number) => (limit > 0 ? spent / limit : 0);
const usd = (value: number) => `$${value.toFixed(2)}`;

/**
 * Turns committed changes into push notifications for things that need a human, and for a merge. Routine stage changes never notify.
 * Returns the unsubscribe function. Nothing here can throw into the core.
 */
export function createPushNotifier(core: Core, auth: Auth, opts: PushOptions): () => void {
  const now = opts.now ?? Date.now;
  const doFetch = opts.fetch ?? fetch;
  const onError = opts.onError ?? (() => {});

  // last seen values, so only a transition notifies (and a restart does not repeat old alerts)
  const initial = core.snapshot();
  const taskState = new Map(initial.tasks.map((task) => [task.id, task.state]));
  const repoHealth = new Map(initial.repos.map((repo) => [repo.id, repo.health]));
  let usage = initial.usage;
  let paused = initial.server.paused;
  const lastSent = new Map<string, number>();

  function notices(change: Change, alertAt: () => number): Notice[] {
    switch (change.entity) {
      case 'task': {
        const task = change.data;
        const before = taskState.get(task.id);
        taskState.set(task.id, task.state);
        if (before === task.state) return [];
        const base = { key: task.id, taskId: task.id, body: task.stateReason ? `${task.title}: ${task.stateReason}` : task.title };
        const pull = `#${task.prNumber ?? task.number} ${task.title}`;
        if (task.state === 'ready_for_merge') return [{ ...base, kind: 'prReady', title: 'PR ready for your review', body: pull }];
        // a task completes only on a merge, by CraftOps or by someone on GitHub
        if (task.state === 'completed') return [{ ...base, kind: 'merged', title: 'Pull request merged', body: pull }];
        if (task.state === 'blocked') return [{ ...base, kind: 'blocker', title: 'Task blocked' }];
        if (task.state === 'failed') return [{ ...base, kind: 'failure', title: 'Task failed' }];
        return [];
      }
      case 'task_deleted':
        taskState.delete(change.data.id);
        return [];
      case 'run': {
        const run = change.data;
        if (run.status !== 'failed' || (run.failureClass !== 'auth' && run.failureClass !== 'quota')) return [];
        const provider = run.provider.charAt(0).toUpperCase() + run.provider.slice(1);
        const title = run.failureClass === 'auth' ? `${provider} sign-in needs attention` : `${provider} quota reached`;
        // one alert per provider problem, not one per task it interrupted
        return [{ kind: 'failure', key: `${run.provider}:${run.failureClass}`, taskId: run.taskId, title, body: run.failureDetail ?? 'Runs for this provider are failing.' }];
      }
      case 'usage': {
        const before = usage;
        usage = change.data;
        const threshold = alertAt();
        const crossed = (label: string, was: number, is: number, spent: number, limit: number): Notice[] =>
          was < threshold && is >= threshold
            ? [{ kind: 'costThreshold', key: label, taskId: null, title: 'Spending alert', body: `${usd(spent)} spent ${label}: ${Math.round(is * 100)}% of the ${usd(limit)} limit.` }]
            : [];
        return [
          ...crossed('today', fraction(before.todayUsd, before.dailyLimitUsd), fraction(usage.todayUsd, usage.dailyLimitUsd), usage.todayUsd, usage.dailyLimitUsd),
          ...crossed('this month', fraction(before.monthUsd, before.monthlyLimitUsd), fraction(usage.monthUsd, usage.monthlyLimitUsd), usage.monthUsd, usage.monthlyLimitUsd),
        ];
      }
      case 'server': {
        const server = change.data;
        if (server.paused === paused) return [];
        paused = server.paused;
        return paused
          ? [{ kind: 'health', key: 'paused', taskId: null, title: 'Automation paused', body: server.pausedReason ?? 'No new work will start until it is resumed.' }]
          : [{ kind: 'health', key: 'resumed', taskId: null, title: 'Automation resumed', body: 'CraftOps is picking up work again.' }];
      }
      case 'repo': {
        const repo = change.data;
        const before = repoHealth.get(repo.id);
        repoHealth.set(repo.id, repo.health);
        if (before === repo.health || (repo.health !== 'degraded' && repo.health !== 'unreachable')) return [];
        return [{ kind: 'health', key: `repo:${repo.id}`, taskId: null, title: `${repo.owner}/${repo.name} is ${repo.health}`, body: repo.healthDetail ?? 'Check the repository connection.' }];
      }
      case 'event':
        return [];
    }
  }

  async function deliver(due: Notice[]) {
    if (opts.mode === 'demo') {
      for (const n of due) core.audit({ type: 'push.simulated', level: 'info', message: `Push (not sent in demo mode): ${n.title} — ${n.body}`, actor: { kind: 'system', id: 'push' }, data: { kind: n.kind, taskId: n.taskId } });
      return;
    }
    const tokens = auth.pushTokens();
    const messages = due.flatMap((n) => tokens.map((to) => ({ to, title: n.title, body: n.body, data: { kind: n.kind, taskId: n.taskId } })));
    for (let i = 0; i < messages.length; i += EXPO_BATCH) {
      const chunk = messages.slice(i, i + EXPO_BATCH);
      const res = await doFetch(EXPO_PUSH_URL, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(chunk), signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`Expo push service answered HTTP ${res.status}`);
      const tickets = ((await res.json()) as { data?: Array<{ details?: { error?: string } }> }).data ?? [];
      // the app was uninstalled or the token rotated: stop sending to it
      tickets.forEach((ticket, j) => {
        if (ticket.details?.error === 'DeviceNotRegistered') auth.clearPushToken(chunk[j]!.to);
      });
    }
  }

  return core.onChange((batch) => {
    try {
      let policy: Policy | undefined;
      const effective = () => (policy ??= Policy.parse(core.policy(null).effective));
      const candidates = batch.changes.flatMap((change) => notices(change, () => effective().budgets.alertAtFraction));
      if (!candidates.length) return;
      const { notifications } = effective();
      const at = now();
      const due = candidates.filter((n) => {
        const dedupeKey = `${n.kind}:${n.key}`;
        const last = lastSent.get(dedupeKey);
        if (!notifications[n.kind] || (last !== undefined && at - last < notifications.minIntervalSeconds * 1000)) return false;
        lastSent.set(dedupeKey, at);
        return true;
      });
      if (!due.length) return;
      for (const n of due) n.body = n.body.slice(0, BODY_MAX);
      // deferred: recording or sending must never re-enter the core while it is still delivering this batch
      queueMicrotask(() => void deliver(due).catch(onError));
    } catch (err) {
      onError(err);
    }
  });
}
