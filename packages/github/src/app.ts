import { App, Octokit } from 'octokit';
import { repoSlug } from '@craftops/contracts';
import type { CiCheck, GitHubPort, RepoRef, WorkItem } from '@craftops/contracts';
import type { GitHubAppConfig } from './config';

type Issue = Awaited<ReturnType<Octokit['rest']['issues']['get']>>['data'];
type Pull = Awaited<ReturnType<Octokit['rest']['pulls']['get']>>['data'];
type RepoParams = { owner: string; repo: string };

const CLOSING_KEYWORD = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+([\w.-]+\/[\w.-]+)?#(\d+)\b/gi;

/** Issue numbers a PR body closes via GitHub closing keywords; references to other repositories are ignored. */
export function parseLinkedIssues(body: string | null | undefined, repo: RepoRef): number[] {
  const slug = repoSlug(repo).toLowerCase();
  const numbers = [...(body ?? '').matchAll(CLOSING_KEYWORD)].filter(([, target]) => !target || target.toLowerCase() === slug).map(([, , number]) => Number(number));
  return [...new Set(numbers)];
}

function toWorkItem(repo: RepoRef, issue: Issue, pull: Pull | null): WorkItem {
  return {
    kind: pull ? 'pull_request' : 'issue',
    number: issue.number,
    title: issue.title,
    body: issue.body ?? '',
    url: issue.html_url,
    state: issue.state === 'open' ? 'open' : 'closed',
    merged: pull?.merged ?? false,
    draft: pull?.draft ?? false,
    author: issue.user?.login ?? '',
    authorAssociation: issue.author_association ?? 'NONE',
    labels: issue.labels.flatMap((label) => (typeof label === 'string' ? label : (label.name ?? []))),
    assignees: (issue.assignees ?? []).map((assignee) => assignee.login),
    milestone: issue.milestone?.title ?? null,
    updatedAt: issue.updated_at,
    pr: pull && {
      headRef: pull.head.ref,
      headSha: pull.head.sha,
      // the head repository is null once a fork is deleted
      headRepo: pull.head.repo?.full_name ?? '',
      baseRef: pull.base.ref,
      baseSha: pull.base.sha,
      isFork: pull.head.repo?.id !== pull.base.repo.id,
      mergeable: pull.mergeable ?? null,
      linkedIssues: parseLinkedIssues(pull.body, repo),
      reviewRequested: (pull.requested_reviewers ?? []).map((reviewer) => reviewer.login),
    },
  };
}

const toCheckStatus = (pending: boolean, outcome: string | null): CiCheck['status'] =>
  pending ? 'pending' : outcome === 'success' ? 'passed' : outcome === 'skipped' || outcome === 'neutral' ? 'skipped' : 'failed';

/** Rejection handler: resolves to the fallback for the listed HTTP statuses and rethrows everything else, rate limits included. */
const onStatus =
  <F>(fallbacks: Record<number, F>) =>
  (error: unknown): F => {
    const status = (error as { status?: unknown } | null)?.status;
    if (typeof status === 'number' && status in fallbacks) return fallbacks[status] as F;
    throw error;
  };

function toRateLimitError(error: unknown): Error | null {
  const { status, message = '', response } = (error ?? {}) as { status?: number; message?: string; response?: { headers?: Record<string, string | number | undefined> } };
  const headers = response?.headers ?? {};
  const limited = status === 429 || (status === 403 && (headers['x-ratelimit-remaining'] === '0' || headers['retry-after'] !== undefined || /\bsecondary rate\b/i.test(message)));
  if (!limited) return null;
  const retryAfter = Number(headers['retry-after']);
  const reset = Number(headers['x-ratelimit-reset']);
  const retryAfterMs = retryAfter > 0 ? retryAfter * 1000 : reset > 0 ? Math.max(0, reset * 1000 - Date.now()) : 60_000;
  return Object.assign(new Error(`GitHub rate limit reached; retry in ${Math.ceil(retryAfterMs / 1000)}s`), { name: 'GitHubRateLimitError', retryAfterMs });
}

