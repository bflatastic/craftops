import { createHash } from 'node:crypto';
import { repoSlug } from '@craftops/contracts';
import type { CiCheck, DiscussionEntry, GitHubPort, RepoRef, WorkItem } from '@craftops/contracts';

/** Deterministic 40-hex id that looks like a commit sha. */
export const fakeSha = (seed: string): string => createHash('sha1').update(seed).digest('hex');
/** A promise that never settles: simulates a process that died mid-call. */
export const hang = (): Promise<never> => new Promise<never>(() => {});

type Target = RepoRef | string;
export type ItemInput = Partial<Omit<WorkItem, 'pr' | 'kind'>> & { title: string; pr?: Partial<NonNullable<WorkItem['pr']>>; diff?: string; discussion?: DiscussionEntry[] };

export interface FakeGitHubSeed {
  botLogin?: string;
  /** act as a person's own account instead of a dedicated app login */
  personal?: boolean;
  repos: Array<RepoRef & { defaultBranch?: string; gitUrl?: string; issues?: ItemInput[]; prs?: ItemInput[] }>;
  now?: () => number;
  /** a pushed commit, and the head of every pull request, reports these checks as pending, then passed after `passAfterMs` */
  autoCi?: { names: string[]; passAfterMs: number };
  /** scripted future activity; a step runs once `atMs` has elapsed and is retried while it returns false */
  timeline?: Array<{ atMs: number; run: (gh: FakeGitHub) => boolean | void }>;
}

export interface FakeGitHub extends GitHubPort {
  addIssue(repo: Target, input: ItemInput): WorkItem;
  addPr(repo: Target, input: ItemInput): WorkItem;
  /** adds a complete item as-is (demo data) */
  addItem(repo: Target, item: WorkItem, diff?: string | null): WorkItem;
  setDiff(repo: Target, number: number, diff: string): void;
  /** the account has answered this person somewhere before */
  markReplied(login: string): void;
  /** someone writes a comment on an issue or pull request */
  say(repo: Target, number: number, author: string, body: string): void;
  item(repo: Target, number: number): WorkItem;
  items(repo: Target): WorkItem[];
  update(repo: Target, number: number, patch: Partial<Omit<WorkItem, 'pr'>>): void;
  close(repo: Target, number: number): void;
  /** what a human does on GitHub, and what `mergePullRequest` ends in */
  merge(repo: Target, number: number): void;
  movePrHead(repo: Target, number: number, sha?: string): string;
  /** when a commit was made; one without a time counts as newer than every comment */
  commitAt(repo: Target, sha: string, at: string): void;
  setChecks(repo: Target, sha: string, checks: Array<Partial<CiCheck> & { name: string }>): void;
  /** what `getCheckLog` answers for the check with this url */
  setCheckLog(url: string, log: string): void;
  protectBranch(repo: Target, branch: string): void;
  /** the branches `deleteBranch` removed, in order */
  deletedBranches(repo: Target): string[];
  /** wire to the workspace's push so PR heads and automatic CI follow pushed commits */
  recordPush(remoteUrl: string, branch: string, sha: string): void;
  /** every port call, in order */
  readonly calls: Array<{ method: keyof GitHubPort; args: unknown[] }>;
  /** calls that changed something on GitHub */
  publications(): Array<{ method: keyof GitHubPort; args: unknown[] }>;
  /** runs before/after the real behaviour of a port method; throw or `hang()` to simulate an outage or crash */
  intercept: Partial<Record<keyof GitHubPort, (phase: 'before' | 'after') => unknown>>;
}

interface RepoState {
  ref: RepoRef;
  defaultBranch: string;
  gitUrl: string;
  items: Map<number, WorkItem>;
  diffs: Map<number, string>;
  discussions: Map<number, DiscussionEntry[]>;
  checks: Map<string, CiCheck[]>;
  protectedBranches: Set<string>;
  heads: Map<string, string>;
  deletedBranches: string[];
  commitTimes: Map<string, string>;
  comments: Map<string, string>;
  /** per comment key: when the latest comment was created, and how many there are */
  posted: Map<string, { at: string; count: number }>;
}

const PUBLISHING: ReadonlyArray<keyof GitHubPort> = ['createDraftPr', 'markReadyForReview', 'upsertComment', 'mergePullRequest', 'deleteBranch'];

