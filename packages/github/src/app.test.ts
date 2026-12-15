import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { GitHubAppConfig } from './config';
import { createGitHubApp, createGitHubUser, parseLinkedIssues } from './app';

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const TOKEN = 'ghs_fakeInstallationToken';
const USER_TOKEN = 'gho_fakeUserToken';
const SHA = 'a'.repeat(40);
const repo = { owner: 'acme', name: 'widgets' };
const R = '/repos/acme/widgets';

interface Call {
  route: string;
  url: URL;
  body: any;
  headers: Headers;
}
interface Reply {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}
type Routes = Record<string, Reply | ((call: Call) => Reply)>;

/** A GitHub App (or, with `asUser`, a person's sign-in) wired to an in-memory API: canned replies per "METHOD /path", 404 for everything else, every call recorded. */
function setup(routes: Routes, config: Partial<GitHubAppConfig> = {}, asUser = false) {
  const calls: Call[] = [];
  const all: Routes = {
    'POST /app/installations/7/access_tokens': { status: 201, body: { token: TOKEN, expires_at: '2099-01-01T00:00:00Z', permissions: {}, repository_selection: 'selected' } },
    [`GET ${R}/installation`]: { body: { id: 7 } },
    'GET /app': { body: { id: 1, slug: 'craftops-test' } },
    ...routes,
  };
  const fakeFetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const call: Call = { route: `${init?.method} ${url.pathname}`, url, body: init?.body ? JSON.parse(String(init.body)) : undefined, headers: new Headers(init?.headers) };
    calls.push(call);
    const route = all[call.route] ?? { status: 404, body: { message: 'Not Found' } };
    const reply = typeof route === 'function' ? route(call) : route;
    const isText = typeof reply.body === 'string';
    const response = new Response(isText ? (reply.body as string) : JSON.stringify(reply.body), {
      status: reply.status ?? 200,
      headers: { 'content-type': isText ? 'application/vnd.github.diff; charset=utf-8' : 'application/json; charset=utf-8', ...reply.headers },
    });
    // octokit's paginator parses response.url, which a hand-built Response leaves empty
    return Object.defineProperty(response, 'url', { value: url.href });
  };
  const github = asUser
    ? createGitHubUser({ token: USER_TOKEN, fetch: fakeFetch as typeof fetch })
    : createGitHubApp({ appId: '1', privateKey, webhookSecret: 'unused', fetch: fakeFetch as typeof fetch, ...config });
  return { github, calls, count: (route: string) => calls.filter((call) => call.route === route).length };
}

const issue = (number: number, extra: Record<string, unknown> = {}) => ({
  number,
  title: `Item ${number}`,
  body: `Body ${number}`,
  html_url: `https://github.com/acme/widgets/issues/${number}`,
  state: 'open',
  user: { login: 'alice' },
  author_association: 'MEMBER',
  labels: [{ name: 'bug' }, 'good first issue'],
  assignees: [{ login: 'bob' }],
  milestone: { title: 'v1' },
  updated_at: '2026-12-01T00:00:00Z',
  ...extra,
});

const pull = (number: number, headRepo: { id: number; full_name: string } | null, extra: Record<string, unknown> = {}) => ({
  number,
  body: 'Fixes #1',
  merged: false,
  draft: true,
  mergeable: null,
  changed_files: 20, additions: 600, deletions: 200,
  head: { ref: 'feature', sha: SHA, repo: headRepo },
  base: { ref: 'main', sha: 'b'.repeat(40), repo: { id: 100, full_name: 'acme/widgets' } },
  requested_reviewers: [{ login: 'carol' }],
  ...extra,
});

describe('parseLinkedIssues', () => {
  it('reads closing keywords for this repository only', () => {
    const body = 'Fixes #12, closes ACME/Widgets#13 and resolved: #14.\nCloses other/repo#15. Fixes #12 again. See #16, prefixes #17, fix#18.';
    expect(parseLinkedIssues(body, repo)).toEqual([12, 13, 14]);
    expect(parseLinkedIssues(null, repo)).toEqual([]);
  });
});

