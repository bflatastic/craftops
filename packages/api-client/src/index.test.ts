import { describe, expect, it, vi } from 'vitest';
import { ZERO_USAGE, mergedCountsByRepo, mergedEarlyReason, type Run, type Snapshot, type Task } from '@craftops/contracts';
import { applyChanges, createClient } from './index';

const task = (id: string, version: number, state = 'queued') => ({ id, version, state }) as unknown as Task;
const run = (id: string, end?: number) => ({ id, status: end === undefined ? 'running' : 'succeeded', endedAt: end === undefined ? null : new Date(end).toISOString() }) as Run;
const snap = (seq: number, tasks: Task[] = []): Snapshot =>
  ({ seq, tasks, runs: [], repos: [], recentEvents: [], server: {}, usage: {} }) as unknown as Snapshot;

// WebSocket messages go through the full task schema.
const review: Task = {
  id: 'review', version: 1, repoId: 'r1', kind: 'pr_review', number: 42, title: 'Canvas', url: '', author: 'dev', contributorOwned: true,
  brief: null, closesIssue: null, labels: [], state: 'reviewing', stateReason: null, pausedFrom: null, priority: 2, complexity: null, scope: [], dependsOn: [],
  plan: null, baseRef: null, baseSha: null, branch: null, headSha: null, validatedSha: null, reviewedSha: null, reviewVerdict: null, prNumber: null, prUrl: null,
  revision: 0, attempts: 0, usage: ZERO_USAGE, policyVersion: 1, createdAt: '', updatedAt: '', openedAt: null, startedAt: null, finishedAt: null,
};

