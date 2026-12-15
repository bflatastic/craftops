import { isCodeRabbitThread, repoSlug } from '@craftops/contracts';
import type { GitHubPort, PullRequestThread, RepoRef } from '@craftops/contracts';

const BATCH = 4;
const PAGE = 50;
const MAX_PAGES = 10;

type Thread = {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  line: number | null;
  comments: { nodes: Array<{ author: { login: string; __typename: string } | null; url: string; body: string }> };
};
type Pull = {
  headRefOid: string;
  baseRefName: string;
  reviewThreads: { totalCount: number; nodes: Thread[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
};
type Data = { repository: Record<string, Pull | null> | null };
type Query = (repo: RepoRef, query: string, variables: Record<string, string | number | null>) => Promise<Data>;
type Read = { number: number; cursor: string | null; resolve: (pull: Pull) => void; reject: (error: unknown) => void };

// Parse only CodeRabbit's opening badge. A quoted finding, a reply or prose in
// the remediation instructions must never trigger a severity decision.
function severity(body: string): NonNullable<PullRequestThread['severity']> {
  const [first = '', second = ''] = body.slice(0, 512).trimStart().replace(/[_*]/g, '').split(/\r?\n/, 2);
  const header = /^⚠\uFE0F?\s*potential issue\s*\|?\s*$/i.test(first) ? second : first;
  const badge = header.trim().replace(/^⚠\uFE0F?\s*potential issue\s*\|\s*/i, '').replace(/^(?:🔴|🟠|🟡|🔵)\uFE0F?\s*/, '').toLowerCase();
  return badge === 'critical' || badge === 'major' || badge === 'minor' ? badge : 'unknown';
}

/** Only a query alias for a batch index is interpolated. PR numbers and opaque cursors stay variables. */
async function readBatch(repo: RepoRef, batch: Read[], query: Query) {
  const variables: Parameters<Query>[2] = { owner: repo.owner, name: repo.name };
  const params = batch.map(({ number, cursor }, i) => {
    variables[`n${i}`] = number;
    variables[`after${i}`] = cursor;
    return `$n${i}: Int!, $after${i}: String`;
  });
  const pulls = batch.map((_, i) => `pr${i}: pullRequest(number: $n${i}) {
    headRefOid baseRefName
    reviewThreads(first: ${PAGE}, after: $after${i}) {
      totalCount pageInfo { hasNextPage endCursor }
      nodes {
        id isResolved isOutdated path line
        comments(first: 1) { nodes { author { __typename login } url body } }
      }
    }
  }`);
  const operation = `query ReviewThreads($owner: String!, $name: String!, ${params.join(', ')}) {
    repository(owner: $owner, name: $name) { ${pulls.join('\n')} }
  }`;
  // A single inaccessible PR can yield partial GraphQL data. Only trust siblings
  // when every error has an explicit path to the affected PR.
  const failed = new Set<string>();
  const data = await query(repo, operation, variables).catch((error: unknown) => {
    const e = error as { data?: Data; errors?: { path?: string[] }[] } | null;
    if (!e?.data?.repository || !e.errors?.length) throw error;
    for (const { path } of e.errors) {
      if (path?.[0] !== 'repository' || !path[1] || !/^pr\d+$/.test(path[1])) throw error;
      failed.add(path[1]);
    }
    return e.data;
  });
  batch.forEach((read, i) => {
    const key = `pr${i}`;
    const pr = data?.repository?.[key];
    if (pr && !failed.has(key)) read.resolve(pr);
    else read.reject(new Error(`Could not read GitHub review threads for PR #${read.number}.`));
  });
}

/** Batch concurrent reads per repository. No results survive the call. */
export function createThreadReader(query: Query): NonNullable<GitHubPort['getPullRequestThreads']> {
  const queues = new Map<string, Read[]>();
  const page = (repo: RepoRef, number: number, cursor: string | null) => new Promise<Pull>((resolve, reject) => {
    const key = repoSlug(repo).toLowerCase();
    const read = { number, cursor, resolve, reject };
    const queue = queues.get(key);
    if (queue) return void queue.push(read);
    const pending = [read];
    queues.set(key, pending);
    queueMicrotask(async () => {
      while (pending.length) {
        const batch = pending.splice(0, BATCH);
        try {
          await readBatch(repo, batch, query);
        } catch (error) {
          if ((error as { retryAfterMs?: number } | null)?.retryAfterMs != null) batch.push(...pending.splice(0));
          for (const item of batch) item.reject(error);
        }
      }
      queues.delete(key);
    });
  });

  return async (repo, number, expectedHeadSha, expectedBaseRef) => {
    const threads: PullRequestThread[] = [];
    const seen = new Set<string>();
    const incomplete = new Error(`Incomplete GitHub review threads for PR #${number}.`);
    let cursor: string | null = null;
    let count: number | undefined;
    for (let i = 0; i < MAX_PAGES; i++) {
      const { headRefOid, baseRefName, reviewThreads } = await page(repo, number, cursor);
      expectedHeadSha ??= headRefOid;
      expectedBaseRef ??= baseRefName;
      if (!headRefOid || !baseRefName || headRefOid !== expectedHeadSha || baseRefName !== expectedBaseRef) {
        throw new Error(`The head or target branch of PR #${number} changed while reading review threads.`);
      }
      const { totalCount, nodes, pageInfo } = reviewThreads;
      count ??= totalCount;
      if (count !== totalCount || count > MAX_PAGES * PAGE || !Array.isArray(nodes) || typeof pageInfo?.hasNextPage !== 'boolean') throw incomplete;
      for (const thread of nodes) {
        if (!thread?.id || seen.has(thread.id) || typeof thread.isResolved !== 'boolean' || typeof thread.isOutdated !== 'boolean') throw incomplete;
        seen.add(thread.id);
        if (thread.isResolved || thread.isOutdated) continue;
        const root = thread.comments?.nodes?.[0];
        if (!root?.author?.login || !root.author.__typename || !root.url || !thread.path) throw incomplete;
        const identity = { author: root.author.login, isBot: root.author.__typename === 'Bot' };
        threads.push({
          id: thread.id, ...identity, url: root.url, path: thread.path, line: thread.line,
          severity: isCodeRabbitThread(identity) ? severity(root.body) : 'unknown',
        });
      }
      if (!pageInfo.hasNextPage) {
        if (seen.size !== count) throw incomplete;
        return threads;
      }
      if (!pageInfo.endCursor || pageInfo.endCursor === cursor) throw incomplete;
      cursor = pageInfo.endCursor;
    }
    throw incomplete;
  };
}