describe('work items', () => {
  const routes: Routes = {
    [`GET ${R}/issues`]: {
      body: [
        issue(1),
        issue(2, { pull_request: {}, user: null, labels: [], assignees: null, milestone: null, body: null }),
        issue(3, { pull_request: {}, state: 'closed' }),
      ],
    },
    [`GET ${R}/pulls/2`]: { body: pull(2, { id: 100, full_name: 'acme/widgets' }) },
    [`GET ${R}/pulls/3`]: { body: pull(3, { id: 200, full_name: 'mallory/widgets' }, { merged: true, draft: false, mergeable: true, body: 'closes #4', requested_reviewers: [] }) },
  };

  it('reads the open roadmap index without hydrating every pull request', async () => {
    const { github, calls } = setup(routes);
    expect(await github.listOpenTitles!(repo)).toEqual([
      { kind: 'issue', number: 1, title: 'Item 1' },
      { kind: 'pull_request', number: 2, title: 'Item 2' },
    ]);
    expect(calls.some(({ route }) => route.includes('/pulls/'))).toBe(false);
  });

  it('maps an issue, a same-repo PR and a fork PR from a single listing', async () => {
    const { github, calls, count } = setup(routes);
    const [plain, sameRepo, fork] = await github.listWorkItems(repo);

    expect(plain).toEqual({
      kind: 'issue',
      number: 1,
      title: 'Item 1',
      body: 'Body 1',
      url: 'https://github.com/acme/widgets/issues/1',
      state: 'open',
      merged: false,
      draft: false,
      author: 'alice',
      authorAssociation: 'MEMBER',
      labels: ['bug', 'good first issue'],
      assignees: ['bob'],
      milestone: 'v1',
      updatedAt: '2026-12-01T00:00:00Z',
      pr: null,
    });
    expect(sameRepo).toMatchObject({ kind: 'pull_request', number: 2, body: '', author: '', labels: [], assignees: [], milestone: null, draft: true, merged: false });
    expect(sameRepo?.pr).toEqual({
      headRef: 'feature',
      headSha: SHA,
      headRepo: 'acme/widgets',
      baseRef: 'main',
      baseSha: 'b'.repeat(40),
      isFork: false,
      maintainerCanModify: false,
      mergeable: null,
      changedFiles: 20, changedLines: 800,
      linkedIssues: [1],
      reviewRequested: ['carol'],
    });
    expect(fork).toMatchObject({ kind: 'pull_request', number: 3, state: 'closed', merged: true, draft: false });
    expect(fork?.pr).toMatchObject({ headRepo: 'mallory/widgets', isFork: true, mergeable: true, linkedIssues: [4], reviewRequested: [] });

    const listing = calls.find((call) => call.route === `GET ${R}/issues`);
    expect(listing?.url.searchParams.get('state')).toBe('open');
    expect(listing?.url.searchParams.has('since')).toBe(false);
    expect(calls.filter((call) => call.route.startsWith(`GET ${R}/pulls/`))).toHaveLength(2);

    // the installation lookup and its client are reused across calls
    await github.listWorkItems(repo, '2026-12-01T00:00:00Z');
    const incremental = calls.findLast((call) => call.route === `GET ${R}/issues`);
    expect(incremental?.url.searchParams.get('state')).toBe('all');
    expect(incremental?.url.searchParams.get('since')).toBe('2026-12-01T00:00:00Z');
    expect(count(`GET ${R}/installation`)).toBe(1);
    expect(count('POST /app/installations/7/access_tokens')).toBe(1);
  });

  it('treats a PR whose fork was deleted as a fork', async () => {
    const { github } = setup({ [`GET ${R}/issues/2`]: { body: issue(2, { pull_request: {} }) }, [`GET ${R}/pulls/2`]: { body: pull(2, null) } });
    expect((await github.getWorkItem(repo, 2))?.pr).toMatchObject({ headRepo: '', isFork: true });
  });

  it('returns null for a missing work item', async () => {
    expect(await setup({}).github.getWorkItem(repo, 404)).toBeNull();
  });
});

