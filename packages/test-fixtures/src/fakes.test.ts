import { describe, expect, it } from 'vitest';
import { ActivityEvent, Check, Finding, ROLE_OUTPUT, Repo, Run, Task, isTerminal } from '@craftops/contracts';
import type { AgentEvent, AgentRunRequest } from '@craftops/contracts';
import { buildDemoSeed, createDemoPorts, createFakeAdapter, createFakeGitHub, createFakeWorkspace, defaultOutput, tinyDemoSeed, workItemRefOf } from './index';
import type { DemoSeed } from './index';

const REPO = { owner: 'acme', name: 'app' };
const request = (role: AgentRunRequest['role'], prompt = 'Issue #7 in acme/app'): AgentRunRequest => ({
  runId: 'r1', role, model: 'm', cwd: null, readOnly: true, system: 's', prompt, outputSchema: {}, limits: { maxTurns: 1, timeoutMs: 1000, maxCostUsd: 1 }, resumeSession: null,
});
const context = (signal = new AbortController().signal) => {
  const events: AgentEvent[] = [];
  return { events, ctx: { signal, onEvent: (e: AgentEvent) => void events.push(e) } };
};

describe('fake GitHub', () => {
  it('lists open items plus whatever changed since, and closes linked issues on merge', async () => {
    let time = Date.UTC(2026, 0, 1);
    const gh = createFakeGitHub({ repos: [REPO], now: () => time });
    const issue = gh.addIssue(REPO, { title: 'Bug' });
    const pr = gh.addPr('acme/app', { title: 'Fix', pr: { linkedIssues: [issue.number] } });
    const since = new Date(time).toISOString();
    expect((await gh.listWorkItems(REPO)).map((i) => i.number)).toEqual([1, 2]);

    time += 1000;
    gh.merge(REPO, pr.number);
    expect(await gh.listWorkItems(REPO)).toEqual([]);
    expect((await gh.listWorkItems(REPO, since)).map((i) => [i.number, i.state, i.merged])).toEqual([[1, 'closed', false], [2, 'closed', true]]);
    // callers get copies: the fake's state cannot be changed through them
    (await gh.getWorkItem(REPO, 1))!.title = 'changed';
    expect(gh.item(REPO, 1).title).toBe('Bug');
    await expect(gh.listWorkItems({ owner: 'x', name: 'y' })).rejects.toThrow('Not Found');
  });

  it('records publications, finds an open PR by head and keeps one comment per marker', async () => {
    const gh = createFakeGitHub({ repos: [REPO], botLogin: 'bot[bot]' });
    const url = (await gh.gitAccess(REPO)).url;
    expect(url).toBe('https://github.invalid/acme/app.git');
    expect(await gh.findOpenPrByHead(REPO, 'craftops/x')).toBeNull();
    gh.recordPush(url, 'craftops/x', 'abc123');
    const pr = await gh.createDraftPr(REPO, { head: 'craftops/x', base: 'main', title: 'T', body: 'Closes #4' });
    expect(gh.item(REPO, pr.number)).toMatchObject({ draft: true, author: 'bot[bot]', pr: { headRef: 'craftops/x', headSha: 'abc123', linkedIssues: [4] } });
    gh.recordPush(url, 'craftops/x', 'def456');
    expect(await gh.findOpenPrByHead(REPO, 'craftops/x')).toEqual({ number: pr.number, url: pr.url, headSha: 'def456' });

    await gh.upsertComment(REPO, pr.number, { marker: 'm', body: 'one' });
    await gh.upsertComment(REPO, pr.number, { marker: 'm', body: 'two' });
    expect(gh.publications().map((c) => c.method)).toEqual(['createDraftPr', 'upsertComment', 'upsertComment']);
    expect(gh.calls.map((c) => c.method)).toEqual(['gitAccess', 'findOpenPrByHead', 'createDraftPr', 'findOpenPrByHead', 'upsertComment', 'upsertComment']);
    expect(await gh.isBranchProtected(REPO, 'main')).toBe(true);
    expect(await gh.isBranchProtected(REPO, 'craftops/x')).toBe(false);
    gh.protectBranch(REPO, 'craftops/x');
    expect(await gh.isBranchProtected(REPO, 'craftops/x')).toBe(true);
  });

  it('reports CI for pushed commits, plays its timeline, and lets a test break a call', async () => {
    let time = 0;
    const gh = createFakeGitHub({
      repos: [REPO], now: () => time, autoCi: { names: ['build'], passAfterMs: 100 },
      timeline: [{ atMs: 50, run: (api) => void api.addIssue(REPO, { title: 'Later' }) }, { atMs: 60, run: (api) => api.items(REPO).length > 1 }],
    });
    expect(await gh.getChecks(REPO, 'sha')).toEqual([]);
    gh.recordPush('https://github.invalid/acme/app.git', 'b', 'sha');
    expect(await gh.getChecks(REPO, 'sha')).toEqual([{ name: 'build', status: 'pending', required: true, url: null }]);
    expect(gh.items(REPO)).toHaveLength(0);
    time = 100;
    expect((await gh.getChecks(REPO, 'sha'))[0]!.status).toBe('passed');
    expect(gh.items(REPO).map((i) => i.title)).toEqual(['Later']);
    gh.setChecks(REPO, 'sha', [{ name: 'e2e', status: 'failed' }]);
    expect(await gh.getChecks(REPO, 'sha')).toEqual([{ name: 'e2e', status: 'failed', required: true, url: null }]);

    gh.intercept.listRepos = () => {
      throw new Error('boom');
    };
    await expect(gh.listRepos()).rejects.toThrow('boom');
    gh.intercept = {};
    expect(await gh.listRepos()).toEqual([{ ...REPO, defaultBranch: 'main' }]);
  });
});

