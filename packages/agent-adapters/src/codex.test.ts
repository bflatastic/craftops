import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CodexOptions, ThreadEvent, ThreadOptions, TurnOptions } from '@openai/codex-sdk';
import { MODEL_IDS } from '@craftops/contracts';
import type { AgentEvent, AgentRunRequest } from '@craftops/contracts';
import { CODEX_FALLBACK_PRICE, CODEX_PRICES, createCodexAdapter, parseCodexPrices } from './codex';
import type { CodexAdapterOptions } from './codex';

// never this computer's own Codex settings: `default` would be priced as whatever model they name
beforeEach(() => vi.stubEnv('CODEX_HOME', join(tmpdir(), 'craftops-no-codex-home')));
afterEach(() => vi.unstubAllEnvs());

const KEY = 'sk-test-openai-0000000000000000';
const CWD = process.platform === 'win32' ? 'C:\\craftops\\worktrees\\t1' : '/srv/craftops/worktrees/t1';
const SCHEMA = { type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'], additionalProperties: false };

const request = (over: Partial<AgentRunRequest> = {}): AgentRunRequest => ({
  runId: 'run-1',
  role: 'review',
  model: 'default',
  reasoningEffort: 'medium',
  cwd: CWD,
  readOnly: true,
  system: 'You are the reviewer.',
  prompt: 'Review this change.',
  outputSchema: SCHEMA,
  limits: { maxTurns: 12, timeoutMs: 5_000, maxCostUsd: 50 },
  resumeSession: null,
  ...over,
});

const started: ThreadEvent = { type: 'thread.started', thread_id: 'thread-1' };
const answer = (text: string): ThreadEvent => ({ type: 'item.completed', item: { id: 'i9', type: 'agent_message', text } });
const completed: ThreadEvent = { type: 'turn.completed', usage: { input_tokens: 1_000_000, cached_input_tokens: 400_000, cache_write_input_tokens: 0, output_tokens: 100_000, reasoning_output_tokens: 60_000 } };
const never = new Promise<never>(() => {});

function harness(script: (signal: AbortSignal) => AsyncGenerator<ThreadEvent>, adapterOptions: CodexAdapterOptions = { apiKey: KEY }) {
  const seen: { codex?: CodexOptions; thread?: ThreadOptions; resumed?: string; input?: string; turn?: TurnOptions; factoryCalls: number } = { factoryCalls: 0 };
  const events: AgentEvent[] = [];
  const controller = new AbortController();
  const thread = {
    runStreamed: async (input: string, turn?: TurnOptions) => {
      Object.assign(seen, { input, turn });
      return { events: script(turn!.signal!) };
    },
  };
  const adapter = createCodexAdapter({
    ...adapterOptions,
    codexFactory: (codex) => {
      seen.factoryCalls++;
      seen.codex = codex;
      return {
        startThread: (options) => (Object.assign(seen, { thread: options }), thread),
        resumeThread: (id, options) => (Object.assign(seen, { thread: options, resumed: id }), thread),
      };
    },
  });
  const run = (req: AgentRunRequest) => adapter.run(req, { signal: controller.signal, onEvent: (e) => void events.push(e) });
  return { adapter, seen, events, controller, run };
}

describe('codex adapter', () => {
  it('runs a review read-only without network and estimates cost from the price table', async () => {
    const h = harness(
      async function* () {
        yield started;
        yield { type: 'turn.started' };
        yield { type: 'item.completed', item: { id: 'i1', type: 'reasoning', text: 'private reasoning' } };
        yield { type: 'item.completed', item: { id: 'i2', type: 'command_execution', command: 'git diff HEAD~1', aggregated_output: 'FILE CONTENTS', exit_code: 0, status: 'completed' } };
        yield answer('{"verdict":"approve"}');
        yield completed;
      },
      { apiKey: KEY, prices: { default: { inputPerMTok: 2, cachedInputPerMTok: 0.5, outputPerMTok: 10 } } },
    );
    const res = await h.run(request());

    // 600k fresh × $2 + 400k cached × $0.5 + 100k output × $10, per million
    const usage = { inputTokens: 600_000, outputTokens: 100_000, cacheReadTokens: 400_000, cacheWriteTokens: 0, costUsd: 2.4, estimated: true };
    expect(res).toEqual({ status: 'succeeded', failureClass: null, failureDetail: null, retryAfterMs: null, output: { verdict: 'approve' }, usage, sessionRef: 'thread-1' });
    expect(h.events).toEqual([
      { type: 'tool', name: 'shell', summary: 'git diff HEAD~1' },
      { type: 'log', line: '{"verdict":"approve"}' },
      { type: 'usage', usage },
    ]);
    expect(h.seen.input).toBe('Review this change.');
    expect(h.seen.turn).toMatchObject({ outputSchema: SCHEMA });
    expect(h.seen.thread).toEqual({
      model: undefined,
      modelReasoningEffort: 'medium',
      workingDirectory: CWD,
      skipGitRepoCheck: false,
      sandboxMode: 'read-only',
      networkAccessEnabled: false,
      webSearchMode: 'disabled',
      approvalPolicy: 'never',
    });
    expect(h.seen.codex).toMatchObject({ apiKey: KEY, config: { developer_instructions: expect.stringMatching(/^You are the reviewer\.\n\nThis run has no web access/), project_doc_max_bytes: 0 } });
    expect(h.seen.resumed).toBeUndefined();
  });

  it('lets an implement run write to its workspace only, resumes a thread and passes an explicit model', async () => {
    const h = harness(async function* () {
      yield { type: 'item.completed', item: { id: 'i1', type: 'file_change', status: 'completed', changes: [{ path: 'src/a.ts', kind: 'update' }, { path: 'src/b.ts', kind: 'add' }] } };
      yield answer('{"verdict":"ok"}');
      yield completed;
    });
    const res = await h.run(request({ role: 'implement', readOnly: false, model: 'gpt-test-model', reasoningEffort: undefined, resumeSession: 'thread-0', web: true, builds: { slots: 2, commands: [] } }));
    expect(h.seen.codex?.env).toMatchObject({ RUSTC_WRAPPER: '', CARGO_BUILD_JOBS: expect.any(String) });
    expect(h.seen.codex?.env).not.toHaveProperty('SCCACHE_SERVER_PORT');

    expect(res).toMatchObject({ status: 'succeeded', sessionRef: 'thread-0', usage: { inputTokens: 600_000, cacheReadTokens: 400_000, estimated: true } });
    expect(h.seen.resumed).toBe('thread-0');
    expect(h.seen.thread).toMatchObject({ model: 'gpt-test-model', modelReasoningEffort: undefined, sandboxMode: 'workspace-write', networkAccessEnabled: false, approvalPolicy: 'never' });
    // the rules let it search the web: the provider searches, the sandbox still has no network
    expect(h.seen.thread).toMatchObject({ webSearchMode: 'live', networkAccessEnabled: false });
    expect(h.seen.codex!.config).toMatchObject({ developer_instructions: expect.stringContaining('You can search the web') });
    expect(h.events[0]).toEqual({ type: 'tool', name: 'apply_patch', summary: 'update src/a.ts, add src/b.ts' });
  });

  it('starts comparisons read-only and reports only completed provider searches with a query', async () => {
    const h = harness(async function* () {
      yield started;
      const item = { id: 'search', type: 'web_search', query: 'product docs' } as const;
      yield { type: 'item.started', item };
      yield { type: 'item.completed', item };
      yield { type: 'item.completed', item: { ...item, id: 'empty', query: '  ' } };
      yield { type: 'item.started', item: { ...item, id: 'unfinished', query: 'release notes' } };
      yield answer('{}');
      yield completed;
    });
    const res = await h.run(request({ role: 'plan', research: true, web: true, readOnly: false, resumeSession: 'old-thread' }));
    expect(res).toMatchObject({ status: 'succeeded', sessionRef: null });
    expect(h.seen.resumed).toBeUndefined();
    expect(h.seen.thread).toMatchObject({ sandboxMode: 'read-only', webSearchMode: 'live', networkAccessEnabled: false, approvalPolicy: 'never' });
    expect(h.events.filter((e) => e.type === 'tool')).toEqual([{ type: 'tool', name: 'web_search', summary: 'product docs' }]);
  });

  it('starts a new thread when the one to resume is not Codex’s own, as after a role moved here from Claude', async () => {
    let calls = 0;
    const h = harness(async function* () {
      if (++calls === 1) throw new Error('Codex Exec exited with code 1: Reading prompt from stdin... Error: thread/resume: thread/resume failed: no rollout found for thread id claude-session-2 (code -32600)');
      yield started;
      yield answer('{"verdict":"ok"}');
      yield completed;
    });
    const res = await h.run(request({ role: 'implement', readOnly: false, resumeSession: 'claude-session-2' }));
    expect(res).toMatchObject({ status: 'succeeded', sessionRef: 'thread-1', output: { verdict: 'ok' } });
    expect(calls).toBe(2);
    // any other failure of a resumed thread is reported as it is
    const failing = harness(async function* () {
      yield { type: 'turn.failed', error: { message: 'boom' } };
    });
    expect(await failing.run(request({ resumeSession: 'thread-0' }))).toMatchObject({ status: 'failed', failureDetail: 'boom' });
    expect(failing.seen.factoryCalls).toBe(1);
  });

  it('charges a model without a price entry at the fallback price and says so once', async () => {
    const script = async function* (): AsyncGenerator<ThreadEvent> {
      yield answer('{"verdict":"ok"}');
      yield completed;
    };
    const h = harness(script, { apiKey: KEY, prices: { default: { inputPerMTok: 1, outputPerMTok: 1 } } });
    const res = await h.run(request({ model: 'gpt-unpriced' }));

    // 1M input tokens (cached ones at the full rate) and 100k output tokens at the fallback price
    const costUsd = CODEX_FALLBACK_PRICE.inputPerMTok + CODEX_FALLBACK_PRICE.outputPerMTok / 10;
    expect(costUsd).toBeGreaterThan(0);
    expect(res).toMatchObject({ status: 'succeeded', usage: { costUsd, estimated: true } });
    expect(h.events.filter((e) => e.type === 'log' && e.line.includes('fallback price'))).toEqual([
      { type: 'log', line: 'No price is configured for the Codex model "gpt-unpriced" (CRAFTOPS_CODEX_PRICES): its cost is estimated at the fallback price.' },
    ]);

    // so an unpriced model still runs into the cost limit
    const capped = harness(script);
    expect(await capped.run(request({ limits: { maxTurns: 12, timeoutMs: 5_000, maxCostUsd: costUsd - 0.01 } }))).toMatchObject({ status: 'failed', failureClass: 'budget', usage: { costUsd } });
  });

  it('prices a known model without a price table, and `default` as the model Codex is set to', async () => {
    // every model the Rules editors offer has a price
    expect(MODEL_IDS.codex!.filter((model) => model !== 'default' && !CODEX_PRICES[model])).toEqual([]);
    const script = async function* (): AsyncGenerator<ThreadEvent> {
      yield answer('{"verdict":"ok"}');
      yield completed;
    };
    // 600k fresh × $2 + 400k cached × $0.20 + 100k output × $10, per million
    const named = harness(script);
    expect(await named.run(request({ model: 'gpt-6-sol' }))).toMatchObject({ status: 'succeeded', usage: { costUsd: 2.28, estimated: true } });
    expect(named.events.filter((e) => e.type === 'log' && e.line.includes('fallback price'))).toEqual([]);

    const astra = harness(script);
    expect(await astra.run(request({ model: 'gpt-6.3-astra' }))).toMatchObject({ status: 'succeeded', usage: { costUsd: 8.96, estimated: true } });
    expect(astra.seen.thread?.model).toBe('gpt-6.3-astra');

    const home = mkdtempSync(join(tmpdir(), 'craftops-codex-'));
    try {
      vi.stubEnv('CODEX_HOME', home);
      // a `model` inside a table is some other setting, not the model in use
      writeFileSync(join(home, 'config.toml'), 'personality = "pragmatic"\n\nmodel = "gpt-6-luna"\nmodel_reasoning_effort = "xhigh"\n[profiles.big]\nmodel = "gpt-5.6-sol"\n');
      // 600k × $0.10 + 400k × $0.01 + 100k × $0.50
      expect(await harness(script).run(request())).toMatchObject({ status: 'succeeded', usage: { costUsd: 0.114, estimated: true } });
      // a price table entry for `default` still wins
      expect(await harness(script, { apiKey: KEY, prices: { default: { inputPerMTok: 1, outputPerMTok: 1 } } }).run(request())).toMatchObject({ usage: { costUsd: 1.1 } });

      writeFileSync(join(home, 'config.toml'), '[profiles.big]\nmodel = "gpt-5.6-sol"\n');
      const unknown = harness(script);
      expect(await unknown.run(request())).toMatchObject({ usage: { costUsd: CODEX_FALLBACK_PRICE.inputPerMTok + CODEX_FALLBACK_PRICE.outputPerMTok / 10 } });
      expect(unknown.events.filter((e) => e.type === 'log' && e.line.includes('fallback price'))).toHaveLength(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('fails a turn that went over the cost limit, keeping its usage', async () => {
    const h = harness(
      async function* () {
        yield started;
        yield answer('{"verdict":"approve"}');
        yield completed;
      },
      { apiKey: KEY, prices: { default: { inputPerMTok: 2, cachedInputPerMTok: 0.5, outputPerMTok: 10 } } },
    );
    const limits = { maxTurns: 12, timeoutMs: 5_000, maxCostUsd: 2.39 };
    expect(await h.run(request({ limits }))).toEqual({
      status: 'failed',
      failureClass: 'budget',
      failureDetail: 'The estimated cost of $2.40 went over the limit of $2.39.',
      retryAfterMs: null,
      output: null,
      usage: { inputTokens: 600_000, outputTokens: 100_000, cacheReadTokens: 400_000, cacheWriteTokens: 0, costUsd: 2.4, estimated: true },
      sessionRef: 'thread-1',
    });
    // exactly at the limit is still within it
    expect(await h.run(request({ limits: { ...limits, maxCostUsd: 2.4 } }))).toMatchObject({ status: 'succeeded' });
  });

  it('reads the price table from CRAFTOPS_CODEX_PRICES and rejects one it cannot read', () => {
    expect(parseCodexPrices(undefined)).toEqual({});
    expect(parseCodexPrices('  ')).toEqual({});
    const table = { default: { inputPerMTok: 1.25, outputPerMTok: 10, cachedInputPerMTok: 0.125 }, 'gpt-x': { inputPerMTok: 0, outputPerMTok: 0 } };
    expect(parseCodexPrices(JSON.stringify(table))).toEqual(table);
    for (const bad of ['{not json', '[]', '{"m":{"inputPerMTok":1}}', '{"m":{"inputPerMTok":-1,"outputPerMTok":1}}', '{"m":{"inputPerMTok":"1","outputPerMTok":1}}', '{"m":{"inputPerMTok":1,"outputPerMTok":1,"outputPerMtok":2}}']) {
      expect(() => parseCodexPrices(bad), bad).toThrow(/CRAFTOPS_CODEX_PRICES must be JSON/);
    }
  });

  it('fails with invalid_output when the final message is not JSON, keeping usage', async () => {
    const h = harness(async function* () {
      yield started;
      yield answer('Looks good to me!');
      yield completed;
    });
    expect(await h.run(request())).toMatchObject({ status: 'failed', failureClass: 'invalid_output', output: null, sessionRef: 'thread-1', usage: { outputTokens: 100_000, estimated: true } });

    const silent = harness(async function* () {
      yield completed;
    });
    expect(await silent.run(request())).toMatchObject({ status: 'failed', failureClass: 'invalid_output' });
  });

  it('classifies rate limits with the retry hint, quota and authentication failures', async () => {
    const limited = harness(async function* () {
      yield started;
      yield { type: 'turn.failed', error: { message: 'Rate limit reached for the model. Please try again in 1.5s.' } };
    });
    expect(await limited.run(request())).toMatchObject({ status: 'failed', failureClass: 'rate_limit', retryAfterMs: 1500, sessionRef: 'thread-1', output: null });

    const quota = harness(async function* () {
      yield { type: 'error', message: "You've hit your usage limit. Try again in 2 hours." };
    });
    // the hint comes out of error text, so it is capped (at one hour) and the original is logged
    expect(await quota.run(request())).toMatchObject({ status: 'failed', failureClass: 'quota', retryAfterMs: 3_600_000 });
    expect(quota.events).toEqual([{ type: 'log', line: 'The provider asked to wait 7200000 ms before retrying; capped at 3600000 ms.' }]);

    const auth = harness(async function* () {
      yield started;
      throw new Error(`Codex Exec exited with code 1: unexpected status 401 Unauthorized: Incorrect API key provided: ${KEY}`);
    });
    const res = await auth.run(request());
    expect(res).toMatchObject({ status: 'failed', failureClass: 'auth', retryAfterMs: null });
    expect(res.failureDetail).toContain('[REDACTED]');
    expect(res.failureDetail).not.toContain(KEY);

    const crashed = harness(async function* () {
      yield started;
      throw new Error('Codex Exec exited with code 101: thread panicked');
    });
    expect(await crashed.run(request())).toMatchObject({ status: 'failed', failureClass: 'provider_error' });
  });

  it.each([0, 42])('contains a prompt write error when the Codex CLI exits early with code %i', async (code) => {
    // Use the actual SDK with a Node stand-in that exits without reading the oversized prompt.
    const { Codex } = await import('@openai/codex-sdk');
    const dir = mkdtempSync(join(tmpdir(), 'craftops-early-exit-'));
    try {
      const cli = join(dir, 'exit.cjs');
      writeFileSync(cli, `process.exit(${code})`);
      const adapter = createCodexAdapter({
        apiKey: KEY,
        codexFactory: (options) => new Codex({
          ...options,
          codexPathOverride: process.execPath,
          env: { ...options.env, NODE_OPTIONS: `--require="${cli.replaceAll('\\', '/')}"` },
        }),
      });
      const res = await adapter.run(request({ prompt: 'x'.repeat(4 * 1024 * 1024) }), { signal: new AbortController().signal, onEvent: () => {} });
      expect(res).toMatchObject({ status: 'failed', failureClass: 'provider_error' });
      expect(res.failureDetail).toContain(code ? 'Codex Exec exited with code 42' : 'Could not send the prompt to Codex');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recovers from a transient stream error when the turn still completes', async () => {
    const h = harness(async function* () {
      yield { type: 'error', message: 'stream disconnected, retrying 1/5' };
      yield answer('{"verdict":"approve"}');
      yield completed;
    });
    expect(await h.run(request())).toMatchObject({ status: 'succeeded', output: { verdict: 'approve' } });
  });

  it('refuses to run without a key and reports availability without creating a client', async () => {
    vi.stubEnv('CODEX_API_KEY', '');
    vi.stubEnv('OPENAI_API_KEY', '');
    const h = harness(async function* () {
      yield completed;
    }, {});
    expect(await h.adapter.available()).toEqual({ ok: false, detail: expect.stringContaining('OPENAI_API_KEY') });
    expect(await h.run(request())).toMatchObject({ status: 'failed', failureClass: 'auth' });
    expect(h.seen.factoryCalls).toBe(0);

    vi.stubEnv('OPENAI_API_KEY', KEY);
    expect(await h.adapter.available()).toMatchObject({ ok: true });
    await h.run(request());
    expect(h.seen.codex!.apiKey).toBe(KEY);
    expect(h.adapter.provider).toBe('codex');
  });

  it('on the CLI login: runs without a key and hands the client none', async () => {
    vi.stubEnv('OPENAI_API_KEY', KEY);
    vi.stubEnv('CODEX_HOME', CWD);
    const h = harness(
      async function* () {
        yield started;
        yield answer('{"verdict":"approve"}');
        yield completed;
      },
      { auth: 'cli', apiKey: KEY },
    );
    expect(await h.run(request())).toMatchObject({ status: 'succeeded', output: { verdict: 'approve' } });
    expect(h.seen.codex).not.toHaveProperty('apiKey');
    expect(h.seen.codex!.env).not.toHaveProperty('OPENAI_API_KEY');
    expect(await h.adapter.available()).toEqual(process.platform === 'darwin' ? { ok: true, detail: expect.stringContaining('cannot be checked') } : { ok: false, detail: expect.stringContaining('No Codex login') });
  });

  it('times out a turn that never finishes and aborts it', async () => {
    const h = harness(async function* () {
      yield started;
      await never;
    });
    const res = await h.run(request({ limits: { maxTurns: 12, timeoutMs: 60, maxCostUsd: 2 } }));
    expect(res).toMatchObject({ status: 'timeout', failureClass: 'timeout', output: null, sessionRef: 'thread-1' });
    expect(h.seen.turn!.signal!.aborted).toBe(true);
  });

  it('reports external cancellation as cancelled', async () => {
    const h = harness(async function* (signal) {
      yield started;
      h.controller.abort();
      // the real SDK kills the CLI when its signal fires, which makes the stream throw
      await new Promise((resolve) => signal.addEventListener('abort', resolve));
      throw new Error('The operation was aborted');
    });
    expect(await h.run(request())).toMatchObject({ status: 'cancelled', failureClass: 'cancelled', failureDetail: 'The run was cancelled.' });
    expect(h.seen.turn!.signal!.aborted).toBe(true);
  });

  it('passes an allowlisted environment, never the whole process environment', async () => {
    vi.stubEnv('GITHUB_TOKEN', 'ghp_must_not_leak');
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-other-provider');
    vi.stubEnv('CRAFTOPS_SESSION_SECRET', 'hunter2');
    vi.stubEnv('CODEX_HOME', '/var/lib/craftops/codex');
    const h = harness(async function* () {
      yield answer('{}');
      yield completed;
    });
    await h.run(request());
    const env = h.seen.codex!.env!;
    expect(env).toMatchObject({ PATH: process.env.PATH, CODEX_HOME: '/var/lib/craftops/codex' });
    expect(JSON.stringify(env)).not.toMatch(/must_not_leak|sk-ant-other-provider|hunter2/);
    const allowed = ['PATH', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'TMPDIR', 'SystemRoot', 'ComSpec', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA', 'LANG', 'CODEX_HOME'];
    expect(Object.keys(env).filter((k) => !allowed.includes(k))).toEqual([]);
  });

  it('runs triage read-only in an empty temporary directory that is removed afterwards', async () => {
    const dir = { path: '', entries: ['not run'] };
    const h = harness(async function* () {
      Object.assign(dir, { path: h.seen.thread!.workingDirectory!, entries: readdirSync(h.seen.thread!.workingDirectory!) });
      yield answer('{"eligible":true}');
      yield completed;
    });
    expect((await h.run(request({ role: 'triage', cwd: null, web: true }))).status).toBe('succeeded');
    expect(dir.entries).toEqual([]);
    expect(existsSync(dir.path)).toBe(false);
    expect(h.seen.thread).toMatchObject({ sandboxMode: 'read-only', skipGitRepoCheck: true, networkAccessEnabled: false, webSearchMode: 'disabled' });
    expect(h.seen.codex!.config).toMatchObject({ developer_instructions: 'You are the reviewer.' });
  });
});