describe('getChecks', () => {
  const run = (name: string, status: string, conclusion: string | null) => ({ name, status, conclusion, html_url: `https://ci.test/${name}`, details_url: null });
  const routes: Routes = {
    [`GET ${R}/commits/${SHA}/check-runs`]: {
      body: { total_count: 4, check_runs: [run('build', 'completed', 'success'), run('lint', 'in_progress', null), run('e2e', 'completed', 'timed_out'), run('docs', 'completed', 'skipped')] },
    },
    [`GET ${R}/commits/${SHA}/status`]: {
      body: {
        state: 'pending',
        sha: SHA,
        total_count: 3,
        url: 'https://api.github.com/status',
        statuses: [
          { context: 'deploy/preview', state: 'pending', target_url: null },
          { context: 'legacy-ci', state: 'success', target_url: 'https://ci.test/legacy' },
          { context: 'coverage', state: 'error', target_url: null },
        ],
      },
    },
    [`GET ${R}/commits/${SHA}/pulls`]: { body: [{ number: 2, base: { ref: 'main' } }] },
    [`GET ${R}/branches/main`]: {
      body: { name: 'main', protected: true, protection: { enabled: true, required_status_checks: { enforcement_level: 'non_admins', contexts: ['build'], checks: [{ context: 'legacy-ci', app_id: null }] } } },
    },
  };

  const BRANCH = `GET ${R}/branches/main`;
  const RULES = `GET ${R}/rules/branches/main`;
  const forbidden: Reply = { status: 403, body: { message: 'Resource not accessible by integration' } };
  const classic = (...contexts: string[]): Reply => ({ body: { name: 'main', protected: true, protection: { enabled: true, required_status_checks: { enforcement_level: 'non_admins', contexts, checks: [] } } } });
  const ruleset = (...contexts: string[]): Reply => ({
    body: [{ type: 'pull_request' }, { type: 'required_status_checks', parameters: { strict_required_status_checks_policy: false, required_status_checks: contexts.map((context) => ({ context })) } }],
  });
  /** The required entries getChecks returns with the given routes replaced; the seven reported checks stay the same. */
  const requiredWith = async (overrides: Routes) => {
    const checks = await setup({ ...routes, ...overrides }).github.getChecks(repo, SHA);
    expect(checks.slice(0, 7).map((check) => check.name)).toEqual(['build', 'lint', 'e2e', 'docs', 'deploy/preview', 'legacy-ci', 'coverage']);
    return checks.filter((check) => check.required);
  };
  const pending = (name: string) => ({ name, status: 'pending', required: true, url: null });
  const UNREADABLE = 'required checks unknown (cannot read branch protection)';

  it('combines check runs and commit statuses; every required check has reported and passed', async () => {
    expect(await setup(routes).github.getChecks(repo, SHA)).toEqual([
      { name: 'build', status: 'passed', required: true, url: 'https://ci.test/build' },
      { name: 'lint', status: 'pending', required: false, url: 'https://ci.test/lint' },
      { name: 'e2e', status: 'failed', required: false, url: 'https://ci.test/e2e' },
      { name: 'docs', status: 'skipped', required: false, url: 'https://ci.test/docs' },
      { name: 'deploy/preview', status: 'pending', required: false, url: null },
      { name: 'legacy-ci', status: 'passed', required: true, url: 'https://ci.test/legacy' },
      { name: 'coverage', status: 'failed', required: false, url: null },
    ]);
  });

  it('lists a required check that has not reported yet as pending', async () => {
    expect(await requiredWith({ [BRANCH]: classic('build', 'test') })).toEqual([{ name: 'build', status: 'passed', required: true, url: 'https://ci.test/build' }, pending('test')]);
  });

  it('shares only outstanding branch rule reads and always refreshes checks and statuses', async () => {
    const second = 'b'.repeat(40);
    const parallel = Object.fromEntries(Object.entries(routes).map(([route, reply]) => [route.replace(SHA, second), reply]));
    let context = 'first';
    const { github, count } = setup({ ...routes, ...parallel, [BRANCH]: () => classic(context), [RULES]: ruleset('security') }, {}, true);
    const both = await Promise.all([SHA, second].map((sha) => github.getChecks(repo, sha)));
    expect(both[0]).toEqual(both[1]);
    expect(both[0]).toContainEqual(pending('first'));
    expect(count(BRANCH)).toBe(1);
    expect(count(RULES)).toBe(1);
    context = 'next';
    expect(await github.getChecks(repo, SHA)).toContainEqual(pending('next'));
    expect(count(BRANCH)).toBe(2);
    expect(count(RULES)).toBe(2);
    for (const name of ['check-runs', 'status', 'pulls']) expect(count(`GET ${R}/commits/${SHA}/${name}`)).toBe(2);
  });

  it('reads required checks from rulesets as well as classic protection', async () => {
    expect(await requiredWith({ [BRANCH]: { body: { name: 'main', protected: false } }, [RULES]: ruleset('e2e', 'security') })).toEqual([
      { name: 'e2e', status: 'failed', required: true, url: 'https://ci.test/e2e' },
      pending('security'),
    ]);
    expect((await requiredWith({ [BRANCH]: classic('build'), [RULES]: ruleset('build', 'docs') })).map((check) => check.name)).toEqual(['build', 'docs']);
  });

  it('holds the result back when protection cannot be read', async () => {
    expect(await requiredWith({ [BRANCH]: forbidden })).toEqual([pending(UNREADABLE)]);
    expect(await requiredWith({ [BRANCH]: classic('build', 'test'), [RULES]: forbidden })).toEqual([expect.objectContaining({ name: 'build', status: 'passed' }), pending('test'), pending(UNREADABLE)]);
    expect(await requiredWith({ [`GET ${R}/commits/${SHA}/pulls`]: { body: [] } })).toEqual([pending('required checks unknown (no pull request found for this commit)')]);
  });

  it("takes the base branch from the caller for a fork's commit, which GitHub links to no pull request", async () => {
    const checks = await setup({ ...routes, [`GET ${R}/commits/${SHA}/pulls`]: { body: [] } }).github.getChecks(repo, SHA, 'main');
    expect(checks.filter((check) => check.required).map((check) => check.name)).toEqual(['build', 'legacy-ci']);
    // a commit pushed to the fork a moment ago: GitHub does not know it in this repository yet
    const justPushed = await setup({ ...routes, [`GET ${R}/commits/${SHA}/pulls`]: { status: 404, body: { message: 'Not Found' } } }).github.getChecks(repo, SHA, 'main');
    expect(justPushed).toEqual(checks);
  });

  it('requires nothing when no protection is configured', async () => {
    const notFound: Reply = { status: 404, body: { message: 'Not Found' } };
    expect(await requiredWith({ [BRANCH]: notFound, [RULES]: notFound })).toEqual([]);
    expect(await requiredWith({ [BRANCH]: { body: { name: 'main', protected: false } }, [RULES]: { body: [] } })).toEqual([]);
    // a plan without rulesets refuses the lookup, which is not the same as hiding a requirement
    const planGated: Reply = { status: 403, body: { message: 'Upgrade to GitHub Pro or make this repository public to enable this feature.' } };
    expect(await requiredWith({ [BRANCH]: { body: { name: 'main', protected: false } }, [RULES]: planGated })).toEqual([]);
  });

  it('does not turn a rate limit into an answer about required checks', async () => {
    const limited: Reply = { status: 403, body: { message: 'API rate limit exceeded' }, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 60) } };
    let blocked = true;
    const { github } = setup({ ...routes, [RULES]: () => blocked ? limited : ruleset('recovered') });
    await expect(github.getChecks(repo, SHA)).rejects.toMatchObject({ name: 'GitHubRateLimitError' });
    blocked = false;
    expect(await github.getChecks(repo, SHA)).toContainEqual(pending('recovered'));
  });
});