describe('fake adapter', () => {
  it('answers with valid output by default and follows its script call by call', async () => {
    const adapter = createFakeAdapter('claude', { triage: [{ fail: { failureClass: 'rate_limit', retryAfterMs: 500 } }, { logs: ['a', 'b'], tools: [{ name: 'Read', summary: 'x.ts' }], usage: { costUsd: 0.5 } }] });
    for (const role of ['triage', 'implement', 'review'] as const) expect(ROLE_OUTPUT[role].safeParse(defaultOutput(request(role))).success).toBe(true);
    expect(workItemRefOf(request('triage', 'intro\nPull request #12 in a/b\nmore'))).toEqual({ number: 12, repo: 'a/b' });

    const first = await adapter.run(request('triage'), context().ctx);
    expect(first).toMatchObject({ status: 'failed', failureClass: 'rate_limit', retryAfterMs: 500, output: null });
    const { events, ctx } = context();
    const second = await adapter.run(request('triage'), ctx);
    expect(second).toMatchObject({ status: 'succeeded', usage: { costUsd: 0.5 }, output: { scope: ['src/issue-7/'] } });
    expect(events.map((e) => e.type)).toEqual(['tool', 'log', 'log', 'usage']);
    // the last step repeats; a resumed session keeps its id
    expect((await adapter.run({ ...request('triage'), resumeSession: 'kept' }, context().ctx)).sessionRef).toBe('kept');
    expect(adapter.calls).toHaveLength(3);
    expect(await adapter.available()).toMatchObject({ ok: true });
  });

  it('honours the abort signal, unless told to play a hung process', async () => {
    const adapter = createFakeAdapter('codex', { review: { delayMs: 10_000 }, triage: { until: new Promise((resolve) => setTimeout(resolve, 20)), ignoreAbort: true } });
    const controller = new AbortController();
    const pending = adapter.run(request('review'), context(controller.signal).ctx);
    expect(adapter.active).toBe(1);
    controller.abort();
    expect(await pending).toMatchObject({ status: 'cancelled', failureClass: 'cancelled' });
    expect(adapter.active).toBe(0);
    expect(await adapter.run(request('triage'), context(controller.signal).ctx)).toMatchObject({ status: 'succeeded' });
  });

  it('runs the side effect only for a run that succeeds', async () => {
    const seen: string[] = [];
    const adapter = createFakeAdapter('mock', { implement: [{ effect: (req) => void seen.push(req.runId), fail: { failureClass: 'timeout' } }, { effect: (req) => void seen.push(req.runId) }] });
    expect(await adapter.run(request('implement'), context().ctx)).toMatchObject({ status: 'timeout', failureClass: 'timeout' });
    await adapter.run({ ...request('implement'), runId: 'r2' }, context().ctx);
    expect(seen).toEqual(['r2']);
  });
});

