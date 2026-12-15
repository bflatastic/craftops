import { ZERO_USAGE } from '@craftops/contracts';
import type { ChangedFile, Repo, Run, Task, WorkItem } from '@craftops/contracts';
import { fakeSha } from '../github';
import type { DemoSeed, DemoWorkItem } from './types';

/**
 * The smallest seed that exercises every part of demo mode: a queued issue, an issue "being implemented" (with a
 * seeded running run), an issue waiting for review with existing work, a community PR, and scripted happenings.
 * Deterministic, so tests do not depend on the full demo data.
 */
export function tinyDemoSeed(now: number): DemoSeed {
  const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
  const repo: Repo = { id: 'tinycraft', owner: 'artcraft-demo', name: 'tinycraft', defaultBranch: 'main', enabled: true, mode: 'draft_pr', autoStart: true, parity: null, parityStatus: null, priority: 2, policyOverride: null, health: 'ok', healthDetail: null, lastSyncedAt: null };
  const slug = 'artcraft-demo/tinycraft';
  const base = fakeSha(`${slug}:main`);
  const file = (path: string): ChangedFile => ({ path, status: 'modified', additions: 4, deletions: 1 });
  const diff = (path: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,2 +1,5 @@\n export function demo() {\n-  return 1;\n+  // demo change\n+  const value = 2;\n+  return value;\n+  // end\n }\n`;

  const item = (number: number, title: string, over: Partial<WorkItem> = {}): WorkItem => ({
    kind: 'issue', number, title, body: `Demo issue ${number}.`, url: `https://github.invalid/${slug}/issues/${number}`, state: 'open', merged: false, draft: false, author: 'demo-maintainer',
    authorAssociation: 'MEMBER', labels: ['agent'], assignees: [], milestone: null, createdAt: at(30), updatedAt: at(30), pr: null, ...over,
  });
  const work = (wi: WorkItem, path: string): DemoWorkItem => ({ repoId: repo.id, item: wi, diff: diff(path), changedFiles: [file(path)], ci: [] });
  const task = (number: number, title: string, over: Partial<Task>): Task => ({
    id: `tiny-${number}`, repoId: repo.id, kind: 'issue', number, title, brief: null, planRequest: null, closesIssue: null, url: `https://github.invalid/${slug}/issues/${number}`, author: 'demo-maintainer', contributorOwned: false, labels: ['agent'],
    state: 'queued', stateReason: null, pausedFrom: null, startedAt: null, priority: 2, complexity: 'small', scope: [`src/area-${number}/`], dependsOn: [], plan: 'Small demo change.', baseRef: null, baseSha: null,
    branch: null, headSha: null, validatedSha: null, reviewedSha: null, reviewVerdict: null, prNumber: null, prUrl: null, revision: 0, attempts: 0, usage: ZERO_USAGE, policyVersion: 1,
    createdAt: at(30), updatedAt: at(5), openedAt: at(30), finishedAt: null, version: 3, ...over,
  });
  const run = (id: string, taskId: string, over: Partial<Run>): Run => ({
    id, taskId, repoId: repo.id, role: 'triage', stage: 'discovered', provider: 'claude', model: 'claude-haiku-5-5', status: 'succeeded', failureClass: null, failureDetail: null, sha: null, fencingToken: 0,
    sessionRef: null, lastActivity: null, usage: { ...ZERO_USAGE, inputTokens: 2000, outputTokens: 200, costUsd: 0.01 }, startedAt: at(20), heartbeatAt: at(19), endedAt: at(19), ...over,
  });

  const head3 = fakeSha('tiny-3:head');
  const prHead = fakeSha('tiny-pr-4:head');
  const pr: WorkItem = item(4, 'Fix a typo in the toolbar tooltip', {
    kind: 'pull_request', author: 'demo-contributor', authorAssociation: 'CONTRIBUTOR', labels: [], url: `https://github.invalid/${slug}/pull/4`,
    pr: { headRef: 'tooltip-typo', headSha: prHead, headRepo: 'demo-contributor/tinycraft', baseRef: 'main', baseSha: base, isFork: true, maintainerCanModify: false, mergeable: true, linkedIssues: [], reviewRequested: [] },
  });

  return {
    repos: [repo],
    tasks: [
      task(1, 'Add a reset button to the zoom control', {}),
      task(2, 'Remember the last export format', { state: 'implementing', branch: 'agent/issue-2-remember-the-last-export-format', baseRef: 'main', baseSha: base }),
      task(3, 'Show the layer count in the status bar', { state: 'reviewing', branch: 'agent/issue-3-show-the-layer-count', baseRef: 'main', baseSha: base, headSha: head3, validatedSha: head3 }),
      task(4, pr.title, { id: 'tiny-pr-4', kind: 'pr_review', url: pr.url, author: pr.author, contributorOwned: true, labels: [], state: 'discovered', complexity: null, scope: [], plan: null, baseRef: 'main', baseSha: base, branch: 'tooltip-typo', headSha: prHead }),
    ],
    runs: [
      run('tiny-run-1', 'tiny-1', {}),
      run('tiny-run-2', 'tiny-2', {}),
      // "running" in the seed: no process is behind it, the core dispatches the stage for real instead
      run('tiny-run-2b', 'tiny-2', { role: 'implement', stage: 'implementing', model: 'claude-sonnet-5-5', status: 'running', usage: ZERO_USAGE, startedAt: at(1), heartbeatAt: at(0), endedAt: null }),
      run('tiny-run-3', 'tiny-3', { role: 'implement', stage: 'implementing', model: 'claude-sonnet-5-5', sha: head3, sessionRef: 'demo-session-3', usage: { ...ZERO_USAGE, inputTokens: 90_000, outputTokens: 4000, costUsd: 0.3 }, startedAt: at(15), endedAt: at(9) }),
    ],
    checks: [{ id: 'tiny-check-3', taskId: 'tiny-3', sha: head3, name: 'test', source: 'local', required: true, status: 'passed', command: 'pnpm test', durationMs: 4200, outputTail: 'test: ok', url: null, finishedAt: at(8) }],
    findings: [],
    events: [
      { id: 'tiny-event-1', ts: at(30), type: 'task.admitted', level: 'info', repoId: repo.id, taskId: 'tiny-1', runId: null, actor: { kind: 'github', id: 'github' }, message: 'Picked up issue #1', data: { number: 1 }, correlationId: null },
      { id: 'tiny-event-2', ts: at(8), type: 'task.transition', level: 'info', repoId: repo.id, taskId: 'tiny-3', runId: null, actor: { kind: 'system', id: 'craftops' }, message: '#3 validating → reviewing', data: { from: 'validating', to: 'reviewing', reason: null }, correlationId: null },
    ],
    artifacts: { 'tiny-3': { diff: diff('src/area-3/status.ts'), changedFiles: [file('src/area-3/status.ts')], logTail: ['$ pnpm test', 'test: passed'] } },
    locks: [
      { taskId: 'tiny-2', repoId: repo.id, paths: ['src/area-2/'] },
      { taskId: 'tiny-3', repoId: repo.id, paths: ['src/area-3/'] },
    ],
    workItems: [
      work(item(1, 'Add a reset button to the zoom control'), 'src/area-1/zoom.ts'),
      work(item(2, 'Remember the last export format'), 'src/area-2/export.ts'),
      work(item(3, 'Show the layer count in the status bar'), 'src/area-3/status.ts'),
      { ...work(pr, 'src/toolbar/tooltip.ts'), ci: [{ name: 'build', status: 'passed', required: true, url: null }] },
    ],
    incoming: [
      { afterSeconds: 1, note: 'A maintainer labels a new issue', kind: 'new_item', work: work(item(5, 'Add a keyboard shortcut for fit-to-screen', { updatedAt: new Date(now).toISOString() }), 'src/area-5/shortcuts.ts') },
      { afterSeconds: 2, note: 'Codex is rate limited for a moment', kind: 'rate_limit', provider: 'codex', forSeconds: 3 },
      { afterSeconds: 4, note: 'The contributor pushes a fix', kind: 'push', repoId: repo.id, number: 4, headSha: fakeSha('tiny-pr-4:head-2'), diff: diff('src/toolbar/tooltip.ts'), changedFiles: [file('src/toolbar/tooltip.ts')] },
    ],
  };
}
