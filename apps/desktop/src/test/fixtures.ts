import { ZERO_USAGE, type Repo, type Run, type Snapshot, type Task, type TaskDetail } from '@craftops/contracts';

/** Typed test data only; the app itself never contains mock data. */
export const NOW = '2026-12-05T10:00:00.000Z';

export const makeTask = (over: Partial<Task> = {}): Task => ({
  id: 't1',
  repoId: 'r1',
  kind: 'issue',
  number: 101,
  title: 'Fix canvas zoom',
  url: 'https://github.com/acme/app/issues/101',
  author: 'octo',
  brief: null, closesIssue: null,
  contributorOwned: false,
  labels: ['agent'],
  state: 'queued',
  stateReason: null,
  pausedFrom: null, startedAt: null,
  priority: 2,
  complexity: null,
  scope: [],
  dependsOn: [],
  plan: null,
  baseRef: 'main',
  baseSha: null,
  branch: null,
  headSha: null,
  validatedSha: null,
  reviewedSha: null,
  reviewVerdict: null,
  prNumber: null,
  prUrl: null,
  revision: 0,
  attempts: 0,
  usage: ZERO_USAGE,
  policyVersion: 1,
  createdAt: NOW,
  updatedAt: NOW,
  openedAt: null,
  finishedAt: null,
  version: 1,
  ...over,
});

export const makeRepo = (over: Partial<Repo> = {}): Repo => ({ id: 'r1', owner: 'acme', name: 'app', defaultBranch: 'main', enabled: true, mode: 'draft_pr', autoStart: true, priority: 2, policyOverride: null, health: 'ok', healthDetail: null, lastSyncedAt: NOW, ...over });

export const makeRun = (over: Partial<Run> = {}): Run => ({
  id: 'run1',
  taskId: 't2',
  repoId: 'r1',
  role: 'implement',
  stage: 'implementing',
  provider: 'claude',
  model: 'model-x',
  status: 'running',
  failureClass: null,
  failureDetail: null,
  sha: null,
  fencingToken: 1,
  sessionRef: null,
  lastActivity: 'Editing src/canvas/zoom.ts',
  usage: ZERO_USAGE,
  startedAt: NOW,
  heartbeatAt: NOW,
  endedAt: null,
  ...over,
});

export const makeSnapshot = (over: Partial<Snapshot> = {}): Snapshot => ({
  seq: 10,
  server: { version: '0.1.0', mode: 'demo', paused: false, pausedReason: null, startedAt: NOW, policyVersion: 1, slots: { aiLimit: 2, aiActive: 1, validationLimit: 1, validationActive: 0 } },
  repos: [makeRepo()],
  tasks: [
    makeTask(),
    makeTask({ id: 't2', number: 102, title: 'Add export dialog', state: 'implementing', priority: 1 }),
    makeTask({ id: 't3', number: 103, title: 'Flaky upload test', state: 'failed', stateReason: 'Tests failed three times in a row', priority: 0 }),
    makeTask({ id: 't4', number: 104, title: 'Community: fix typo', kind: 'pr_review', contributorOwned: true, state: 'ready_for_merge', prNumber: 104, prUrl: 'https://github.com/acme/app/pull/104', headSha: 'abcdef1234', reviewedSha: 'abcdef1234', validatedSha: 'abcdef1234', reviewVerdict: 'approve' }),
  ],
  runs: [makeRun()],
  usage: { todayUsd: 3.2, monthUsd: 41.5, dailyLimitUsd: 25, monthlyLimitUsd: 300, estimated: false },
  recentEvents: [{ id: 'e1', seq: 9, ts: NOW, type: 'task.transition', level: 'info', repoId: 'r1', taskId: 't2', runId: null, actor: { kind: 'system', id: 'scheduler' }, message: 'Task #102 started implementing', data: { from: 'planning', to: 'implementing' }, correlationId: 'c1' }],
  accounts: [],
  ...over,
});

export const makeDetail = (task: Task): TaskDetail => ({ task, timeline: [], runs: [], checks: [], findings: [], changedFiles: [], diff: null, logTail: [], blockedByTaskIds: [], reviewStale: false, messages: [], chatClosed: null, runLogs: [] });