/** Registered after octokit's retry and throttling plugins, so it sees the error they finally give up with. */
const RateLimitAwareOctokit = Octokit.plugin((octokit) => {
  octokit.hook.error('request', (error) => {
    throw toRateLimitError(error) ?? error;
  });
});

// the scheduler owns backoff: a limit surfaces at once instead of sleeping inside a job (up to an hour for the primary limit)
const surfaceRateLimit = () => {};

// a 5xx can hide a create that landed, so creates are sent once; the caller looks for the result before trying again
const SEND_ONCE = { request: { retries: 0 } };

/** Shares in-flight and resolved lookups; a rejection is evicted so the next call tries again. */
function cached<K, V>(cache: Map<K, Promise<V>>, key: K, load: () => Promise<V>): Promise<V> {
  let entry = cache.get(key);
  if (!entry) {
    entry = load();
    cache.set(key, entry);
    entry.catch(() => cache.delete(key));
  }
  return entry;
}

export function createGitHubApp(config: GitHubAppConfig): GitHubPort {
  const app = new App({
    appId: config.appId,
    privateKey: config.privateKey,
    Octokit: RateLimitAwareOctokit.defaults({
      baseUrl: config.baseUrl,
      request: { fetch: config.fetch },
      retry: { doNotRetry: [400, 401, 403, 404, 410, 422, 429, 451] },
      throttle: { onRateLimit: surfaceRateLimit, onSecondaryRateLimit: surfaceRateLimit },
    }),
  });

  const botLogins = new Map<'app', Promise<string>>();
  // shortcut: an installation id is kept for the process lifetime, evict on 404 if reinstalling the app without a restart must work
  const installationIds = new Map<string, Promise<number>>();
  const clients = new Map<number, Promise<Octokit>>();

  const on = async (repo: RepoRef) => {
    const at: RepoParams = { owner: repo.owner, repo: repo.name };
    const installationId = config.installationId ?? (await cached(installationIds, repoSlug(repo).toLowerCase(), async () => (await app.octokit.rest.apps.getRepoInstallation(at)).data.id));
    return { at, gh: await cached(clients, installationId, () => app.getInstallationOctokit(installationId)) };
  };

  const withPull = async (gh: Octokit, at: RepoParams, repo: RepoRef, issue: Issue) =>
    toWorkItem(repo, issue, issue.pull_request ? (await gh.rest.pulls.get({ ...at, pull_number: issue.number })).data : null);

  const requiredContexts = async (gh: Octokit, at: RepoParams, branch: string) => {
    const info = await gh.rest.repos.getBranch({ ...at, branch }).then((response) => response.data, onStatus({ 403: null, 404: null }));
    const checks = info?.protection?.required_status_checks;
    return !checks || checks.enforcement_level === 'off' ? [] : [...checks.contexts, ...checks.checks.map((check) => check.context)];
  };

  const port: GitHubPort = {
    botLogin: () =>
      cached(botLogins, 'app', async () => {
        const slug = (await app.octokit.rest.apps.getAuthenticated()).data?.slug;
        if (!slug) throw new Error('GitHub did not return the app slug');
        return `${slug}[bot]`;
      }),

    async listRepos() {
      const repos: Array<RepoRef & { defaultBranch: string }> = [];
      const query = config.installationId ? { installationId: config.installationId } : undefined;
      for await (const { repository } of app.eachRepository.iterator(query)) {
        repos.push({ owner: repository.owner.login, name: repository.name, defaultBranch: repository.default_branch });
      }
      return repos;
    },

    async listWorkItems(repo, since) {
      const { gh, at } = await on(repo);
      // one listing covers issues and PRs; with `since` it also returns what was closed in the meantime
      const issues = await gh.paginate(gh.rest.issues.listForRepo, { ...at, state: since ? 'all' : 'open', since, per_page: 100 });
      return Promise.all(issues.map((issue) => withPull(gh, at, repo, issue)));
    },

    async getWorkItem(repo, number) {
      const { gh, at } = await on(repo);
      const issue = await gh.rest.issues.get({ ...at, issue_number: number }).then((response) => response.data, onStatus({ 404: null, 410: null }));
      return issue && withPull(gh, at, repo, issue);
    },

    async getChecks(repo, sha) {
      const { gh, at } = await on(repo);
      const [runs, combined, pulls] = await Promise.all([
        gh.paginate(gh.rest.checks.listForRef, { ...at, ref: sha, per_page: 100 }),
        // shortcut: first 100 status contexts only, paginate if one commit ever reports more
        gh.rest.repos.getCombinedStatusForRef({ ...at, ref: sha, per_page: 100 }),
        gh.paginate(gh.rest.repos.listPullRequestsAssociatedWithCommit, { ...at, commit_sha: sha, per_page: 100 }),
      ]);
      // shortcut: classic branch protection only, add the branch rules API when required checks move to rulesets
      const bases = [...new Set(pulls.map((pull) => pull.base.ref))];
      const required = new Set((await Promise.all(bases.map((branch) => requiredContexts(gh, at, branch)))).flat());
      return [
        ...runs.map((run) => ({ name: run.name, status: toCheckStatus(run.status !== 'completed', run.conclusion), url: run.html_url ?? run.details_url ?? null })),
        ...combined.data.statuses.map((status) => ({ name: status.context, status: toCheckStatus(status.state === 'pending', status.state), url: status.target_url ?? null })),
      ].map((check) => ({ ...check, required: required.has(check.name) }));
    },

    async getPullRequestDiff(repo, number) {
      const { gh, at } = await on(repo);
      const { data } = await gh.rest.pulls.get({ ...at, pull_number: number, mediaType: { format: 'diff' } });
      return data as unknown as string;
    },

    async isBranchProtected(repo, branch) {
      const { gh, at } = await on(repo);
      // fail closed: a branch whose protection cannot be read is treated as protected
      return gh.rest.repos.getBranch({ ...at, branch }).then((response) => response.data.protected, onStatus({ 404: false, 403: true }));
    },

    async gitAccess(repo) {
      const { gh, at } = await on(repo);
      // a cached token may be minutes from expiry; git gets a fresh one that outlives a long clone
      const [{ data }, auth] = await Promise.all([gh.rest.repos.get(at), gh.auth({ type: 'installation', refresh: true })]);
      const { token } = auth as { token: string };
      return { url: data.clone_url, authHeader: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}` };
    },

    async findOpenPrByHead(repo, headBranch) {
      const { gh, at } = await on(repo);
      const { data } = await gh.rest.pulls.list({ ...at, state: 'open', head: `${repo.owner}:${headBranch}`, per_page: 1 });
      const pull = data[0];
      return pull ? { number: pull.number, url: pull.html_url, headSha: pull.head.sha } : null;
    },

    async createDraftPr(repo, input) {
      const { gh, at } = await on(repo);
      const { data } = await gh.rest.pulls.create({ ...at, head: input.head, base: input.base, title: input.title, body: input.body, draft: true, ...SEND_ONCE });
      return { number: data.number, url: data.html_url };
    },

    async upsertComment(repo, number, input) {
      const { gh, at } = await on(repo);
      const tag = `<!-- ${input.marker} -->`;
      const body = input.body.includes(tag) ? input.body : `${input.body}\n\n${tag}`;
      const [bot, comments] = await Promise.all([port.botLogin(), gh.paginate(gh.rest.issues.listComments, { ...at, issue_number: number, per_page: 100 })]);
      const existing = comments.find((comment) => comment.user?.login === bot && comment.body?.includes(tag));
      const { data } = existing
        ? await gh.rest.issues.updateComment({ ...at, comment_id: existing.id, body })
        : await gh.rest.issues.createComment({ ...at, issue_number: number, body, ...SEND_ONCE });
      return { url: data.html_url };
    },
  };
  return port;
}