describe('GitHub review threads', () => {
  const url = 'https://github.com/acme/widgets/pull/7#discussion_r42';
  const thread = (id: string, body = '_⚠️ Potential issue_ | _🟠 Major_', login = 'coderabbitai', type = 'Bot') => ({
    id, isResolved: false, isOutdated: false, path: 'src/index.ts', line: 3,
    comments: { nodes: [{ author: { __typename: type, login }, url, body }] },
  });
  const pullPage = (nodes: unknown[], totalCount = nodes.length, cursor: string | null = null) => ({
    headRefOid: SHA, baseRefName: 'main',
    reviewThreads: { totalCount, nodes, pageInfo: { hasNextPage: cursor !== null, endCursor: cursor } },
  });
  const data = (repository: Record<string, unknown>) => ({ body: { data: { repository } } });

  it('batches PRs, pages only unfinished results and returns only active root comments with verified identity', async () => {
    const entries = [
      thread('major'), thread('critical', '\n\n_🔴 Critical_\n\nDetails', 'coderabbitai[bot]'),
      thread('human', '_🔴 Critical_', 'coderabbitai', 'User'), thread('bot', '_🔴 Critical_', 'someone-else'),
      thread('quoted', 'Looks good\n\n_🔴 Critical_'), thread('minor', '_⚠️ Potential issue_\n_🟡 Minor_'),
    ];
    const { github, calls, count } = setup({
      'POST /graphql': ({ body: { variables } }) => variables.after0
        ? data({ pr0: pullPage(entries, 8) })
        : data({ pr0: pullPage([{ ...thread('resolved'), isResolved: true }, { ...thread('old'), isOutdated: true }], 8, 'cursor'), pr1: pullPage([]) }),
    });
    const [open, none] = await Promise.all([github.getPullRequestThreads!(repo, 7, SHA, 'main'), github.getPullRequestThreads!(repo, 8)]);
    expect(none).toEqual([]);
    expect(open[0]).toEqual({ id: 'major', author: 'coderabbitai', isBot: true, severity: 'major', url, path: 'src/index.ts', line: 3 });
    expect(open.map((t) => t.severity)).toEqual(['major', 'critical', 'unknown', 'unknown', 'unknown', 'minor']);
    expect(count('POST /graphql')).toBe(2);
    const [first, next] = calls.filter((c) => c.route === 'POST /graphql');
    expect(first!.body.variables).toEqual({ owner: repo.owner, name: repo.name, n0: 7, n1: 8, after0: null, after1: null });
    expect(first!.body.query).toContain('comments(first: 1)');
    expect(first!.body.query).not.toContain('mutation');
    expect(next!.body.variables).toEqual({ owner: repo.owner, name: repo.name, n0: 7, after0: 'cursor' });
  });

  it('rejects missing, partial, oversized and outdated results instead of clearing a PR', async () => {
    const pulls = [
      null, pullPage([null]), pullPage([{}]), pullPage([], 1), pullPage([], 501, 'more'),
      { ...pullPage([]), headRefOid: 'other' }, { ...pullPage([]), baseRefName: 'release' },
      pullPage([{ ...thread('no comment'), comments: { nodes: [] } }]),
    ];
    const { github, count } = setup({
      'POST /graphql': ({ body: { variables } }) => data(Object.fromEntries(
        Object.keys(variables).filter((k) => /^n\d+$/.test(k)).map((k) => [`pr${k.slice(1)}`, pulls[variables[k] - 1]]),
      )),
    }, {}, true);
    const results = await Promise.allSettled(pulls.map((_, i) => github.getPullRequestThreads!(repo, i + 1, SHA, 'main')));
    expect(results.every((result) => result.status === 'rejected')).toBe(true);
    expect(count('POST /graphql')).toBe(2);
  });

  it('keeps siblings usable when one alias fails and refreshes threads on subsequent calls', async () => {
    let errors = [{ path: ['repository', 'pr0', 'reviewThreads'], message: 'Unavailable' }];
    const { github, count } = setup({
      'POST /graphql': () => ({ body: { data: { repository: { pr0: pullPage([]), pr1: pullPage([thread('open')]) } }, ...(errors.length && { errors }) } }),
    }, {}, true);
    const outcomes = await Promise.allSettled([7, 8].map((n) => github.getPullRequestThreads!(repo, n)));
    expect(outcomes).toMatchObject([{ status: 'rejected' }, { status: 'fulfilled', value: [{ id: 'open' }] }]);
    errors = [];
    expect(await github.getPullRequestThreads!(repo, 8)).toEqual([]);
    expect(count('POST /graphql')).toBe(2);
  });

  it('surfaces GraphQL rate limits and stops queued requests for the same repository', async () => {
    const { github, count } = setup({
      'POST /graphql': { body: { errors: [{ type: 'RATE_LIMITED', message: 'Slow down' }] }, headers: { 'retry-after': '120' } },
    }, {}, true);
    const results = await Promise.allSettled(Array.from({ length: 9 }, (_, i) => github.getPullRequestThreads!(repo, i + 1)));
    for (const result of results) expect(result).toMatchObject({ status: 'rejected', reason: { name: 'GitHubRateLimitError', retryAfterMs: 120_000 } });
    expect(count('POST /graphql')).toBe(1);
  });
});