describe('fake workspace', () => {
  it('keeps a worktree per task, commits scripted changes and records validations and pushes', async () => {
    const ws = createFakeWorkspace();
    const input = { taskId: 't1', repo: REPO, cloneUrl: 'u', authHeader: null, baseRef: 'main', branch: 'craftops/issue-3-x' };
    const opened = await ws.prepare(input);
    expect(opened.headSha).toBe(opened.baseSha);
    // like git: nothing to commit until something edits the worktree
    expect(await ws.commitAll(opened.path, 'feat: nothing')).toBeNull();
    ws.edit(opened.path);
    const commit = await ws.commitAll(opened.path, 'feat: x');
    expect(commit!.sha).not.toBe(opened.baseSha);
    expect(await ws.prepare(input)).toEqual({ ...opened, headSha: commit!.sha });
    const diff = await ws.diff(opened.path, opened.baseSha);
    expect(diff.files).toEqual([{ path: 'src/issue-3/change-1.ts', status: 'modified', additions: 1, deletions: 0 }]);
    expect(diff.patch).toContain('+++ b/src/issue-3/change-1.ts');

    ws.changes = () => null;
    expect(await ws.commitAll(opened.path, 'nothing')).toBeNull();
    expect(await ws.headSha(opened.path)).toBe(commit!.sha);

    const logs: string[] = [];
    const run = (runner: 'host' | 'container') => ws.validate(opened.path, [{ name: 'test', run: 'npm test', required: true, timeoutMinutes: 5 }], { runner, signal: new AbortController().signal, onLog: (line) => void logs.push(line) });
    expect(await run('host')).toEqual([expect.objectContaining({ name: 'test', status: 'passed' })]);
    expect(logs).toEqual(['$ npm test', 'test: passed']);
    await expect(run('container')).rejects.toThrow('No container runtime');

    const pushed: string[] = [];
    ws.onPush = (push) => void pushed.push(push.sha);
    expect(await ws.push(opened.path, { branch: input.branch, remoteUrl: 'u', authHeader: null })).toEqual({ sha: commit!.sha });
    expect(ws.pushes).toEqual([{ taskId: 't1', branch: input.branch, sha: commit!.sha, remoteUrl: 'u' }]);
    expect(pushed).toEqual([commit!.sha]);
    await ws.remove('t1');
    expect(ws.task('t1')).toBeUndefined();

    // inspection checkout of a PR head
    expect((await ws.prepare({ ...input, taskId: 't2', checkoutSha: 'feedface' })).headSha).toBe('feedface');
  });
});

describe('demo ports', () => {
  it('serves the seed, plays incoming happenings on its clock and simulates a provider rate limit', async () => {
    let time = Date.UTC(2026, 0, 1);
    const seed = tinyDemoSeed(time);
    const ports = createDemoPorts({ speed: 1000, seed, now: () => time });
    const slug = 'artcraft-demo/tinycraft';
    expect(ports.demoSeed).toBe(seed);
    expect((await ports.github.listWorkItems({ owner: 'artcraft-demo', name: 'tinycraft' })).map((i) => i.number)).toEqual([1, 2, 3, 4]);
    expect(await ports.github.getPullRequestDiff({ owner: 'artcraft-demo', name: 'tinycraft' }, 4)).toContain('src/toolbar/tooltip.ts');
    expect(await ports.github.getChecks({ owner: 'artcraft-demo', name: 'tinycraft' }, ports.github.item(slug, 4).pr!.headSha)).toEqual([{ name: 'build', status: 'passed', required: true, url: null }]);
    // the task seeded with existing work has a matching worktree
    expect(ports.workspace.task('tiny-3')).toMatchObject({ headSha: seed.tasks[2]!.headSha, files: [{ path: 'src/area-3/status.ts' }] });

    const triage = await ports.adapters.claude.run(request('triage', `Issue #1 in ${slug}`), context().ctx);
    expect(triage).toMatchObject({ status: 'succeeded', output: { scope: ['src/area-1/'], complexity: 'small' } });

    // 2.5 s into the demo at speed 1000: the new issue exists and codex is rate limited for a moment
    time += 3;
    await ports.github.listRepos();
    expect(ports.github.item(slug, 5).title).toBe('Add a keyboard shortcut for fit-to-screen');
    expect(await ports.adapters.codex.run(request('review', `Issue #1 in ${slug}`), context().ctx)).toMatchObject({ status: 'failed', failureClass: 'rate_limit' });
    time += 10;
    await ports.github.listRepos();
    expect(await ports.adapters.codex.run(request('review', `Issue #1 in ${slug}`), context().ctx)).toMatchObject({ status: 'succeeded', output: { verdict: 'approve' } });
    expect(ports.github.item(slug, 4).pr!.headSha).not.toBe(seed.tasks[3]!.headSha);
  });
});

