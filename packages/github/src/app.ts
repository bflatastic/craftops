import { App, Octokit } from 'octokit';
import { repoSlug } from '@craftops/contracts';
import type { CiCheck, GitHubPort, RepoRef, WorkItem } from '@craftops/contracts';
import type { GitHubAppConfig, GitHubUserConfig } from './config';
import { createThreadReader } from './threads';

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
    createdAt: issue.created_at,
    updatedAt: issue.updated_at,
    pr: pull && {
      headRef: pull.head.ref,
      headSha: pull.head.sha,
      // the head repository is null once a fork is deleted
      headRepo: pull.head.repo?.full_name ?? '',
      baseRef: pull.base.ref,
      baseSha: pull.base.sha,
      isFork: pull.head.repo?.id !== pull.base.repo.id,
      maintainerCanModify: pull.maintainer_can_modify ?? false,
      mergeable: pull.mergeable ?? null,
      changedFiles: pull.changed_files,
      changedLines: (pull.additions ?? 0) + (pull.deletions ?? 0),
      linkedIssues: parseLinkedIssues(pull.body, repo),
      reviewRequested: (pull.requested_reviewers ?? []).map((reviewer) => reviewer.login),
    },
  };
}

const toCheckStatus = (pending: boolean, outcome: string | null): CiCheck['status'] =>
  pending ? 'pending' : outcome === 'success' ? 'passed' : outcome === 'skipped' || outcome === 'neutral' ? 'skipped' : 'failed';