export function createFakeGitHub(seed: FakeGitHubSeed): FakeGitHub {
  const now = seed.now ?? Date.now;
  const startedAt = now();
  const bot = seed.botLogin ?? 'craftops-test[bot]';
  const repos = new Map<string, RepoState>();
  const pushedAt = new Map<string, number>();
  const checkLogs = new Map<string, string>();
  const timeline = [...(seed.timeline ?? [])].sort((a, b) => a.atMs - b.atMs);
  const calls: FakeGitHub['calls'] = [];
  const repliedTo = new Set<string>();

  const state = (target: Target): RepoState => {
    const found = repos.get(typeof target === 'string' ? target : repoSlug(target));
    if (!found) throw new Error(`Not Found: ${typeof target === 'string' ? target : repoSlug(target)}`);
    return found;
  };
  const iso = () => new Date(now()).toISOString();
  const nextNumber = (r: RepoState) => Math.max(0, ...r.items.keys()) + 1;
  const touch = (item: WorkItem) => void (item.updatedAt = iso());
  /** automatic CI starts when a commit first shows up */
  const ciStarts = (sha: string) => void (pushedAt.has(sha) || pushedAt.set(sha, now()));

  function add(target: Target, kind: WorkItem['kind'], input: ItemInput): WorkItem {
    const r = state(target);
    const slug = repoSlug(r.ref);
    const number = input.number ?? nextNumber(r);
    const { pr, diff, discussion, ...rest } = input;
    const item: WorkItem = {
      kind, number, body: '', url: `https://github.invalid/${slug}/${kind === 'issue' ? 'issues' : 'pull'}/${number}`, state: 'open', merged: false, draft: false,
      author: 'octo-contributor', authorAssociation: 'CONTRIBUTOR', labels: [], assignees: [], milestone: null, createdAt: iso(), updatedAt: iso(),
      ...rest,
      pr: kind === 'issue' ? null : {
        headRef: `feature-${number}`, headSha: fakeSha(`${slug}#${number}:head`), headRepo: slug, baseRef: r.defaultBranch, baseSha: fakeSha(`${slug}:${r.defaultBranch}`),
        isFork: false, maintainerCanModify: false, mergeable: true, linkedIssues: [], reviewRequested: [], ...pr,
      },
    };
    r.items.set(number, item);
    if (item.pr) ciStarts(item.pr.headSha);
    if (diff !== undefined) r.diffs.set(number, diff);
    if (discussion) r.discussions.set(number, discussion);
    return item;
  }

  const get = (target: Target, number: number): WorkItem => {
    const item = state(target).items.get(number);
    if (!item) throw new Error(`Not Found: #${number}`);
    return item;
  };
  const openPr = (r: RepoState, head: string) => [...r.items.values()].find((i) => i.pr?.headRef === head && i.state === 'open' && i.pr.headRepo === repoSlug(r.ref));

  const port: GitHubPort = {
    personal: seed.personal,
    botLogin: async () => bot,
    listRepos: async () => [...repos.values()].map((r) => ({ ...r.ref, defaultBranch: r.defaultBranch })),
    listWorkItems: async (repo, since) => structuredClone([...state(repo).items.values()].filter((i) => (since === undefined ? i.state === 'open' : i.updatedAt > since))),
    getWorkItem: async (repo, number) => structuredClone(state(repo).items.get(number) ?? null),
    async getChecks(repo, sha) {
      const explicit = state(repo).checks.get(sha);
      if (explicit) return structuredClone(explicit);
      const pushed = pushedAt.get(sha);
      if (!seed.autoCi || pushed === undefined) return [];
      const status = now() - pushed >= seed.autoCi.passAfterMs ? 'passed' : 'pending';
      return seed.autoCi.names.map((name) => ({ name, status, required: true, url: null }));
    },
    getCheckLog: async (_repo, url) => checkLogs.get(url) ?? null,
    getPullRequestDiff: async (repo, number) =>
      state(repo).diffs.get(number) ?? `diff --git a/src/pr-${number}.ts b/src/pr-${number}.ts\n--- a/src/pr-${number}.ts\n+++ b/src/pr-${number}.ts\n@@ -1 +1,2 @@\n export {};\n+// change at ${get(repo, number).pr?.headSha}\n`,
    getPullRequestDiscussion: async (repo, number) => structuredClone(state(repo).discussions.get(number) ?? []),
    getIssueComments: async (repo, number) => structuredClone(state(repo).discussions.get(number) ?? []).filter((said) => said.kind === 'comment'),
    repliedBefore: async (_repo, login) => repliedTo.has(login),
    isBranchProtected: async (repo, branch) => branch === state(repo).defaultBranch || state(repo).protectedBranches.has(branch),
    gitAccess: async (repo) => ({ url: state(repo).gitUrl, authHeader: null }),
    async findOpenPrByHead(repo, headBranch) {
      const pr = openPr(state(repo), headBranch);
      return pr ? { number: pr.number, url: pr.url, headSha: pr.pr!.headSha } : null;
    },
    async createDraftPr(repo, input) {
      const r = state(repo);
      const linkedIssues = [...input.body.matchAll(/\b(?:closes|fixes|resolves) #(\d+)/gi)].map((m) => Number(m[1]));
      const pr = add(repo, 'pull_request', {
        title: input.title, body: input.body, author: bot, authorAssociation: 'NONE', draft: true,
        pr: { headRef: input.head, headSha: r.heads.get(input.head) ?? '', baseRef: input.base, linkedIssues },
      });
      return { number: pr.number, url: pr.url };
    },
    async markReadyForReview(repo, number) {
      get(repo, number).draft = false;
    },
    async mergePullRequest(repo, number, sha, _title, expectedBaseRef) {
      // as GitHub does when the head moved after the caller looked
      if (get(repo, number).pr?.headSha !== sha) throw Object.assign(new Error('Head branch was modified. Review and try the merge again.'), { status: 409 });
      if (expectedBaseRef && get(repo, number).pr?.baseRef !== expectedBaseRef) throw Object.assign(new Error('The target branch changed.'), { status: 409 });
      api.merge(repo, number);
      return fakeSha(`${repoSlug(repo)}#${number}:merge:${sha}`);
    },
    async deleteBranch(repo, branch, sha) {
      const r = state(repo);
      const inUse = [...r.items.values()].some((i) => i.pr && i.state === 'open' && (i.pr.baseRef === branch || (i.pr.headRef === branch && !i.pr.isFork)));
      // a branch nobody pushed here is where its pull request left it
      if (r.deletedBranches.includes(branch) || (r.heads.get(branch) ?? sha) !== sha || inUse) return false;
      r.heads.delete(branch);
      r.deletedBranches.push(branch);
      return true;
    },
    async upsertComment(repo, number, input) {
      const item = get(repo, number);
      const r = state(repo);
      const key = `${number}:${input.marker}`;
      const since = input.unlessAnswered === undefined || r.comments.has(key) ? undefined : r.commitTimes.get(input.unlessAnswered);
      if (since !== undefined && r.discussions.get(number)?.some((said) => said.kind === 'comment' && said.author === bot && said.at > since)) return { url: `${item.url}#comment-earlier`, already: true };
      r.comments.set(key, input.body);
      // as on GitHub: once a person wrote below the comment, the text becomes a new one
      const last = r.posted.get(key);
      const fresh = !last || !!r.discussions.get(number)?.some((said) => said.kind === 'comment' && said.author !== bot && said.at > last.at);
      const count = (last?.count ?? 0) + (fresh ? 1 : 0);
      if (fresh) r.posted.set(key, { at: iso(), count });
      return { url: `${item.url}#comment-${input.marker}${count > 1 ? `-${count}` : ''}` };
    },
  };

  const api = {} as FakeGitHub;
  for (const method of Object.keys(port) as Array<keyof GitHubPort>) {
    const impl = port[method] as (...args: unknown[]) => Promise<unknown>;
    // `personal` is a value, not a call: wrapped, it would read as true for every sign-in
    if (typeof impl !== 'function') {
      (api as unknown as Record<string, unknown>)[method] = impl;
      continue;
    }
    (api as unknown as Record<string, unknown>)[method] = async (...args: unknown[]) => {
      // due steps run once; one that returns false stays and is tried again on the next call
      for (let i = 0; i < timeline.length && now() - startedAt >= timeline[i]!.atMs; ) {
        if (timeline[i]!.run(api) === false) i++;
        else timeline.splice(i, 1);
      }
      calls.push({ method, args });
      await api.intercept[method]?.('before');
      const result = await impl(...args);
      await api.intercept[method]?.('after');
      return result;
    };
  }

  Object.assign(api, {
    calls,
    intercept: {},
    publications: () => calls.filter((c) => PUBLISHING.includes(c.method)),
    addIssue: (repo: Target, input: ItemInput) => add(repo, 'issue', input),
    addPr: (repo: Target, input: ItemInput) => add(repo, 'pull_request', input),
    addItem: (repo: Target, { kind, pr, ...rest }: WorkItem, diff?: string | null) => add(repo, kind, { ...rest, ...(pr && { pr }), ...(typeof diff === 'string' && { diff }) }),
    setDiff: (repo: Target, number: number, diff: string) => void state(repo).diffs.set(number, diff),
    markReplied: (login: string) => void repliedTo.add(login),
    /** someone writes a comment on an issue or pull request */
    say(repo: Target, number: number, author: string, body: string) {
      const r = state(repo);
      r.discussions.set(number, [...(r.discussions.get(number) ?? []), { kind: 'comment', author, at: iso(), state: null, path: null, line: null, body }]);
      touch(get(repo, number));
    },
    commitAt: (repo: Target, sha: string, at: string) => void state(repo).commitTimes.set(sha, at),
    item: get,
    items: (repo: Target) => [...state(repo).items.values()],
    update(repo: Target, number: number, patch: Partial<Omit<WorkItem, 'pr'>>) {
      touch(Object.assign(get(repo, number), patch));
    },
    close(repo: Target, number: number) {
      touch(Object.assign(get(repo, number), { state: 'closed' }));
    },
    merge(repo: Target, number: number) {
      const item = get(repo, number);
      if (!item.pr) throw new Error(`#${number} is not a pull request`);
      touch(Object.assign(item, { state: 'closed', merged: true }));
      // GitHub closes the issues a merged PR links
      for (const n of item.pr.linkedIssues) {
        const issue = state(repo).items.get(n);
        if (issue) touch(Object.assign(issue, { state: 'closed' }));
      }
    },
    movePrHead(repo: Target, number: number, sha?: string) {
      const item = get(repo, number);
      if (!item.pr) throw new Error(`#${number} is not a pull request`);
      item.pr.headSha = sha ?? fakeSha(`${item.pr.headSha}:next`);
      ciStarts(item.pr.headSha);
      touch(item);
      return item.pr.headSha;
    },
    setChecks(repo: Target, sha: string, checks: Array<Partial<CiCheck> & { name: string }>) {
      state(repo).checks.set(sha, checks.map((c) => ({ status: 'passed', required: true, url: null, ...c })));
    },
    setCheckLog(url: string, log: string) {
      checkLogs.set(url, log);
    },
    deletedBranches: (repo: Target) => [...state(repo).deletedBranches],
    protectBranch(repo: Target, branch: string) {
      state(repo).protectedBranches.add(branch);
    },
    recordPush(remoteUrl: string, branch: string, sha: string) {
      const r = [...repos.values()].find((x) => x.gitUrl === remoteUrl);
      if (!r) return;
      r.heads.set(branch, sha);
      ciStarts(sha);
      const pr = openPr(r, branch);
      if (pr?.pr && pr.pr.headSha !== sha) {
        pr.pr.headSha = sha;
        touch(pr);
      }
    },
  } satisfies Omit<FakeGitHub, keyof GitHubPort>);

  for (const { defaultBranch = 'main', gitUrl, issues = [], prs = [], ...ref } of seed.repos) {
    const slug = repoSlug(ref);
    repos.set(slug, { ref, defaultBranch, gitUrl: gitUrl ?? `https://github.invalid/${slug}.git`, items: new Map(), diffs: new Map(), discussions: new Map(), checks: new Map(), deletedBranches: [], protectedBranches: new Set(), heads: new Map(), commitTimes: new Map(), comments: new Map(), posted: new Map() });
    for (const issue of issues) add(slug, 'issue', issue);
    for (const pr of prs) add(slug, 'pull_request', pr);
  }
  return api;
}