describe.each<[string, (now: number) => DemoSeed]>([['tiny', tinyDemoSeed], ['full', buildDemoSeed]])('%s demo seed', (_name, build) => {
  const seed = build(Date.UTC(2026, 0, 15, 12));

  it('uses the contract shapes', () => {
    for (const repo of seed.repos) expect(Repo.parse(repo)).toEqual(repo);
    for (const task of seed.tasks) expect(Task.parse(task)).toEqual(task);
    for (const run of seed.runs) expect(Run.parse(run)).toEqual(run);
    for (const check of seed.checks) expect(Check.parse(check)).toEqual(check);
    for (const finding of seed.findings) expect(Finding.parse(finding)).toEqual(finding);
    for (const event of seed.events) expect(ActivityEvent.omit({ seq: true }).parse(event)).toEqual(event);
  });

  it('is consistent enough to load and run: unique ids, valid references, a GitHub item behind every task still in play', () => {
    const repos = new Set(seed.repos.map((r) => r.id));
    const tasks = new Map(seed.tasks.map((t) => [t.id, t]));
    for (const rows of [seed.repos, seed.tasks, seed.runs, seed.checks, seed.findings, seed.events]) expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
    expect(new Set(seed.tasks.map((t) => `${t.repoId}:${t.kind}:${t.number}`)).size).toBe(seed.tasks.length);

    for (const task of seed.tasks) {
      expect(repos.has(task.repoId), task.id).toBe(true);
      for (const dep of task.dependsOn) expect(tasks.has(dep), `${task.id} depends on ${dep}`).toBe(true);
      if (!isTerminal(task.state)) expect(seed.workItems.some((w) => w.repoId === task.repoId && w.item.number === task.number && (w.item.kind === 'issue') === (task.kind === 'issue')), `work item for ${task.id}`).toBe(true);
    }
    for (const row of [...seed.runs, ...seed.checks, ...seed.findings, ...seed.locks]) expect(tasks.has(row.taskId), row.taskId).toBe(true);
    for (const taskId of Object.keys(seed.artifacts)) expect(tasks.has(taskId), taskId).toBe(true);
    for (const event of seed.events) if (event.taskId !== null) expect(tasks.has(event.taskId), event.taskId).toBe(true);
    for (const lock of seed.locks) expect(isTerminal(tasks.get(lock.taskId)!.state), `lock of ${lock.taskId}`).toBe(false);
  });
});

describe('fakes work together like the real parts', () => {
  it('starts automatic CI for the head of a pull request, and again when the head moves', async () => {
    let time = 0;
    const gh = createFakeGitHub({ repos: [REPO], now: () => time, autoCi: { names: ['build'], passAfterMs: 100 } });
    const pr = gh.addPr(REPO, { title: 'Fix' });
    const status = async (sha: string) => (await gh.getChecks(REPO, sha)).map((c) => c.status);
    expect(await status(pr.pr!.headSha)).toEqual(['pending']);
    time = 100;
    expect(await status(pr.pr!.headSha)).toEqual(['passed']);
    const moved = gh.movePrHead(REPO, pr.number);
    expect(await status(moved)).toEqual(['pending']);
    // a commit nobody pushed has no CI, and neither has anything without autoCi
    expect(await status('unknown')).toEqual([]);
    const plain = createFakeGitHub({ repos: [REPO] });
    expect(await plain.getChecks(REPO, plain.addPr(REPO, { title: 'Fix' }).pr!.headSha)).toEqual([]);
  });

  it('leaves edits in the worktree only after a run that may write and succeeded', async () => {
    const ws = createFakeWorkspace();
    const opened = await ws.prepare({ taskId: 't1', repo: REPO, cloneUrl: 'u', authHeader: null, baseRef: 'main', branch: 'craftops/issue-3-x' });
    const adapter = createFakeAdapter('mock', { implement: [{ fail: { failureClass: 'timeout' } }, {}] }, ws);
    const run = (over: Partial<AgentRunRequest>) => adapter.run({ ...request('implement'), cwd: opened.path, ...over }, context().ctx);

    // the first run fails, the second may not write
    await run({ readOnly: false });
    await run({ readOnly: true });
    expect(ws.task('t1')!.dirty).toBe(false);
    expect(await ws.commitAll(opened.path, 'nothing')).toBeNull();
    await run({ readOnly: false });
    expect(ws.task('t1')!.dirty).toBe(true);
    expect(await ws.commitAll(opened.path, 'feat: x')).not.toBeNull();
    // a forced checkout of another commit throws uncommitted edits away
    ws.edit(opened.path);
    await ws.prepare({ taskId: 't1', repo: REPO, cloneUrl: 'u', authHeader: null, baseRef: 'main', branch: 'x', checkoutSha: 'abc1234' });
    expect(ws.task('t1')).toMatchObject({ headSha: 'abc1234', dirty: false });
  });
});
