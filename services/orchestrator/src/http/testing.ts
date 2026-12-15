import { join } from 'node:path';
import { DEFAULT_POLICY, type ActivityEvent, type Change, type PolicyIssue, type Repo, type Run, type ServerStatus, type Snapshot, type Task, type UsageSummary } from '@craftops/contracts';
import { createFakeAccounts, demoAccounts, type FakeAccounts } from '@craftops/test-fixtures';
import type { ChangeBatch, Core } from '../core/types';
import { openDb } from '../db';

/* Test support for the HTTP layer: an in-memory stand-in for the Core interface. Not used by the server. */

/** Same name and shape as the core's error, which the server recognises without importing the core. */
export class PolicyError extends Error {
  constructor(readonly issues: PolicyIssue[]) {
    super('Policy is invalid');
  }
}

const ZERO = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, estimated: false };
const AT = '2026-01-01T00:00:00.000Z';

export const makeRepo = (over: Partial<Repo> = {}): Repo => ({ id: 'r1', owner: 'acme', name: 'app', defaultBranch: 'main', enabled: true, mode: 'draft_pr', autoStart: true, priority: 2, policyOverride: null, health: 'ok', healthDetail: null, lastSyncedAt: null, ...over });

export const makeTask = (over: Partial<Task> = {}): Task => ({
  id: 't1', repoId: 'r1', kind: 'issue', number: 7, title: 'Fix the canvas', brief: null, closesIssue: null, url: 'https://example.test/7', author: 'dev', contributorOwned: false, labels: [],
  state: 'queued', stateReason: null, pausedFrom: null, startedAt: null, priority: 2, complexity: null, scope: ['*'], dependsOn: [], plan: null, baseRef: null, baseSha: null,
  branch: null, headSha: null, validatedSha: null, reviewedSha: null, reviewVerdict: null, prNumber: null, prUrl: null, revision: 0, attempts: 0,
  usage: ZERO, policyVersion: 1, createdAt: AT, updatedAt: AT, openedAt: null, finishedAt: null, version: 1, ...over,
});

export const makeRun = (over: Partial<Run> = {}): Run => ({
  id: 'run1', taskId: 't1', repoId: 'r1', role: 'implement', stage: 'implementing', provider: 'claude', model: 'm', status: 'running', failureClass: null,
  failureDetail: null, sha: null, fencingToken: 1, sessionRef: null, lastActivity: null, usage: ZERO, startedAt: AT, heartbeatAt: AT, endedAt: null, ...over,
});

export const makeUsage = (over: Partial<UsageSummary> = {}): UsageSummary => ({ todayUsd: 0, monthUsd: 0, dailyLimitUsd: 25, monthlyLimitUsd: 300, estimated: false, ...over });

export interface StubCore extends Core {
  /** two signed-in accounts; set to null for a server that runs on keys */
  accounts: FakeAccounts | null;
  seq: number;
  batches: ChangeBatch[];
  /** batches at or below this seq are "no longer retained" */
  forgottenThrough: number;
  /** merged over the default policy by `policy()` */
  notifications: Partial<typeof DEFAULT_POLICY.notifications>;
  usageSummary: UsageSummary;
  audits: Array<Parameters<Core['audit']>[0]>;
  pauseCalls: Array<{ paused: boolean; reason: string | null; actorId: string }>;
  backupDirs: string[];
  /** messages handed to `sendMessage` */
  sent: Array<{ taskId: string; author: string; text: string; now: boolean; files: string[] }>;
  listenerCount(): number;
  emit(changes: Change[]): void;
  emitLog(taskId: string, runId: string, lines: string[]): void;
}

