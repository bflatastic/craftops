import { repoSlug, type GitHubPort, type RepoRef, type WorkItem } from '@craftops/contracts';
import { referenceExcerpt } from './prompts';

const LIMIT = 250;
const TTL = 60_000;
type Entry = { item: WorkItem; expires: number } | { pending: Promise<WorkItem | null> };

/** Untrusted background for a PR review prompt only. Never use for the reviewed head, permissions or publication. */
export function createReferences(github: Pick<GitHubPort, 'getWorkItem'>, now: () => number) {
  const entries = new Map<string, Entry>();
  const keyOf = (repo: RepoRef, number: number) => `${repoSlug(repo)}#${number}`;
  const snapshot = (item: WorkItem) => structuredClone({ ...item, body: referenceExcerpt(item.body) });
  function put(key: string, entry: Entry) {
    entries.delete(key);
    entries.set(key, entry);
    if (entries.size > LIMIT) entries.delete(entries.keys().next().value!);
  }

  function remember(repo: RepoRef, items: readonly WorkItem[]) {
    const at = now();
    for (const item of items.slice(-LIMIT)) {
      const key = keyOf(repo, item.number);
      const current = entries.get(key);
      if (current && 'item' in current && current.expires > at && current.item.updatedAt > item.updatedAt) continue;
      put(key, { item: snapshot(item), expires: at + TTL });
    }
  }

  async function get(repo: RepoRef, number: number): Promise<WorkItem | null> {
    const key = keyOf(repo, number);
    const cached = entries.get(key);
    if (cached && 'pending' in cached) return structuredClone(await cached.pending);
    if (cached && cached.expires > now()) return structuredClone(cached.item);

    const pending: Promise<WorkItem | null> = github.getWorkItem(repo, number).then((item) => {
      const current = entries.get(key);
      // A sync can publish a newer snapshot while the lookup is in flight.
      if (current && 'item' in current && current.expires > now()) return current.item;
      if (!item || item.number !== number) return null;
      const copy = snapshot(item);
      if (current === loading) put(key, { item: copy, expires: now() + TTL });
      return copy;
    }).finally(() => {
      if (entries.get(key) === loading) entries.delete(key);
    });
    const loading = { pending };
    put(key, loading);
    return structuredClone(await pending);
  }

  return { remember, get };
}
