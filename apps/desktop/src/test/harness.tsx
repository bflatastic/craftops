import { createClient } from '@craftops/api-client';
import { API_PREFIX, DEFAULT_POLICY, type ServerMessage, type Snapshot } from '@craftops/contracts';
import { render, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { Router } from 'wouter';
import { useHashPath, useHashSearch } from '../app/router';
import { SessionContext, type Session } from '../app/session';
import { Toaster, TooltipProvider } from '../ui';
import { makeDetail, makeSnapshot, makeTask, NOW } from './fixtures';

export * from './fixtures';

/* jsdom has no layout: give the virtualizer a viewport and stub the observers the UI primitives expect. */
class NoopObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver ??= NoopObserver as never;
globalThis.IntersectionObserver ??= NoopObserver as never;
Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 640 });
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 1024 });
Element.prototype.scrollIntoView ??= () => {};
Element.prototype.scrollTo ??= (() => {}) as never;
window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as never;

type RouteHandler = (body: unknown, url: URL) => unknown;

/**
 * The real api-client and realtime store over a fake fetch and a fake WebSocket, so tests exercise the same code
 * paths as the app. `routes` maps "METHOD /path" to a handler; a handler may return a promise to hold a request open.
 */
export function createHarness(initial: Snapshot = makeSnapshot()) {
  let snapshot = initial;
  const state = { reachable: true };
  const sockets: FakeSocket[] = [];

  class FakeSocket {
    readyState = 0;
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor() {
      sockets.push(this);
      queueMicrotask(() => {
        if (!state.reachable) return this.close();
        this.readyState = 1;
        this.onopen?.();
      });
    }
    send(data: string) {
      if ((JSON.parse(data) as { type: string }).type === 'auth') this.emit({ type: 'ready', seq: snapshot.seq, resync: true });
    }
    emit(message: ServerMessage) {
      this.onmessage?.({ data: JSON.stringify(message) });
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose?.();
    }
  }

  const routes = new Map<string, RouteHandler>([
    ['GET /snapshot', () => snapshot],
    ['GET /events', () => snapshot.recentEvents],
    ['GET /usage', () => ({ summary: snapshot.usage, buckets: [], costPerReviewedPrUsd: null, successRate: null, revisionRate: null })],
    ['GET /policy', () => ({ repoId: null, version: 1, yaml: 'concurrency:\n  global: 2\n', effective: DEFAULT_POLICY, workflowMd: '# Workflow\n', ruleFiles: [] })],
    ['GET /policy/history', () => []],
    ['GET /repos', () => snapshot.repos],
    ['GET /devices', () => [{ id: 'd1', name: 'Test device', platform: 'web', role: 'admin', createdAt: NOW, lastSeenAt: NOW, expiresAt: null, current: true }]],
    ['GET /setup/health', () => ({ items: [], liveReady: false })],
  ]);

  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!state.reachable) throw new TypeError('Failed to fetch');
    const url = new URL(String(input));
    const path = url.pathname.slice(API_PREFIX.length);
    const key = `${init?.method ?? 'GET'} ${path}`;
    const taskId = /^\/tasks\/([^/]+)$/.exec(path)?.[1];
    const handler = routes.get(key) ?? (taskId && init?.method === 'GET' ? () => makeDetail(snapshot.tasks.find((t) => t.id === taskId) ?? makeTask({ id: taskId })) : undefined);
    if (!handler) return new Response(JSON.stringify({ error: { code: 'not_found', message: `No fake route for ${key}` } }), { status: 404 });
    return new Response(JSON.stringify(await handler(init?.body ? JSON.parse(String(init.body)) : undefined, url)), { status: 200 });
  }) as typeof globalThis.fetch;

  const client = createClient({ baseUrl: 'http://127.0.0.1:7420', getToken: () => 'test-token', fetch, WebSocket: FakeSocket as never });
  const session: Session = { client, serverUrl: 'http://127.0.0.1:7420', role: 'admin', phase: 'ready', pair: () => Promise.reject(new Error('not used')), signOut: async () => {}, forget: () => {} };

  return {
    client,
    session,
    routes,
    /** Connect and wait until the store is live with the snapshot. */
    async connect() {
      client.realtime.connect();
      await waitFor(() => {
        if (client.realtime.getState().status !== 'live') throw new Error('not live yet');
      });
    },
    /** Push a realtime change batch from the "server". */
    push(changes: Extract<ServerMessage, { type: 'change' }>['changes']) {
      snapshot = { ...snapshot, seq: snapshot.seq + 1 };
      sockets.at(-1)!.emit({ type: 'change', seq: snapshot.seq, changes });
    },
    /** Log lines of a run from the "server"; `replay`: everything that run has logged so far. */
    log(taskId: string, runId: string, lines: string[], replay = false) {
      sockets.at(-1)!.emit({ type: 'log', taskId, runId, lines, ...(replay && { replay }) });
    },
    /** Server becomes unreachable: the socket drops and every request fails at the network. */
    goOffline() {
      state.reachable = false;
      sockets.at(-1)?.close();
    },
    render(ui: ReactNode, hash = '#/') {
      location.hash = hash;
      return render(
        <TooltipProvider>
          <Toaster>
            <SessionContext value={session}>
              <Router hook={useHashPath} searchHook={useHashSearch}>
                {ui}
              </Router>
            </SessionContext>
          </Toaster>
        </TooltipProvider>,
      );
    },
    dispose() {
      client.realtime.disconnect();
    },
  };
}

export type Harness = ReturnType<typeof createHarness>;
