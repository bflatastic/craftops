import { describe, expect, it, vi } from 'vitest';
import { createFakeGitHub } from '@craftops/test-fixtures';
import { createReferences } from './references';

const repo = { owner: 'acme', name: 'app' };
const other = { owner: 'other', name: 'app' };
function fixture() {
  let time = Date.UTC(2026, 0, 1);
  const now = () => time;
  const github = createFakeGitHub({ repos: [repo, other], now });
  const item = github.addIssue(repo, { title: 'Issue', labels: ['bug'] });
  const read = vi.spyOn(github, 'getWorkItem');
  return { github, item, read, cache: createReferences(github, now), advance: (ms: number) => { time += ms; } };
}

describe('linked PR context', () => {
  it('reuses a bounded copy of synced issues and PRs without sharing mutable data or crossing repositories', async () => {
    const { github, cache, read } = fixture();
    github.addIssue(other, { title: 'Other issue' });
    github.addPr(repo, { title: 'Linked PR', body: 'start' + 'x'.repeat(50_000) + 'end' });
    const synced = await github.listWorkItems(repo);
    cache.remember(repo, synced);
    synced[0]!.title = 'Changed after sync';
    (await cache.get(repo, 1))!.labels.push('edited');
    expect(await cache.get(repo, 1)).toMatchObject({ title: 'Issue', labels: ['bug'] });
    const reference = await cache.get(repo, 2);
    expect(reference?.body).toHaveLength(6000);
    expect(reference?.body).toMatch(/^startx+\n\[truncated\]\nx+end$/);
    expect(read).not.toHaveBeenCalled();
    expect((await cache.get(other, 1))?.title).toBe('Other issue');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('shares cold reads and expires results after one minute even if frequently read', async () => {
    const { cache, read, github, advance } = fixture();
    const [first, second] = await Promise.all([cache.get(repo, 1), cache.get(repo, 1)]);
    expect(first).toEqual(second);
    expect(first).not.toBe(second);
    advance(59_999);
    github.update(repo, 1, { title: 'Edited' });
    expect((await cache.get(repo, 1))?.title).toBe('Issue');
    expect(read).toHaveBeenCalledTimes(1);
    advance(1);
    expect((await cache.get(repo, 1))?.title).toBe('Edited');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('preserves newer synchronized data across earlier pending reads and stale updates', async () => {
    const { item, cache, read } = fixture();
    const pending = cache.get(repo, 1);
    cache.remember(repo, [{ ...item, title: 'New title', updatedAt: '2026-01-02T00:00:00.000Z' }]);
    expect((await pending)?.title).toBe('New title');
    cache.remember(repo, [item]);
    expect((await cache.get(repo, 1))?.title).toBe('New title');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('drops failures and misses immediately so subsequent requests can retry', async () => {
    const { cache, read } = fixture();
    read.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(null);
    const results = await Promise.allSettled([cache.get(repo, 1), cache.get(repo, 1)]);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(await cache.get(repo, 1)).toBeNull();
    expect((await cache.get(repo, 1))?.title).toBe('Issue');
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('caps all repositories together at 250 entries, including items remembered in bulk', async () => {
    const { cache, read, item } = fixture();
    cache.remember(repo, Array.from({ length: 251 }, (_, i) => ({ ...item, number: i + 1 })));
    expect((await cache.get(repo, 251))?.number).toBe(251);
    expect(read).not.toHaveBeenCalled();
    cache.remember(other, [item]);
    await cache.get(repo, 2);
    await cache.get(repo, 1);
    expect(read).toHaveBeenCalledTimes(2);
  });
});