describe('reads', () => {
  it('keeps the first failure and final summary when a long Actions log arrives as bytes', async () => {
    const log = ['Setup', "thread 'slider' panicked at src/slider.rs:17", 'assertion failed: value <= 1', 'test layout ... ok\n'.repeat(1000), '##[error]Process completed with exit code 1.', 'Cleanup'].join('\n');
    const { github } = setup({ [`GET ${R}/actions/jobs/42/logs`]: { body: log, headers: { 'content-type': 'application/octet-stream' } } });
    const excerpt = await github.getCheckLog(repo, 'https://github.com/acme/widgets/actions/runs/7/job/42');
    expect(excerpt).toContain("thread 'slider' panicked at src/slider.rs:17\nassertion failed: value <= 1");
    expect(excerpt).toMatch(/##\[error\]Process completed with exit code 1\.$/);
    expect(excerpt!.length).toBeLessThanOrEqual(8000);
  });

  it('reads the end of a failed job’s log, up to its last error and without colour codes or timestamps', async () => {
    const line = (text: string) => `2026-01-01T10:00:00.1234567Z ${text}`;
    const log = [line('x'.repeat(9000)), line('\u001b[1m\u001b[91merror\u001b[0m: clamp-like pattern'), line('##[error]Process completed with exit code 1.'), line('Post job cleanup.')].join('\n');
    const { github, calls } = setup({ [`GET ${R}/actions/jobs/42/logs`]: { body: log } });
    const excerpt = await github.getCheckLog(repo, 'https://github.com/acme/widgets/actions/runs/7/job/42');
    expect(excerpt).toMatch(/^x+\nerror: clamp-like pattern\n##\[error\]Process completed with exit code 1\.$/);
    expect(excerpt!.length).toBeLessThanOrEqual(8000);
    // a check that is no Actions job has no log to ask for, and a log that is gone is no error
    expect(await github.getCheckLog(repo, 'https://sonarcloud.io/dashboard?id=widgets')).toBeNull();
    expect(await github.getCheckLog(repo, 'https://github.com/acme/widgets/actions/runs/7/job/43')).toBeNull();
    expect(calls.filter((call) => call.route.includes('/actions/')).map((call) => call.route)).toEqual([`GET ${R}/actions/jobs/42/logs`, `GET ${R}/actions/jobs/43/logs`]);
  });

  it('requests the diff media type', async () => {
    const { github } = setup({
      [`GET ${R}/pulls/2`]: ({ headers }) => (headers.get('accept')?.includes('diff') ? { body: 'diff --git a/x b/x\n' } : { status: 500, body: { message: 'expected the diff media type' } }),
    });
    expect(await github.getPullRequestDiff(repo, 2)).toBe('diff --git a/x b/x\n');
  });

  it('reads the comments of an issue without asking for reviews, which an issue does not have', async () => {
    const { github, calls } = setup({ [`GET ${R}/issues/7/comments`]: { body: [{ user: { login: 'riley' }, created_at: '2026-12-03T00:00:00Z', body: 'Version 2.3.' }, { user: null, created_at: '2026-12-04T00:00:00Z', body: null }] } });
    expect(await github.getIssueComments(repo, 7)).toEqual([
      { kind: 'comment', author: 'riley', at: '2026-12-03T00:00:00Z', state: null, path: null, line: null, body: 'Version 2.3.' },
      { kind: 'comment', author: '', at: '2026-12-04T00:00:00Z', state: null, path: null, line: null, body: '' },
    ]);
    expect(calls.filter((call) => call.route.includes('/pulls/'))).toEqual([]);
  });

  it('reads what was said on a pull request, oldest first: comments, reviews and comments on lines', async () => {
    const { github } = setup({
      [`GET ${R}/issues/2/comments`]: { body: [{ user: { login: 'bob' }, created_at: '2026-12-03T00:00:00Z', body: 'Any news?' }] },
      [`GET ${R}/pulls/2/reviews`]: {
        body: [
          { user: { login: 'carol' }, submitted_at: '2026-12-02T00:00:00Z', state: 'CHANGES_REQUESTED', body: 'Needs a test.' },
          { user: { login: 'carol' }, submitted_at: '2026-12-02T00:00:01Z', state: 'COMMENTED', body: '' },
          { user: null, submitted_at: '2026-12-04T00:00:00Z', state: 'APPROVED', body: '' },
        ],
      },
      [`GET ${R}/pulls/2/comments`]: { body: [{ user: { login: 'carol' }, created_at: '2026-12-01T00:00:00Z', path: 'src/a.ts', line: null, original_line: 7, body: 'Off by one.' }] },
    });
    expect(await github.getPullRequestDiscussion(repo, 2)).toEqual([
      { kind: 'line', author: 'carol', at: '2026-12-01T00:00:00Z', state: null, path: 'src/a.ts', line: 7, body: 'Off by one.' },
      { kind: 'review', author: 'carol', at: '2026-12-02T00:00:00Z', state: 'changes_requested', path: null, line: null, body: 'Needs a test.' },
      { kind: 'comment', author: 'bob', at: '2026-12-03T00:00:00Z', state: null, path: null, line: null, body: 'Any news?' },
      { kind: 'review', author: '', at: '2026-12-04T00:00:00Z', state: 'approved', path: null, line: null, body: '' },
    ]);
  });

  it('knows whether the account answered a person before, in another thread of the same owner', async () => {
    const found = (number: number, slug = 'acme/widgets') => ({ number, repository_url: `https://api.github.com/repos/${slug}` });
    const asked = async (items: unknown[], asUser = false) => {
      const { github, calls } = setup({ 'GET /search/issues': { body: { total_count: items.length, incomplete_results: false, items } }, 'GET /user': { body: { login: 'me' } } }, {}, asUser);
      return { replied: await github.repliedBefore(repo, 'mika', 9), q: calls.find((call) => call.route === 'GET /search/issues')!.url.searchParams.get('q') };
    };
    // the pull request being answered does not count: its own review comment would always be found
    expect(await asked([found(9)], true)).toEqual({ replied: false, q: 'user:acme involves:mika commenter:me' });
    expect((await asked([found(9), found(4)], true)).replied).toBe(true);
    expect((await asked([found(9, 'acme/other')], true)).replied).toBe(true);
    expect(await asked([])).toEqual({ replied: false, q: 'user:acme involves:mika commenter:app/craftops-test' });
  });

  it('reports branch protection and fails closed when it cannot be read', async () => {
    const { github } = setup({
      [`GET ${R}/branches/main`]: { body: { name: 'main', protected: true } },
      [`GET ${R}/branches/agent/issue-1`]: { body: { name: 'agent/issue-1', protected: false } },
      [`GET ${R}/branches/secret`]: { status: 403, body: { message: 'Resource not accessible by integration' } },
    });
    expect(await github.isBranchProtected(repo, 'main')).toBe(true);
    expect(await github.isBranchProtected(repo, 'agent/issue-1')).toBe(false);
    expect(await github.isBranchProtected(repo, 'does-not-exist')).toBe(false);
    expect(await github.isBranchProtected(repo, 'secret')).toBe(true);
  });

  it('surfaces rate limits as GitHubRateLimitError instead of a protection answer or a retry', async () => {
    const reset = String(Math.floor(Date.now() / 1000) + 120);
    const { github, count } = setup({
      [`GET ${R}/branches/main`]: { status: 403, body: { message: 'API rate limit exceeded' }, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset } },
      [`GET ${R}/branches/busy`]: { status: 429, body: { message: 'You have exceeded a secondary rate limit' }, headers: { 'retry-after': '30' } },
    });
    const primary = await github.isBranchProtected(repo, 'main').catch((error: unknown) => error);
    expect(primary).toMatchObject({ name: 'GitHubRateLimitError' });
    expect((primary as { retryAfterMs: number }).retryAfterMs).toBeGreaterThan(100_000);
    expect((primary as { retryAfterMs: number }).retryAfterMs).toBeLessThanOrEqual(120_000);

    await expect(github.isBranchProtected(repo, 'busy')).rejects.toMatchObject({ name: 'GitHubRateLimitError', retryAfterMs: 30_000 });
    expect(count(`GET ${R}/branches/busy`)).toBe(1);
  });

  it('lists the repositories of the configured installation', async () => {
    const { github, count } = setup(
      { 'GET /installation/repositories': { body: { total_count: 1, repositories: [{ name: 'widgets', owner: { login: 'acme' }, default_branch: 'main' }] } } },
      { installationId: 7 },
    );
    expect(await github.listRepos()).toEqual([{ owner: 'acme', name: 'widgets', defaultBranch: 'main' }]);
    expect(count(`GET ${R}/installation`)).toBe(0);
  });

  it('caches the bot login', async () => {
    const { github, count } = setup({});
    expect(await github.botLogin()).toBe('craftops-test[bot]');
    expect(await github.botLogin()).toBe('craftops-test[bot]');
    expect(count('GET /app')).toBe(1);
  });

  it('signed in as a person: acts with that token alone and offers only repositories it can push to', async () => {
    const mine = (name: string, extra: Record<string, unknown> = {}) => ({ name, owner: { login: 'acme' }, default_branch: 'main', archived: false, permissions: { push: true }, ...extra });
    const { github, calls } = setup(
      {
        'GET /user': { body: { login: 'ada' } },
        'GET /user/repos': { body: [mine('widgets'), mine('old', { archived: true }), mine('upstream', { permissions: { push: false } })] },
        [`GET ${R}`]: { body: { clone_url: 'https://github.com/acme/widgets.git' } },
      },
      {},
      true,
    );
    expect(github.personal).toBe(true);
    expect(await github.botLogin()).toBe('ada');
    expect(await github.listRepos()).toEqual([{ owner: 'acme', name: 'widgets', defaultBranch: 'main' }]);
    expect((await github.gitAccess(repo)).authHeader).toBe(`Authorization: Basic ${Buffer.from(`x-access-token:${USER_TOKEN}`).toString('base64')}`);
    // no app, no installation: every call carries the person's token
    expect(calls.map((call) => call.route)).toEqual(['GET /user', 'GET /user/repos', `GET ${R}`]);
    for (const call of calls) expect(call.headers.get('authorization')).toBe(`token ${USER_TOKEN}`);
  });

  it('hands git a basic auth header and a URL without the token', async () => {
    const { github } = setup({ [`GET ${R}`]: { body: { clone_url: 'https://github.com/acme/widgets.git' } } });
    const access = await github.gitAccess(repo);
    expect(access.url).toBe('https://github.com/acme/widgets.git');
    expect(access.url).not.toContain(TOKEN);
    expect(access.authHeader).toBe(`Authorization: Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString('base64')}`);
  });
});

describe('publication', () => {
  it.each([false, true])('preserves the reviewed head in a merge commit for community and CraftOps PRs (personal sign-in: %s)', async (personal) => {
    const mergeSha = 'c'.repeat(40);
    const { github, calls } = setup({
      [`GET ${R}/pulls/9`]: { body: pull(9, null, { node_id: 'PR_node', title: 'Fix the rulers (#7)', body: 'Closes #7', head: { sha: SHA, ref: 'fix-rulers', repo: { owner: { login: 'ada' } } } }) },
      'POST /graphql': { body: { data: { markPullRequestReadyForReview: { clientMutationId: null } } } },
      [`PUT ${R}/pulls/9/merge`]: { body: { merged: true, sha: mergeSha } },
    }, {}, personal);
    expect(await github.mergePullRequest(repo, 9, SHA, null, 'main')).toBe(mergeSha);
    const changing = calls.filter((call) => call.route === 'POST /graphql' || call.route.startsWith('PUT'));
    expect(changing.map((call) => call.route)).toEqual(['POST /graphql', `PUT ${R}/pulls/9/merge`]);
    expect(changing[0]!.body.variables).toEqual({ id: 'PR_node' });
    const required = { sha: SHA, merge_method: 'merge', commit_title: 'Merge pull request #9 from ada/fix-rulers' };
    expect(changing[1]!.body).toEqual({ ...required, commit_message: 'Fix the rulers (#7)\n\nCloses #7' });

    await github.mergePullRequest(repo, 9, SHA, 'fix: Ruler labels at high zoom');
    expect(calls.at(-1)!.body).toEqual({ ...required, commit_message: 'fix: Ruler labels at high zoom\n\nCloses #7' });
  });

  it.each([
    ['disabled merge commits', { base: { repo: { allow_merge_commit: false } } }, 405],
    ['a new head', { head: { sha: 'd'.repeat(40) } }, 409],
  ] as const)('leaves a draft untouched when it detects %s', async (_, extra, status) => {
    const { github, calls } = setup({ [`GET ${R}/pulls/9`]: { body: pull(9, null, extra) } }, {}, true);
    await expect(github.mergePullRequest(repo, 9, SHA, null)).rejects.toMatchObject({ status });
    expect(calls.map((call) => call.route)).toEqual([`GET ${R}/pulls/9`]);
  });

  it('rejects a retargeted PR before undrafting or merging, even at the exact reviewed head', async () => {
    const { github, calls } = setup({ [`GET ${R}/pulls/9`]: { body: pull(9, null) } }, {}, true);
    await expect(github.mergePullRequest(repo, 9, SHA, null, 'release')).rejects.toMatchObject({ status: 409, message: expect.stringContaining('target branch') });
    expect(calls.map((call) => call.route)).toEqual([`GET ${R}/pulls/9`]);
  });

  it.each([405, 200])('never switches methods or declares success when a merge is refused (HTTP %s)', async (status) => {
    const { github, calls } = setup({
      [`GET ${R}/pulls/9`]: { body: pull(9, null, { draft: false, title: 'Rulers', body: null }) },
      [`PUT ${R}/pulls/9/merge`]: { status, body: { merged: false, message: 'Linear history is required' } },
    });
    await expect(github.mergePullRequest(repo, 9, SHA, null)).rejects.toMatchObject({ status: 405 });
    expect(calls.filter((c) => c.route.startsWith('PUT')).map((c) => c.body)).toEqual([
      { sha: SHA, merge_method: 'merge', commit_title: 'Merge pull request #9', commit_message: 'Rulers' },
    ]);
  });

  it('deletes a branch only while it is at the given commit and no open pull request needs it', async () => {
    // octokit sends the slash of a ref encoded
    const REF = `${R}/git/ref/heads%2Ffix-rulers`;
    const DELETE = `DELETE ${R}/git/refs/heads%2Ffix-rulers`;
    const at = (sha: string): Routes => ({ [`GET ${REF}`]: { body: { ref: 'refs/heads/fix-rulers', object: { sha } } }, [DELETE]: { body: {} } });
    const pulls = (open: (url: URL) => boolean): Routes => ({ [`GET ${R}/pulls`]: ({ url }) => ({ body: open(url) ? [{ number: 12 }] : [] }) });

    const clean = setup({ ...at(SHA), ...pulls(() => false) });
    expect(await clean.github.deleteBranch(repo, 'fix-rulers', SHA)).toBe(true);
    expect(clean.count(DELETE)).toBe(1);
    // both ways an open pull request can need it were asked about
    expect(clean.calls.filter((call) => call.route === `GET ${R}/pulls`).map((call) => [call.url.searchParams.get('state'), call.url.searchParams.get('base'), call.url.searchParams.get('head')])).toEqual([['open', 'fix-rulers', null], ['open', null, 'acme:fix-rulers']]);

    const cases: Array<[string, Routes]> = [
      ['someone pushed to it since', { ...at('f'.repeat(40)), ...pulls(() => false) }],
      ['it is gone already', pulls(() => false)],
      ['an open pull request builds on it', { ...at(SHA), ...pulls((url) => url.searchParams.get('base') === 'fix-rulers') }],
      ['an open pull request comes from it', { ...at(SHA), ...pulls((url) => url.searchParams.get('head') === 'acme:fix-rulers') }],
    ];
    for (const [why, routes] of cases) {
      const { github, count } = setup(routes);
      expect(await github.deleteBranch(repo, 'fix-rulers', SHA), why).toBe(false);
      expect(count(DELETE), why).toBe(0);
    }
  });

  it('takes a draft out of draft, and leaves a pull request that is already ready alone', async () => {
    for (const draft of [true, false]) {
      const { github, calls } = setup({
        [`GET ${R}/pulls/9`]: { body: { number: 9, draft, node_id: 'PR_node' } },
        'POST /graphql': { body: { data: { markPullRequestReadyForReview: { clientMutationId: null } } } },
      });
      await github.markReadyForReview(repo, 9);
      expect(calls.filter((call) => call.route === 'POST /graphql').map((call) => call.body.variables)).toEqual(draft ? [{ id: 'PR_node' }] : []);
    }
  });

  it('finds an open PR by head branch', async () => {
    const { github, calls } = setup({
      [`GET ${R}/pulls`]: ({ url }) => ({ body: url.searchParams.get('head') === 'acme:agent/issue-1' ? [{ number: 9, html_url: 'https://github.com/acme/widgets/pull/9', head: { sha: SHA } }] : [] }),
    });
    expect(await github.findOpenPrByHead(repo, 'agent/issue-1')).toEqual({ number: 9, url: 'https://github.com/acme/widgets/pull/9', headSha: SHA });
    expect(await github.findOpenPrByHead(repo, 'agent/issue-2')).toBeNull();
    expect(calls.at(-1)?.url.searchParams.get('state')).toBe('open');
  });

  it('always opens pull requests as drafts', async () => {
    const { github, calls } = setup({ [`POST ${R}/pulls`]: { status: 201, body: { number: 9, html_url: 'https://github.com/acme/widgets/pull/9' } } });
    const input = { head: 'agent/issue-1', base: 'main', title: 'fix: thing', body: 'Fixes #1', draft: false };
    expect(await github.createDraftPr(repo, input)).toEqual({ number: 9, url: 'https://github.com/acme/widgets/pull/9' });
    expect(calls.at(-1)?.body).toEqual({ head: 'agent/issue-1', base: 'main', title: 'fix: thing', body: 'Fixes #1', draft: true });
  });

  it('creates the marked comment once, then updates it', async () => {
    const tag = '<!-- craftops:review -->';
    // someone else quoting the marker must not be taken for the bot's comment
    const comments = [{ id: 1, user: { login: 'mallory' }, body: `quoting ${tag}`, html_url: 'https://github.com/acme/widgets/pull/9#issuecomment-1' }];
    const { github, count } = setup({
      [`GET ${R}/issues/9/comments`]: () => ({ body: comments }),
      [`POST ${R}/issues/9/comments`]: ({ body }) => {
        const created = { id: 2, user: { login: 'craftops-test[bot]' }, body: body.body, html_url: 'https://github.com/acme/widgets/pull/9#issuecomment-2' };
        comments.push(created);
        return { status: 201, body: created };
      },
      [`PATCH ${R}/issues/comments/2`]: ({ body }) => ({ body: Object.assign(comments[1] as object, { body: body.body }) }),
    });

    const first = await github.upsertComment(repo, 9, { marker: 'craftops:review', body: 'first' });
    const second = await github.upsertComment(repo, 9, { marker: 'craftops:review', body: 'second' });

    expect(first).toEqual({ url: 'https://github.com/acme/widgets/pull/9#issuecomment-2' });
    expect(second).toEqual(first);
    expect(comments.map((comment) => comment.body)).toEqual([`quoting ${tag}`, `second\n\n${tag}`]);
    expect(count(`POST ${R}/issues/9/comments`)).toBe(1);
    expect(count(`PATCH ${R}/issues/comments/2`)).toBe(1);

    // a renamed marker still finds the comment written under the old one, and the old marker goes with the old body
    expect(await github.upsertComment(repo, 9, { marker: 'review', oldMarkers: ['craftops:review'], body: 'third' })).toEqual(first);
    expect(comments[1]?.body).toBe('third\n\n<!-- review -->');
    expect(count(`POST ${R}/issues/9/comments`)).toBe(1);
  });

  it('answers below a person’s reply with a new comment, and keeps that one up to date', async () => {
    const tag = '<!-- review -->';
    const comment = (id: number, login: string, created_at: string, body: string, type = 'User') => ({ id, user: { login, type }, body, created_at, html_url: `https://github.com/acme/widgets/pull/9#issuecomment-${id}` });
    const comments = [comment(1, 'craftops-test[bot]', '2026-12-01T00:00:00Z', `first review\n\n${tag}`), comment(2, 'checks[bot]', '2026-12-02T00:00:00Z', 'Build passed.', 'Bot')];
    const { github, count } = setup({
      [`GET ${R}/issues/9/comments`]: () => ({ body: comments }),
      [`PATCH ${R}/issues/comments/1`]: ({ body }) => ({ body: Object.assign(comments[0] as object, { body: body.body }) }),
      [`POST ${R}/issues/9/comments`]: ({ body }) => {
        const created = comment(4, 'craftops-test[bot]', '2026-12-04T00:00:00Z', body.body as string);
        comments.push(created);
        return { status: 201, body: created };
      },
      [`PATCH ${R}/issues/comments/4`]: ({ body }) => ({ body: Object.assign(comments[3] as object, { body: body.body }) }),
    });

    // only a bot wrote since: the comment is updated where it is
    expect(await github.upsertComment(repo, 9, { marker: 'review', body: 'second review' })).toEqual({ url: 'https://github.com/acme/widgets/pull/9#issuecomment-1' });
    comments.push(comment(3, 'mika', '2026-12-03T00:00:00Z', 'Both points are addressed.'));
    expect(await github.upsertComment(repo, 9, { marker: 'review', body: 'third review' })).toEqual({ url: 'https://github.com/acme/widgets/pull/9#issuecomment-4' });
    expect(await github.upsertComment(repo, 9, { marker: 'review', body: 'fourth review' })).toEqual({ url: 'https://github.com/acme/widgets/pull/9#issuecomment-4' });
    expect(comments.map((c) => c.body)).toEqual([`second review\n\n${tag}`, 'Build passed.', 'Both points are addressed.', `fourth review\n\n${tag}`]);
    expect(count(`POST ${R}/issues/9/comments`)).toBe(1);
  });

  it('posts no second comment on a commit the account already commented on', async () => {
    const comment = (id: number, login: string, created_at: string) => ({ id, user: { login }, body: 'Thanks, two things.', created_at, html_url: `https://github.com/acme/widgets/pull/9#issuecomment-${id}` });
    // the account's owner, or another tool of theirs, wrote comment 2 by hand: it carries no marker
    const comments = [comment(1, 'mallory', '2026-12-03T00:00:00Z'), comment(2, 'craftops-test[bot]', '2026-12-02T00:00:00Z')];
    const { github, count } = setup({
      [`GET ${R}/issues/9/comments`]: () => ({ body: comments }),
      [`GET ${R}/commits/old`]: { body: { sha: 'old', commit: { committer: { date: '2026-12-01T00:00:00Z' } } } },
      [`GET ${R}/commits/new`]: { body: { sha: 'new', commit: { committer: { date: '2026-12-02T12:00:00Z' } } } },
      [`POST ${R}/issues/9/comments`]: ({ body }) => {
        const created = { ...comment(3, 'craftops-test[bot]', '2026-12-04T00:00:00Z'), body: body.body };
        comments.push(created);
        return { status: 201, body: created };
      },
      [`PATCH ${R}/issues/comments/3`]: ({ body }) => ({ body: Object.assign(comments[2] as object, { body: body.body }) }),
    });

    expect(await github.upsertComment(repo, 9, { marker: 'review', body: 'first', unlessAnswered: 'old' })).toEqual({ url: 'https://github.com/acme/widgets/pull/9#issuecomment-2', already: true });
    expect(count(`POST ${R}/issues/9/comments`)).toBe(0);
    // a commit that came after that comment has not been answered; someone else's later comment does not count
    expect(await github.upsertComment(repo, 9, { marker: 'review', body: 'second', unlessAnswered: 'new' })).toEqual({ url: 'https://github.com/acme/widgets/pull/9#issuecomment-3' });
    // from then on the marked comment is the one kept up to date, whatever else the account says
    expect(await github.upsertComment(repo, 9, { marker: 'review', body: 'third', unlessAnswered: 'old' })).toEqual({ url: 'https://github.com/acme/widgets/pull/9#issuecomment-3' });
    expect(comments[2]?.body).toBe('third\n\n<!-- review -->');
    expect(count(`POST ${R}/issues/9/comments`)).toBe(1);
  });
});