const LOG_EXCERPT = 8000;
/** The part of a job's log that says why it failed: without colour codes and timestamps, the text up to the last error GitHub marked. */
const logExcerpt = (log: string): string => {
  // eslint-disable-next-line no-control-regex -- the escape character starts every colour code
  const text = log.replace(/\u001b\[[0-9;]*m/g, '').replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /gm, '');
  const marked = text.lastIndexOf('##[error]');
  const end = marked < 0 ? text.length : text.indexOf('\n', marked) + 1 || text.length;
  const start = Math.max(0, end - LOG_EXCERPT);
  // Long test runs can bury the original failure under thousands of successful checks.
  // Keep the cause as well as the final summary within the same prompt budget.
  if (start > 0) {
    const failure = text.slice(0, start).search(/^(?:thread [^\n]* panicked at |test [^\n]* \.\.\. FAILED\r?$|error\[E\d+\]:|##\[error\])/m);
    if (failure >= 0) {
      const cause = text.slice(failure, failure + 2500).trim() + '\n…\n';
      return cause + text.slice(start + cause.length, end).trim();
    }
  }
  return text.slice(start, end).trim();
};

/** Rejection handler: resolves to the fallback for the listed HTTP statuses and rethrows everything else, rate limits included. */
const onStatus =
  <F>(fallbacks: Record<number, F>) =>
  (error: unknown): F => {
    const status = (error as { status?: unknown } | null)?.status;
    if (typeof status === 'number' && status in fallbacks) return fallbacks[status] as F;
    throw error;
  };

// Stand-ins for a requirement that cannot be known. No check ever reports under these names, so each stays pending and required.
const REQUIRED_UNKNOWN_UNREADABLE = 'required checks unknown (cannot read branch protection)';
const REQUIRED_UNKNOWN_NO_PULL = 'required checks unknown (no pull request found for this commit)';

/** Required contexts when a protection lookup is refused: none where nothing is configured, unknown where the app may not look. */
function requiredWhenRefused(error: unknown): string[] {
  const refused = onStatus<string[]>({ 403: [REQUIRED_UNKNOWN_UNREADABLE], 404: [] })(error);
  // a plan without protected branches or rulesets answers 403 "Upgrade to GitHub …": nothing can be required there
  return /\bupgrade to github\b/i.test((error as Error).message) ? [] : refused;
}

function toRateLimitError(error: unknown): Error | null {
  type Headers = Record<string, string | number | undefined>;
  type GraphErrors = { type?: string }[];
  const { status, message = '', response, headers: graphHeaders, errors } = (error ?? {}) as {
    status?: number; message?: string; response?: { headers?: Headers; data?: { errors?: GraphErrors } }; headers?: Headers; errors?: GraphErrors;
  };
  const headers = response?.headers ?? graphHeaders ?? {};
  // GraphQL can report a rate limit inside an HTTP 200.
  const graphErrors = errors ?? response?.data?.errors;
  const limited = (Array.isArray(graphErrors) && graphErrors.some((e) => e?.type === 'RATE_LIMITED')) || status === 429 ||
    (status === 403 && (headers['x-ratelimit-remaining'] === '0' || headers['retry-after'] !== undefined || /\bsecondary rate\b/i.test(message)));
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

/** Consistent with GitHub's refusal responses, so the scheduler leaves the PR open. */
const mergeRefused = (message: string, status = 405) => Object.assign(new Error(message), { status });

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

type RepoList = Awaited<ReturnType<GitHubPort['listRepos']>>;

/** Who the port acts as. Everything else about the port is the same for both. */
interface Identity {
  /** true when this is a person's own account, whose pull requests are not all CraftOps's */
  personal: boolean;
  login(): Promise<string>;
  client(repo: RepoRef): Promise<Octokit>;
  listRepos(): Promise<RepoList>;
  /** a token git can clone and push with */
  gitToken(gh: Octokit): Promise<string>;
}

const clientFor = (config: { baseUrl?: string; fetch?: typeof fetch }) =>
  RateLimitAwareOctokit.defaults({
    baseUrl: config.baseUrl,
    request: { fetch: config.fetch },
    retry: { doNotRetry: [400, 401, 403, 404, 410, 422, 429, 451] },
    throttle: { onRateLimit: surfaceRateLimit, onSecondaryRateLimit: surfaceRateLimit },
  });

/** A dedicated GitHub App: it can only reach the repositories it is installed on. */
function appIdentity(config: GitHubAppConfig): Identity {
  const app = new App({ appId: config.appId, privateKey: config.privateKey, Octokit: clientFor(config) });
  // shortcut: an installation id is kept for the process lifetime, evict on 404 if reinstalling the app without a restart must work
  const installationIds = new Map<string, Promise<number>>();
  const clients = new Map<number, Promise<Octokit>>();
  return {
    personal: false,
    async login() {
      const slug = (await app.octokit.rest.apps.getAuthenticated()).data?.slug;
      if (!slug) throw new Error('GitHub did not return the app slug');
      return `${slug}[bot]`;
    },
    async client(repo) {
      const at: RepoParams = { owner: repo.owner, repo: repo.name };
      const installationId = config.installationId ?? (await cached(installationIds, repoSlug(repo).toLowerCase(), async () => (await app.octokit.rest.apps.getRepoInstallation(at)).data.id));
      return cached(clients, installationId, () => app.getInstallationOctokit(installationId));
    },
    async listRepos() {
      const repos: RepoList = [];
      const query = config.installationId ? { installationId: config.installationId } : undefined;
      for await (const { repository } of app.eachRepository.iterator(query)) {
        repos.push({ owner: repository.owner.login, name: repository.name, defaultBranch: repository.default_branch });
      }
      return repos;
    },
    // a cached token may be minutes from expiry; git gets a fresh one that outlives a long clone
    gitToken: async (gh) => ((await gh.auth({ type: 'installation', refresh: true })) as { token: string }).token,
  };
}

/**
 * The person signed in on this computer (the token of `gh auth token`). CraftOps then acts as that person:
 * GitHub no longer limits it to chosen repositories or to `agent/*` branches, only CraftOps's own gate does.
 */
function userIdentity(config: GitHubUserConfig): Identity {
  const gh = new (clientFor(config))({ auth: config.token });
  return {
    personal: true,
    login: async () => (await gh.rest.users.getAuthenticated()).data.login,
    client: async () => gh,
    async listRepos() {
      // everything the person can push to; each one stays disabled and read-only in CraftOps until it is enabled there
      const repos = await gh.paginate(gh.rest.repos.listForAuthenticatedUser, { sort: 'pushed', per_page: 100 });
      return repos.filter((repo) => !repo.archived && repo.permissions?.push).map((repo) => ({ owner: repo.owner.login, name: repo.name, defaultBranch: repo.default_branch }));
    },
    gitToken: async () => config.token,
  };
}

export const createGitHubApp = (config: GitHubAppConfig): GitHubPort => createPort(appIdentity(config));
export const createGitHubUser = (config: GitHubUserConfig): GitHubPort => createPort(userIdentity(config));

function createPort(identity: Identity): GitHubPort {
  const logins = new Map<'self', Promise<string>>();

  const on = async (repo: RepoRef) => ({ at: { owner: repo.owner, repo: repo.name } satisfies RepoParams, gh: await identity.client(repo) });

  const listIssues = (gh: Octokit, at: RepoParams, since?: string) =>
    gh.paginate(gh.rest.issues.listForRepo, { ...at, state: since ? 'all' : 'open', since, per_page: 100 });

  const withPull = async (gh: Octokit, at: RepoParams, repo: RepoRef, issue: Issue) =>
    toWorkItem(repo, issue, issue.pull_request ? (await gh.rest.pulls.get({ ...at, pull_number: issue.number })).data : null);

  /** Only the GraphQL API can take a pull request out of draft. */
  const undraft = async (gh: Octokit, pr: Pick<Pull, 'draft' | 'node_id'>) => {
    if (pr.draft) await gh.graphql('mutation ($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { clientMutationId } }', { id: pr.node_id });
  };

  /** Status-check contexts the branch requires, from classic protection and from rulesets. */
  const readRequiredContexts = async (gh: Octokit, at: RepoParams, branch: string) => {
    const sources = await Promise.all([
      gh.rest.repos.getBranch({ ...at, branch }).then(({ data }) => {
        const classic = data.protection?.required_status_checks;
        return !classic || classic.enforcement_level === 'off' ? [] : [...classic.contexts, ...classic.checks.map((check) => check.context)];
      }, requiredWhenRefused),
      gh
        .paginate(gh.rest.repos.getBranchRules, { ...at, branch, per_page: 100 })
        .then((rules) => rules.flatMap((rule) => (rule.type === 'required_status_checks' ? (rule.parameters?.required_status_checks ?? []).map((check) => check.context) : [])), requiredWhenRefused),
    ]);
    return sources.flat();
  };

  // Share only concurrent reads of the same branch rules. Checks and statuses
  // stay per commit, and the next pass always asks for fresh rules.
  const readingRules = new Map<string, Promise<string[]>>();
  const requiredContexts = (gh: Octokit, at: RepoParams, branch: string) => {
    const key = `${at.owner}/${at.repo}:${branch}`;
    const current = readingRules.get(key);
    if (current) return current;
    const pending = readRequiredContexts(gh, at, branch).finally(() => readingRules.delete(key));
    readingRules.set(key, pending);
    return pending;
  };

  const port: GitHubPort = {
    personal: identity.personal,
    botLogin: () => cached(logins, 'self', identity.login),
    listRepos: identity.listRepos,

    async listWorkItems(repo, since) {
      const { gh, at } = await on(repo);
      // one listing covers issues and PRs; with `since` it also returns what was closed in the meantime
      const issues = await listIssues(gh, at, since);
      return Promise.all(issues.map((issue) => withPull(gh, at, repo, issue)));
    },

    async listOpenTitles(repo) {
      const { gh, at } = await on(repo);
      return (await listIssues(gh, at)).filter((issue) => issue.state === 'open')
        .map(({ number, title, pull_request }) => ({ kind: pull_request ? 'pull_request' as const : 'issue' as const, number, title }));
    },

    async getWorkItem(repo, number) {
      const { gh, at } = await on(repo);
      const issue = await gh.rest.issues.get({ ...at, issue_number: number }).then((response) => response.data, onStatus({ 404: null, 410: null }));
      return issue && withPull(gh, at, repo, issue);
    },

    async getChecks(repo, sha, baseRef) {
      const { gh, at } = await on(repo);
      const [runs, combined, pulls] = await Promise.all([
        gh.paginate(gh.rest.checks.listForRef, { ...at, ref: sha, per_page: 100 }),
        // shortcut: first 100 status contexts only, paginate if one commit ever reports more
        gh.rest.repos.getCombinedStatusForRef({ ...at, ref: sha, per_page: 100 }),
        // a commit just pushed to a fork is not known here yet: no pull request, as for any commit of a fork
        gh.paginate(gh.rest.repos.listPullRequestsAssociatedWithCommit, { ...at, commit_sha: sha, per_page: 100 }).catch(onStatus({ 404: [] })),
      ]);
      const reported = [
        ...runs.map((run) => ({ name: run.name, status: toCheckStatus(run.status !== 'completed', run.conclusion), url: run.html_url ?? run.details_url ?? null })),
        ...combined.data.statuses.map((status) => ({ name: status.context, status: toCheckStatus(status.state === 'pending', status.state), url: status.target_url ?? null })),
      ];
      // GitHub links a commit to its pull request only inside one repository: for a fork's commit the caller's base branch stands in
      const bases = pulls.length ? [...new Set(pulls.map((pull) => pull.base.ref))] : baseRef ? [baseRef] : [];
      // shortcut: a required context is matched by name only, compare the reporting app too if look-alike checks ever matter
      const required = new Set(bases.length ? (await Promise.all(bases.map((branch) => requiredContexts(gh, at, branch)))).flat() : [REQUIRED_UNKNOWN_NO_PULL]);
      const names = new Set(reported.map((check) => check.name));
      return [
        ...reported.map((check) => ({ ...check, required: required.has(check.name) })),
        // a required check with no report yet is listed as pending, so the ones that did report never read as the whole requirement
        ...[...required].filter((name) => !names.has(name)).map((name) => ({ name, status: 'pending' as const, required: true, url: null })),
      ];
    },

    async getCheckLog(repo, url) {
      const job = /\/actions\/runs\/\d+\/job\/(\d+)/.exec(url)?.[1];
      if (!job) return null;
      const { gh, at } = await on(repo);
      const log: unknown = await gh.rest.actions.downloadJobLogsForWorkflowRun({ ...at, job_id: Number(job) }).then((response) => response.data, onStatus({ 404: null, 410: null }));
      if (typeof log === 'string') return logExcerpt(log);
      return log instanceof ArrayBuffer || log instanceof Uint8Array ? logExcerpt(new TextDecoder().decode(log)) : null;
    },

    async getPullRequestDiff(repo, number) {
      const { gh, at } = await on(repo);
      const { data } = await gh.rest.pulls.get({ ...at, pull_number: number, mediaType: { format: 'diff' } });
      return data as unknown as string;
    },

    async getIssueComments(repo, number) {
      const { gh, at } = await on(repo);
      const comments = await gh.paginate(gh.rest.issues.listComments, { ...at, issue_number: number, per_page: 100 });
      return comments.map((c) => ({ kind: 'comment' as const, author: c.user?.login ?? '', at: c.created_at, state: null, path: null, line: null, body: c.body ?? '' }));
    },

    getPullRequestThreads: createThreadReader(async (repo, query, variables) => {
      const { gh } = await on(repo);
      try {
        return await gh.graphql(query, variables);
      } catch (error) {
        throw toRateLimitError(error) ?? error;
      }
    }),

    async getPullRequestDiscussion(repo, number) {
      const { gh, at } = await on(repo);
      const [comments, reviews, onLines] = await Promise.all([
        port.getIssueComments(repo, number),
        gh.paginate(gh.rest.pulls.listReviews, { ...at, pull_number: number, per_page: 100 }),
        gh.paginate(gh.rest.pulls.listReviewComments, { ...at, pull_number: number, per_page: 100 }),
      ]);
      return [
        ...comments,
        // a review without text of its own only wraps its line comments, unless it approves or asks for changes
        ...reviews
          .filter((r) => r.body || r.state !== 'COMMENTED')
          .map((r) => ({ kind: 'review' as const, author: r.user?.login ?? '', at: r.submitted_at ?? '', state: r.state.toLowerCase(), path: null, line: null, body: r.body })),
        ...onLines.map((c) => ({ kind: 'line' as const, author: c.user?.login ?? '', at: c.created_at, state: null, path: c.path, line: c.line ?? c.original_line ?? null, body: c.body })),
      ].sort((a, b) => a.at.localeCompare(b.at));
    },

    async repliedBefore(repo, login, except) {
      const { gh } = await on(repo);
      // an app comments as "app/slug" in a search, a person under their login
      const self = (await port.botLogin()).replace(/^(.+)\[bot\]$/, 'app/$1');
      const { data } = await gh.rest.search.issuesAndPullRequests({ q: `user:${repo.owner} involves:${login} commenter:${self}`, per_page: 2 });
      const here = `/repos/${repoSlug(repo)}`.toLowerCase();
      return data.items.some((found) => found.number !== except || !found.repository_url.toLowerCase().endsWith(here));
    },

    async isBranchProtected(repo, branch) {
      const { gh, at } = await on(repo);
      // fail closed: a branch whose protection cannot be read is treated as protected
      return gh.rest.repos.getBranch({ ...at, branch }).then((response) => response.data.protected, onStatus({ 404: false, 403: true }));
    },

    async gitAccess(repo) {
      const { gh, at } = await on(repo);
      const [{ data }, token] = await Promise.all([gh.rest.repos.get(at), identity.gitToken(gh)]);
      return { url: data.clone_url, authHeader: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}` };
    },

    async markReadyForReview(repo, number) {
      const { gh, at } = await on(repo);
      await undraft(gh, (await gh.rest.pulls.get({ ...at, pull_number: number })).data);
    },

    async mergePullRequest(repo, number, sha, title, expectedBaseRef) {
      const { gh, at } = await on(repo);
      const { data: pr } = await gh.rest.pulls.get({ ...at, pull_number: number });
      if (pr.head.sha !== sha) throw mergeRefused('The reviewed head has changed.', 409);
      if (expectedBaseRef !== undefined && pr.base.ref !== expectedBaseRef) throw mergeRefused('The reviewed target branch has changed.', 409);
      if (pr.base.repo.allow_merge_commit === false) throw mergeRefused('This repository disables merge commits. CraftOps requires the original PR history.');
      await undraft(gh, pr);
      const commit_title = `Merge pull request #${number}${pr.head.repo ? ` from ${pr.head.repo.owner.login}/${pr.head.ref}` : ''}`;
      const commit_message = [title ?? pr.title, pr.body].filter(Boolean).join('\n\n');
      const { data } = await gh.rest.pulls.merge({ ...at, pull_number: number, sha, merge_method: 'merge', commit_title, commit_message, ...SEND_ONCE });
      if (!data.merged || !data.sha) throw mergeRefused(data.message || 'GitHub did not confirm a merge commit.');
      return data.sha;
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

    async deleteBranch(repo, branch, sha) {
      const { gh, at } = await on(repo);
      const ref = `heads/${branch}`;
      const tip = await gh.rest.git.getRef({ ...at, ref }).then((response) => response.data.object.sha, onStatus({ 404: null }));
      // gone already, or someone pushed to it since: those commits are in no pull request
      if (tip !== sha) return false;
      // deleting the base of an open pull request would close it, and an open one from this branch still needs it
      const [onto, from] = await Promise.all([
        gh.rest.pulls.list({ ...at, state: 'open', base: branch, per_page: 1 }),
        gh.rest.pulls.list({ ...at, state: 'open', head: `${at.owner}:${branch}`, per_page: 1 }),
      ]);
      if (onto.data.length || from.data.length) return false;
      await gh.rest.git.deleteRef({ ...at, ref, ...SEND_ONCE });
      return true;
    },

    async upsertComment(repo, number, input) {
      const { gh, at } = await on(repo);
      const tag = `<!-- ${input.marker} -->`;
      const body = input.body.includes(tag) ? input.body : `${input.body}\n\n${tag}`;
      const [bot, comments] = await Promise.all([port.botLogin(), gh.paginate(gh.rest.issues.listComments, { ...at, issue_number: number, per_page: 100 })]);
      const tags = [tag, ...(input.oldMarkers ?? []).map((marker) => `<!-- ${marker} -->`)];
      // the latest one: after an answer the review goes on in a new comment
      const existing = comments.findLast((comment) => comment.user?.login === bot && tags.some((known) => comment.body?.includes(known)));
      // a person wrote below it since: an edit would stay above what they wrote and tell nobody, so the new text becomes its own comment
      const answered = !!existing && comments.some((comment) => comment.user?.login !== bot && comment.user?.type !== 'Bot' && Date.parse(comment.created_at) > Date.parse(existing.created_at));
      if (!existing && input.unlessAnswered) {
        // shortcut: a commit's own date stands in for when it was pushed, so an old commit pushed late can hide a comment; read the timeline if that ever matters
        const { data: head } = await gh.rest.repos.getCommit({ ...at, ref: input.unlessAnswered });
        const since = Date.parse(head.commit.committer?.date ?? '');
        const answer = comments.findLast((comment) => comment.user?.login === bot && Date.parse(comment.created_at) > since);
        if (answer) return { url: answer.html_url, already: true };
      }
      const { data } = existing && !answered
        ? await gh.rest.issues.updateComment({ ...at, comment_id: existing.id, body })
        : await gh.rest.issues.createComment({ ...at, issue_number: number, body, ...SEND_ONCE });
      return { url: data.html_url };
    },
  };
  return port;
}