export function createStubCore(): StubCore {
  const changeListeners = new Set<(batch: ChangeBatch) => void>();
  const logListeners = new Set<(taskId: string, runId: string, lines: string[]) => void>();
  const liveLogs = new Map<string, { runId: string; lines: string[] }>();
  const deliveries = new Set<string>();
  const server: ServerStatus = { version: '0.0.0-test', mode: 'demo', paused: false, pausedReason: null, startedAt: AT, policyVersion: 1, slots: { aiLimit: 2, aiActive: 0, validationLimit: 1, validationActive: 0 } };
  const repo = makeRepo();
  const task = makeTask();

  const stub: StubCore = {
    db: openDb(':memory:'),
    seq: 0,
    batches: [],
    forgottenThrough: -1,
    notifications: {},
    usageSummary: makeUsage(),
    accounts: createFakeAccounts(demoAccounts(Date.parse(AT))),
    audits: [],
    pauseCalls: [],
    backupDirs: [],
    sent: [],
    listenerCount: () => changeListeners.size + logListeners.size,

    emit(changes) {
      const batch = { seq: ++stub.seq, changes };
      stub.batches.push(batch);
      for (const listener of changeListeners) listener(batch);
    },
    emitLog(taskId, runId, lines) {
      const kept = liveLogs.get(taskId);
      liveLogs.set(taskId, { runId, lines: kept?.runId === runId ? [...kept.lines, ...lines] : lines });
      for (const listener of logListeners) listener(taskId, runId, lines);
    },

    snapshot: (): Snapshot => ({ seq: stub.seq, server: { ...server }, repos: [repo], tasks: [task], runs: [], usage: stub.usageSummary, recentEvents: [], accounts: [] }),
    mergedPullRequests: () => [makeTask({ kind: 'pr_review', state: 'completed', finishedAt: AT })],
    taskDetail: (id) => (id === task.id ? { task, timeline: [], runs: [], checks: [], findings: [], changedFiles: [], diff: null, logTail: [], blockedByTaskIds: [], reviewStale: false, messages: [], chatClosed: null, runLogs: [] } : null),
    sendFixes: async (_id, input) => ({ taskId: input.targetTaskId, ok: true, error: null }),
    sendMessage: async (id, input, _actor, author) => {
      stub.sent.push({ taskId: id, author, text: input.text, now: input.now, files: input.attachments.map((file) => file.name) });
      return { taskId: id, ok: id === task.id, error: id === task.id ? null : 'Task not found' };
    },
    createTask: async (input) => ({ taskId: input.repoId === repo.id ? 'made-1' : '', ok: input.repoId === repo.id, error: input.repoId === repo.id ? null : 'Repository not found' }),
    sendQueuedNow: (id) => ({ taskId: id, ok: true, error: null }),
    removeMessage: (id) => ({ taskId: id, ok: true, error: null }),
    runLog: () => null,
    attachment: () => null,
    taskAction: (id, action) => (id === task.id ? { taskId: id, ok: true, error: null } : { taskId: id, ok: false, error: `Cannot ${action.action}: unknown task` }),
    setPaused(paused, reason, actor) {
      stub.pauseCalls.push({ paused, reason, actorId: actor.id });
      Object.assign(server, { paused, pausedReason: reason });
      stub.emit([{ entity: 'server', data: { ...server } }]);
      return { ...server };
    },
    events: (): ActivityEvent[] => [],
    usage: () => ({ summary: stub.usageSummary, buckets: [], costPerReviewedPrUsd: null, successRate: null, revisionRate: null }),
    policy: (repoId) => ({ repoId, version: 1, yaml: '', effective: { ...DEFAULT_POLICY, notifications: { ...DEFAULT_POLICY.notifications, ...stub.notifications } }, workflowMd: '', ruleFiles: [] }),
    validatePolicy: () => ({ ok: true, issues: [], effective: DEFAULT_POLICY }),
    updatePolicy(input) {
      if (input.yaml === 'invalid') throw new PolicyError([{ path: 'concurrency.global', message: 'must be at least 1' }]);
      if (input.yaml === 'crash') throw new Error('secret internal detail');
      return stub.policy(input.repoId);
    },
    policyHistory: () => [],
    repos: () => [repo],
    patchRepo: (id, patch) => (id === repo.id ? { ...repo, ...patch } : null),
    syncRepos: async () => [repo],
    readRoadmap: (id) => ({ taskId: id === repo.id ? 'roadmap-1' : '', ok: id === repo.id, error: id === repo.id ? null : 'Repository not found' }),
    setupHealth: async () => ({ items: [], liveReady: false }),
    ingestWebhook(event) {
      if (deliveries.has(event.deliveryId)) return false;
      deliveries.add(event.deliveryId);
      return true;
    },
    audit: (event) => void stub.audits.push(event),
    async backup(destDir) {
      stub.backupDirs.push(destDir);
      return { path: join(destDir, 'craftops-backup.db'), bytes: 4096 };
    },
    onChange(listener) {
      changeListeners.add(listener);
      return () => void changeListeners.delete(listener);
    },
    changesSince: (seq) => (seq <= stub.forgottenThrough ? null : stub.batches.filter((batch) => batch.seq > seq)),
    onLog(listener) {
      logListeners.add(listener);
      return () => void logListeners.delete(listener);
    },
    liveLog: (taskId) => liveLogs.get(taskId) ?? null,
    tick: async () => {},
    idle: async () => {},
    start() {},
    stop: async () => {},
  };
  return stub;
}