class FakeSocket {
  static last: FakeSocket;
  readyState = 1;
  sent: any[] = [];
  onopen?: () => void;
  onmessage?: (ev: { data: string }) => void;
  onclose?: () => void;
  onerror?: () => void;
  constructor(readonly url: string) {
    FakeSocket.last = this;
    queueMicrotask(() => this.onopen?.());
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
  push(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function setup(snapshots: Snapshot[]) {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(snapshots.shift()), { status: 200 }));
  const client = createClient({ baseUrl: 'http://x', getToken: () => 'tok', fetch: fetchMock as never, WebSocket: FakeSocket as never });
  return { client, fetchMock };
}

describe('applyChanges', () => {
  it('upserts and never rolls a task back to an older version', () => {
    const next = applyChanges(snap(1, [task('a', 5)]), 2, [
      { entity: 'task', data: task('a', 4, 'failed') },
      { entity: 'task', data: task('b', 1) },
    ]);
    expect(next.seq).toBe(2);
    expect(next.tasks.map((t) => [t.id, t.version])).toEqual([['a', 5], ['b', 1]]);
  });

  it('drops a deleted task with its runs and its events', () => {
    const before = { ...snap(1, [task('a', 1), task('b', 1)]), runs: [{ id: 'r1', taskId: 'a' }, { id: 'r2', taskId: 'b' }], recentEvents: [{ id: 'e1', taskId: 'a' }, { id: 'e2', taskId: null }] } as unknown as Snapshot;
    const next = applyChanges(before, 2, [{ entity: 'task_deleted', data: { id: 'a' } }]);
    expect([next.tasks, next.runs, next.recentEvents].map((list) => list.map((entry) => entry.id))).toEqual([['b'], ['r2'], ['e2']]);
  });

  it('keeps long-running agents through busy sessions and retains their results when they finish', () => {
    const live = run('live');
    const before = { ...snap(1), runs: [live] };
    const busy = applyChanges(before, 2, Array.from({ length: 205 }, (_, i) => ({ entity: 'run', data: run(String(i), i) })));
    expect(busy.runs).toHaveLength(201);
    expect(busy.runs[0]).toBe(live);
    expect(busy.runs[1]?.id).toBe('5');
    const ended = run('live', 205);
    const after = applyChanges(busy, 3, [{ entity: 'run', data: ended }]);
    expect(after.runs).toHaveLength(200);
    expect(after.runs[0]).toBe(ended);
    expect(after.runs[1]?.id).toBe('6');
    expect(busy.runs[0]).toBe(live);
  });

  it('evicts by completion time, preserving the order of the snapshot and newer updates', () => {
    const before = { ...snap(1), runs: Array.from({ length: 200 }, (_, i) => run(String(i), 200 - i)) };
    const recent = run('latest', 201);
    const after = applyChanges(before, 2, [{ entity: 'run', data: recent }, { entity: 'run', data: run('older', 0) }]);
    expect(after.runs).toEqual([...before.runs.slice(0, -1), recent]);
  });
});

describe('merge history', () => {
  it('counts early and completed PRs by repository, excluding ordinary closures and work in progress', () => {
    expect(mergedCountsByRepo([
      review,
      { ...review, state: 'closed', stateReason: 'Closed on GitHub' },
      { ...review, state: 'closed', stateReason: mergedEarlyReason(42) },
      { ...review, state: 'completed', kind: 'feature', prNumber: 43 },
      { ...review, state: 'completed', repoId: 'r2' },
    ])).toEqual(new Map([['r1', 2], ['r2', 1]]));
  });

  it('requests full history separately with the paired device token', async () => {
    const rows = [{ ...review, state: 'completed' }];
    const fetch = vi.fn(async () => Response.json(rows));
    const { api } = createClient({ baseUrl: 'http://x', getToken: () => 'tok', fetch });
    expect(await api.mergedPullRequests()).toEqual(rows);
    expect(fetch).toHaveBeenCalledWith('http://x/api/v1/merged-pull-requests', expect.objectContaining({ method: 'GET', headers: { authorization: 'Bearer tok' } }));
  });

  it('invalidates once per merge batch, deletion or resync and ignores unrelated activity', async () => {
    const { client } = setup([snap(1), snap(9), snap(10)]);
    const revision = () => client.realtime.getState().mergeHistoryRevision;
    client.realtime.connect();
    await flush();
    const socket = FakeSocket.last;
    socket.push({ type: 'ready', seq: 1, resync: true });
    await flush();
    expect(revision()).toBe(1);
    const change = (seq: number, ...tasks: Task[]) => socket.push({ type: 'change', seq, changes: tasks.map((data) => ({ entity: 'task', data })) });
    change(2, review);
    expect(revision()).toBe(1);
    change(3, { ...review, version: 2, state: 'closed', stateReason: mergedEarlyReason(42) });
    expect(revision()).toBe(2);
    change(4, { ...review, id: 'a', number: 43, state: 'completed' }, { ...review, id: 'b', number: 44, state: 'completed' });
    expect(revision()).toBe(3);
    change(5, review); // a stale copy cannot undo the merge
    expect(revision()).toBe(3);
    change(6, { ...review, version: 3, state: 'closed', stateReason: 'Closed without merging' });
    expect(revision()).toBe(4);
    socket.push({ type: 'change', seq: 7, changes: [{ entity: 'task_deleted', data: { id: 'outside-snapshot' } }] });
    expect(revision()).toBe(5);
    change(9);
    await flush();
    expect(revision()).toBe(6);
    await client.realtime.refresh();
    expect(revision()).toBe(7);
    client.realtime.disconnect();
  });
});

describe('realtime store', () => {
  it('authenticates in the first frame, never in the URL', async () => {
    const { client } = setup([snap(1)]);
    client.realtime.connect();
    await flush();
    expect(FakeSocket.last.url).toBe('ws://x/api/v1/ws');
    expect(FakeSocket.last.sent[0]).toEqual({ type: 'auth', token: 'tok', lastSeq: null });
  });

  it('applies in-order changes and refetches the snapshot on a gap', async () => {
    const { client, fetchMock } = setup([snap(1), snap(9, [task('z', 1)])]);
    client.realtime.connect();
    await flush();
    FakeSocket.last.push({ type: 'ready', seq: 1, resync: true });
    await flush();
    expect(client.realtime.getState()).toMatchObject({ status: 'live', stale: false });

    FakeSocket.last.push({ type: 'change', seq: 2, changes: [] });
    expect(client.realtime.getState().snapshot?.seq).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    FakeSocket.last.push({ type: 'change', seq: 5, changes: [] });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(client.realtime.getState().snapshot?.seq).toBe(9);
    client.realtime.disconnect();
  });

  it('shares an in-flight sync and publishes only the caught-up snapshot on a busy connection', async () => {
    const { client, fetchMock } = setup([snap(10, [review])]);
    const { realtime } = client;
    realtime.hydrate(snap(3), 1000);
    realtime.connect();
    await flush();
    const socket = FakeSocket.last;
    const seen: number[] = [];
    const unsubscribe = realtime.subscribe(() => seen.push(realtime.getState().snapshot!.seq));
    socket.push({ type: 'ready', seq: 9, resync: true });
    const refresh = realtime.refresh();
    // The server already included 10, then the next two changes arrived before the response.
    socket.push({ type: 'change', seq: 10, changes: [{ entity: 'task_deleted', data: { id: review.id } }] });
    socket.push({ type: 'change', seq: 11, changes: [{ entity: 'task', data: { ...review, id: 'second' } }] });
    socket.push({ type: 'change', seq: 12, changes: [{ entity: 'task', data: { ...review, id: 'third' } }] });
    await refresh;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([12]);
    expect(realtime.getState().snapshot?.tasks.map((t) => t.id)).toEqual([review.id, 'second', 'third']);
    expect(realtime.getState().mergeHistoryRevision).toBe(1);
    unsubscribe();
    realtime.disconnect();
  });

  it('refetches once for a second gap during sync without showing an intermediate snapshot', async () => {
    const { client, fetchMock } = setup([snap(1), snap(4), snap(8)]);
    const { realtime } = client;
    realtime.connect();
    await flush();
    const socket = FakeSocket.last;
    socket.push({ type: 'ready', seq: 1, resync: true });
    await flush();
    for (const seq of [4, 5, 7, 8]) socket.push({ type: 'change', seq, changes: [] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(realtime.getState()).toMatchObject({ snapshot: { seq: 8 }, mergeHistoryRevision: 2 });
    realtime.disconnect();
  });

  it.each(['response', 'error'])('ignores a late snapshot %s from a previous connection', async (result) => {
    const { client, fetchMock } = setup([snap(2)]);
    const { realtime } = client;
    realtime.connect();
    await flush();
    const previous = FakeSocket.last;
    if (result === 'error') fetchMock.mockRejectedValueOnce(new Error('lost connection'));
    else fetchMock.mockResolvedValueOnce(Response.json(snap(99)));
    previous.push({ type: 'ready', seq: 99, resync: true });
    previous.close();
    realtime.retryNow();
    await flush();
    expect(realtime.getState()).toMatchObject({ status: 'connecting', snapshot: null });
    FakeSocket.last.push({ type: 'ready', seq: 2, resync: true });
    await flush();
    expect(realtime.getState()).toMatchObject({ status: 'live', snapshot: { seq: 2 }, mergeHistoryRevision: 1 });
    realtime.disconnect();
  });

  it('marks state stale when the connection drops and keeps the last snapshot', async () => {
    const { client } = setup([snap(3)]);
    client.realtime.connect();
    await flush();
    FakeSocket.last.push({ type: 'ready', seq: 3, resync: true });
    await flush();
    FakeSocket.last.close();
    expect(client.realtime.getState()).toMatchObject({ status: 'offline', stale: true });
    expect(client.realtime.getState().snapshot?.seq).toBe(3);
    client.realtime.disconnect();
  });

  it('a cached snapshot is shown as stale and is not used for replay', async () => {
    const { client } = setup([snap(7)]);
    client.realtime.hydrate(snap(4), 1000);
    expect(client.realtime.getState()).toMatchObject({ stale: true, syncedAt: 1000 });
    client.realtime.connect();
    await flush();
    expect(FakeSocket.last.sent[0].lastSeq).toBeNull();
    client.realtime.disconnect();
  });
});
