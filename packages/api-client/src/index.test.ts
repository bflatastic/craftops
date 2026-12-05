import { describe, expect, it, vi } from 'vitest';
import type { Snapshot, Task } from '@craftops/contracts';
import { applyChanges, createClient } from './index';

const task = (id: string, version: number, state = 'queued') => ({ id, version, state }) as unknown as Task;
const snap = (seq: number, tasks: Task[] = []): Snapshot =>
  ({ seq, tasks, runs: [], repos: [], recentEvents: [], server: {}, usage: {} }) as unknown as Snapshot;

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
