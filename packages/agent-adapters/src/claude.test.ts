import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readdirSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import type { HookInput, Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { AgentEvent, AgentRunRequest, ScreenPort } from '@craftops/contracts';
import { buildLoad, buildSlot } from './build-gate';
import { createClaudeAdapter } from './claude';
import type { ClaudeAdapterOptions } from './claude';
import { runJobs } from './run-jobs';

afterEach(() => vi.unstubAllEnvs());

const KEY = 'sk-ant-test-0000000000000000';
const CWD = process.platform === 'win32' ? 'C:\\craftops\\worktrees\\t1' : '/srv/craftops/worktrees/t1';

const request = (over: Partial<AgentRunRequest> = {}): AgentRunRequest => ({
  runId: 'run-1',
  role: 'implement',
  model: 'claude-test-model',
  cwd: CWD,
  readOnly: false,
  system: 'You are the implementer.',
  prompt: 'Fix the bug.',
  outputSchema: { type: 'object', properties: { summary: { type: 'string' } } },
  limits: { maxTurns: 12, timeoutMs: 5_000, maxCostUsd: 2 },
  resumeSession: null,
  ...over,
});

/* Scripted SDK messages. Only the fields the adapter reads are filled in, hence the single cast. */
const message = (fields: Record<string, unknown>) => ({ uuid: 'uuid', session_id: 'sess-1', ...fields }) as unknown as SDKMessage;
const assistant = (content: unknown[], error?: string) => message({ type: 'assistant', parent_tool_use_id: null, error, message: { id: 'msg-1', content } });
const result = (fields: Record<string, unknown> = {}) =>
  message({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: '',
    errors: [],
    total_cost_usd: 0.42,
    modelUsage: {
      'claude-test-model': { inputTokens: 100, outputTokens: 40, cacheReadInputTokens: 1000, cacheCreationInputTokens: 200, costUSD: 0.4 },
      'claude-small-model': { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.02 },
    },
    ...fields,
  });
const USAGE = { inputTokens: 110, outputTokens: 45, cacheReadTokens: 1000, cacheWriteTokens: 200, costUsd: 0.42, estimated: false };
const never = new Promise<never>(() => {});

function harness(script: (options: Options) => AsyncGenerator<SDKMessage>, adapterOptions: Omit<ClaudeAdapterOptions, 'query'> = { apiKey: KEY }) {
  const calls: Array<{ prompt: string; options: Options }> = [];
  const events: AgentEvent[] = [];
  const controller = new AbortController();
  const adapter = createClaudeAdapter({
    ...adapterOptions,
    query: (params) => {
      calls.push(params);
      return script(params.options);
    },
  });
  const run = (req: AgentRunRequest) => adapter.run(req, { signal: controller.signal, onEvent: (e) => void events.push(e) });
  return { adapter, calls, events, controller, run, options: () => calls[0]!.options };
}

/* The two places the SDK asks whether a tool call may go ahead. */
/** The service's own instructions, wherever the run carries them: after Claude Code's, or alone for a run without a checkout. */
const told = (opts: Options) => (typeof opts.systemPrompt === 'string' ? opts.systemPrompt : (opts.systemPrompt as { append?: string } | undefined)?.append) ?? '';
const ask = (opts: Options, tool: string, input: Record<string, unknown>) => opts.canUseTool!(tool, input, { signal: new AbortController().signal, toolUseID: 't', requestId: 'r' });
const hook = (opts: Options, tool: string, input: Record<string, unknown>) =>
  opts.hooks!.PreToolUse![0]!.hooks[0]!({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, tool_use_id: 't', session_id: 's', transcript_path: '', cwd: CWD } as HookInput, 't', { signal: new AbortController().signal });
const DENIED = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: expect.any(String) } };

describe('claude adapter', () => {
  it('maps the request to SDK options and returns output, usage and events', async () => {
    const h = harness(async function* () {
      yield message({ type: 'system', subtype: 'init' });
      yield assistant([
        { type: 'text', text: 'Looking at the code.\n\nFound it.' },
        { type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: 'src/a.ts', old_string: 'SECRET OLD CONTENT', new_string: 'SECRET NEW CONTENT' } },
        { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'pnpm test\necho second line' } },
      ]);
      yield result({ structured_output: { summary: 'fixed' }, result: 'ignored when structured output is present' });
    });
    const res = await h.run(request({ reasoningEffort: 'high' }));

    expect(res).toEqual({ status: 'succeeded', failureClass: null, failureDetail: null, retryAfterMs: null, output: { summary: 'fixed' }, usage: USAGE, sessionRef: 'sess-1' });
    expect(h.events).toEqual([
      { type: 'log', line: 'Looking at the code.' },
      { type: 'log', line: 'Found it.' },
      { type: 'tool', name: 'Edit', summary: 'src/a.ts' },
      { type: 'tool', name: 'Bash', summary: 'pnpm test' },
      { type: 'usage', usage: USAGE },
    ]);
    expect(h.calls[0]!.prompt).toBe('Fix the bug.');
    expect(h.options()).toMatchObject({
      cwd: CWD,
      model: 'claude-test-model',
      effort: 'high',
      maxTurns: 12,
      maxBudgetUsd: 2,
      systemPrompt: { type: 'preset', preset: 'claude_code', append: expect.stringMatching(/^You were started by a service[^\n]*\n\nYou are the implementer\.\n\nThis run has no web access/) },
      resume: undefined,
      outputFormat: { type: 'json_schema', schema: request().outputSchema },
      settingSources: ['user'],
      strictMcpConfig: true,
      tools: ['Read', 'Grep', 'Glob', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'Agent', 'Skill', 'Edit', 'Write', 'NotebookEdit', 'Bash'],
      permissionMode: 'default',
      persistSession: true,
    });
    for (const unsafe of ['allowedTools', 'mcpServers', 'plugins', 'allowDangerouslySkipPermissions', 'additionalDirectories'] as const) expect(h.options()[unsafe]).toBeUndefined();
  });

  it('resumes a session, omits the model for "default" and extracts JSON from the final text', async () => {
    const h = harness(async function* () {
      yield result({ session_id: 'sess-2', result: 'Done.\n```json\n{"summary":"from text"}\n```' });
    });
    const res = await h.run(request({ model: 'default', resumeSession: 'sess-0' }));
    expect(res).toMatchObject({ status: 'succeeded', output: { summary: 'from text' }, sessionRef: 'sess-2' });
    expect(h.options()).toMatchObject({ resume: 'sess-0', model: undefined, effort: undefined });
  });

  it('fails with invalid_output when the answer is not JSON, keeping usage', async () => {
    const h = harness(async function* () {
      yield result({ result: 'I could not finish the task.' });
    });
    expect(await h.run(request())).toMatchObject({ status: 'failed', failureClass: 'invalid_output', output: null, usage: USAGE, sessionRef: 'sess-1' });

    const retries = harness(async function* () {
      yield result({ subtype: 'error_max_structured_output_retries', is_error: true });
    });
    expect(await retries.run(request())).toMatchObject({ status: 'failed', failureClass: 'invalid_output' });
  });

  it('takes the first answer and does not wait for a turn that starts after it', async () => {
    const h = harness(async function* () {
      // what a resumed session does first: a turn of its own for a command its last run left behind, with no answer
      yield result({ result: 'No response requested.', num_turns: 0 });
      yield result({ structured_output: { summary: 'fixed' } });
      // what the CLI does when a background command ends after the answer: another turn, in which nothing is allowed
      yield assistant([{ type: 'text', text: 'I have stopped and am waiting for you.' }]);
      yield result({ result: 'I have stopped and am waiting for you.', total_cost_usd: 0.9 });
    });
    expect(await h.run(request())).toMatchObject({ status: 'succeeded', output: { summary: 'fixed' }, usage: USAGE });
    expect(h.events).not.toContainEqual({ type: 'log', line: 'I have stopped and am waiting for you.' });
    expect(h.options().env).toMatchObject({ CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' });
  });

  it('classifies a rate limit and carries the provider retry hint', async () => {
    const h = harness(async function* () {
      yield message({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 3, retry_delay_ms: 30_000, error_status: 429, error: 'rate_limit' });
      yield assistant([{ type: 'text', text: 'API Error: 429' }], 'rate_limit');
      yield result({ is_error: true, api_error_status: 429, result: 'API Error: 429 rate_limit_error' });
    });
    expect(await h.run(request())).toMatchObject({ status: 'failed', failureClass: 'rate_limit', retryAfterMs: 30_000, failureDetail: 'API Error: 429 rate_limit_error', output: null });

    const thrown = harness(async function* () {
      yield message({ type: 'system', subtype: 'init' });
      throw new Error('Claude Code process exited with code 1: 529 overloaded_error (retry-after: 12)');
    });
    expect(await thrown.run(request())).toMatchObject({ status: 'failed', failureClass: 'rate_limit', retryAfterMs: 12_000 });

    const subscription = harness(async function* () {
      yield message({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: Math.floor(Date.now() / 1000) + 600 } });
      yield result({ subtype: 'error_during_execution', is_error: true, errors: ['Limit reached'] });
    });
    const limited = await subscription.run(request());
    expect(limited).toMatchObject({ status: 'failed', failureClass: 'rate_limit' });
    expect(limited.retryAfterMs).toBeGreaterThan(590_000);
    expect(limited.retryAfterMs).toBeLessThanOrEqual(600_000);
  });

  it('classifies billing and authentication failures without a retry hint', async () => {
    const billing = harness(async function* () {
      yield assistant([{ type: 'text', text: 'Credit balance is too low' }], 'billing_error');
      yield result({ is_error: true, api_error_status: 400, result: 'Credit balance is too low' });
    });
    expect(await billing.run(request())).toMatchObject({ status: 'failed', failureClass: 'quota', retryAfterMs: null });

    const auth = harness(async function* () {
      yield message({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 3, retry_delay_ms: 500, error_status: 500, error: 'server_error' });
      yield result({ is_error: true, api_error_status: 401, result: `Invalid API key ${KEY}` });
    });
    expect(await auth.run(request())).toMatchObject({ status: 'failed', failureClass: 'auth', retryAfterMs: null, failureDetail: 'Invalid API key [REDACTED]' });
  });

  it('stops at once when the CLI starts retrying a rejected key, instead of waiting out its retries', async () => {
    // observed with the bundled CLI: a 401 is retried up to 10 times with growing delays
    const h = harness(async function* () {
      yield message({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 10, retry_delay_ms: 2_000, error_status: 401, error: 'authentication_failed' });
      await never;
    });
    expect(await h.run(request())).toMatchObject({ status: 'failed', failureClass: 'auth', retryAfterMs: null, failureDetail: expect.stringContaining('HTTP 401'), sessionRef: 'sess-1' });
    expect(h.options().abortController!.signal.aborted).toBe(true);

    const overloaded = harness(async function* () {
      yield message({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 10, retry_delay_ms: 2_000, error_status: 529, error: 'overloaded' });
      yield result({ structured_output: { summary: 'recovered' } });
    });
    expect(await overloaded.run(request())).toMatchObject({ status: 'succeeded', output: { summary: 'recovered' } });
  });

  it('refuses to run without a key and reports availability without calling the SDK', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    const h = harness(async function* () {
      yield result();
    }, {});
    expect(await h.adapter.available()).toEqual({ ok: false, detail: expect.stringContaining('ANTHROPIC_API_KEY') });
    expect(await h.run(request())).toMatchObject({ status: 'failed', failureClass: 'auth' });
    expect(h.calls).toHaveLength(0);

    vi.stubEnv('ANTHROPIC_API_KEY', KEY);
    expect(await h.adapter.available()).toMatchObject({ ok: true });
    expect((await h.run(request())).failureClass).toBe('invalid_output');
    expect(h.options().env).toMatchObject({ ANTHROPIC_API_KEY: KEY });
    expect(h.adapter.provider).toBe('claude');
  });

  it('on the CLI login: runs without a key, passes none on, and marks the cost as an estimate', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', KEY);
    vi.stubEnv('CLAUDE_CONFIG_DIR', CWD);
    const h = harness(async function* () {
      yield result({ structured_output: { summary: 'fixed' } });
    }, { auth: 'cli', apiKey: KEY });
    expect(await h.run(request())).toMatchObject({ status: 'succeeded', usage: { ...USAGE, estimated: true } });
    // a key in the server's environment must not be what pays for a run that was meant for the subscription
    expect(h.options().env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(h.options().env).toMatchObject({ CLAUDE_CONFIG_DIR: CWD });
    // no login file in that directory: everywhere but macOS (Keychain) that is reported as not signed in
    expect(await h.adapter.available()).toEqual(process.platform === 'darwin' ? { ok: true, detail: expect.stringContaining('cannot be checked') } : { ok: false, detail: expect.stringContaining('No Claude Code login') });
  });

  it('with several accounts: a run one account refuses goes on with the next, each on its own login', async () => {
    const dirs = { own: undefined, second: 'D:/accounts/second', third: 'D:/accounts/third' } as const;
    const out: [string, number | null][] = [];
    const accounts = (ids: (keyof typeof dirs)[]) => ({
      provider: 'claude' as const,
      pick: (except?: ReadonlySet<string>) => ids.filter((id) => !except?.has(id)).map((id) => ({ id, dir: dirs[id], name: `${id}@example.com` }))[0] ?? null,
      out: (id: string, retryAfterMs: number | null) => void out.push([id, retryAfterMs]),
    });
    const LIMIT = "You've hit your weekly limit · resets Dec 15, 10am (Asia/Bangkok)";
    const refused = async function* (options: Options): AsyncGenerator<SDKMessage> {
      if (options.env!.CLAUDE_CONFIG_DIR === dirs.third) return void (yield result({ structured_output: { summary: 'fixed' } }));
      yield message({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: Math.floor(Date.now() / 1000) + 600 } });
      // as Claude Code does on a used-up plan: it says so in an error result, then exits, which the SDK throws
      yield result({ is_error: true, api_error_status: 429, result: LIMIT });
      throw new Error(`Claude Code returned an error result: ${LIMIT}`);
    };

    const h = harness(refused, { auth: 'cli', accounts: accounts(['own', 'second', 'third']) });
    expect(await h.run(request())).toMatchObject({ status: 'succeeded', output: { summary: 'fixed' } });
    expect(h.calls.map((call) => call.options.env!.CLAUDE_CONFIG_DIR)).toEqual([undefined, dirs.second, dirs.third]);
    expect(out.map(([id]) => id)).toEqual(['own', 'second']);
    expect(out[0]![1]).toBeGreaterThan(590_000);
    expect(h.events.filter((e) => e.type === 'log').map((e) => e.type === 'log' && e.line)).toEqual([
      'Claude refused own@example.com (rate limited); continuing on second@example.com.',
      'Claude refused second@example.com (rate limited); continuing on third@example.com.',
    ]);

    // nobody left: the refusal is the answer, as with one account
    const all = harness(refused, { auth: 'cli', accounts: accounts(['own', 'second']) });
    expect(await all.run(request())).toMatchObject({ status: 'failed', failureClass: 'rate_limit', failureDetail: LIMIT });
    expect(all.calls).toHaveLength(2);

    // an overloaded service refuses every account alike: nobody is rested and nothing is tried twice
    out.length = 0;
    const overloaded = harness(async function* () {
      yield result({ is_error: true, api_error_status: 529, result: 'API Error: 529 overloaded_error' });
    }, { auth: 'cli', accounts: accounts(['own', 'second']) });
    expect(await overloaded.run(request())).toMatchObject({ status: 'failed', failureClass: 'rate_limit' });
    expect([overloaded.calls.length, out]).toEqual([1, []]);

    // a sign-in that stopped working: the next account takes over; with nobody to take over it is reported as it is
    const signedOut = async function* (options: Options): AsyncGenerator<SDKMessage> {
      if (options.env!.CLAUDE_CONFIG_DIR === dirs.second) return void (yield result({ structured_output: { summary: 'fixed' } }));
      yield assistant([{ type: 'text', text: 'Please run /login' }], 'authentication_failed');
      yield result({ is_error: true, api_error_status: 401, result: 'Invalid authentication credentials' });
    };
    const moved = harness(signedOut, { auth: 'cli', accounts: accounts(['own', 'second']) });
    expect(await moved.run(request())).toMatchObject({ status: 'succeeded' });
    expect(out.map(([id]) => id)).toEqual(['own']);
    expect(moved.events).toContainEqual({ type: 'log', line: 'Claude refused own@example.com (its sign-in was refused); continuing on second@example.com.' });
    out.length = 0;
    const alone = harness(signedOut, { auth: 'cli', accounts: accounts(['own']) });
    expect(await alone.run(request())).toMatchObject({ status: 'failed', failureClass: 'auth' });
    expect(out).toEqual([]);

    // a key has no accounts: one run, on the key
    const keyed = harness(refused, { apiKey: KEY, accounts: accounts(['own', 'second']) });
    expect(await keyed.run(request())).toMatchObject({ status: 'failed', failureClass: 'rate_limit' });
    expect(keyed.calls).toHaveLength(1);
  });

  it('starts over without a session that is not kept under the login it runs on', async () => {
    const h = harness(async function* (options) {
      if (options.resume) return void (yield result({ subtype: 'error_during_execution', is_error: true, errors: ['No conversation found with session ID: sess-0'] }));
      yield result({ structured_output: { summary: 'fixed' } });
    });
    expect(await h.run(request({ resumeSession: 'sess-0' }))).toMatchObject({ status: 'succeeded', sessionRef: 'sess-1' });
    expect(h.calls.map((call) => call.options.resume)).toEqual(['sess-0', undefined]);
  });

  it('times out a run that never finishes and aborts the SDK', async () => {
    const h = harness(async function* () {
      yield assistant([{ type: 'text', text: 'thinking' }]);
      await never;
    });
    const res = await h.run(request({ limits: { maxTurns: 12, timeoutMs: 60, maxCostUsd: 2 } }));
    expect(res).toMatchObject({ status: 'timeout', failureClass: 'timeout', output: null, sessionRef: 'sess-1' });
    expect(h.options().abortController!.signal.aborted).toBe(true);
  });

  it('reports external cancellation as cancelled', async () => {
    const h = harness(async function* (options) {
      yield assistant([{ type: 'text', text: 'working' }]);
      h.controller.abort();
      // the real SDK ends its stream when its abortController fires
      await new Promise((resolve) => options.abortController!.signal.addEventListener('abort', resolve));
      throw new Error('aborted by the SDK');
    });
    expect(await h.run(request())).toMatchObject({ status: 'cancelled', failureClass: 'cancelled', failureDetail: 'The run was cancelled.' });
    expect(h.options().abortController!.signal.aborted).toBe(true);

    const early = harness(async function* () {
      await never;
      yield result();
    });
    early.controller.abort();
    expect(await early.run(request())).toMatchObject({ status: 'cancelled', failureClass: 'cancelled' });
  });

  it('aborts with a budget failure when the reported cost passes the limit', async () => {
    const h = harness(async function* () {
      yield result({ subtype: 'error_max_budget_usd', is_error: true, total_cost_usd: 2.31 });
      await never;
    });
    const res = await h.run(request());
    expect(res).toMatchObject({ status: 'failed', failureClass: 'budget', usage: { ...USAGE, costUsd: 2.31 } });
    expect(h.options().abortController!.signal.aborted).toBe(true);
    expect(h.events).toContainEqual({ type: 'usage', usage: { ...USAGE, costUsd: 2.31 } });

    const turns = harness(async function* () {
      yield result({ subtype: 'error_max_turns', is_error: true });
    });
    expect(await turns.run(request())).toMatchObject({ status: 'failed', failureClass: 'budget', failureDetail: expect.stringContaining('12 turns') });
  });

  it('passes an allowlisted environment, never the whole process environment', async () => {
    vi.stubEnv('GITHUB_TOKEN', 'ghp_must_not_leak');
    vi.stubEnv('GH_TOKEN', 'gho_must_not_leak');
    vi.stubEnv('OPENAI_API_KEY', 'sk-other-provider');
    vi.stubEnv('CRAFTOPS_SESSION_SECRET', 'hunter2');
    const h = harness(async function* () {
      yield result({ structured_output: {} });
    });
    await h.run(request());
    const env = h.options().env!;
    expect(env).toMatchObject({ ANTHROPIC_API_KEY: KEY, PATH: process.env.PATH });
    for (const leaked of ['GITHUB_TOKEN', 'GH_TOKEN', 'OPENAI_API_KEY', 'CRAFTOPS_SESSION_SECRET']) expect(env).not.toHaveProperty(leaked);
    expect(JSON.stringify(env)).not.toMatch(/must_not_leak|sk-other-provider|hunter2/);
    const allowed = ['PATH', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'TMPDIR', 'SystemRoot', 'ComSpec', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA', 'LANG', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS'];
    expect(Object.keys(env).filter((k) => !allowed.includes(k))).toEqual([]);
  });

  it('gives read-only runs only read tools and enforces the tool policy on every call', async () => {
    const h = harness(async function* () {
      yield result({ structured_output: {} });
    });
    await h.run(request({ role: 'review', readOnly: true }));
    const options = h.options();
    expect(options.tools).toEqual(['Read', 'Grep', 'Glob', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'Agent', 'Skill']);


    expect(await ask(options, 'Read', { file_path: 'src/a.ts' })).toEqual({ behavior: 'allow', updatedInput: { file_path: 'src/a.ts' } });
    expect(await ask(options, 'StructuredOutput', { summary: 'x' })).toMatchObject({ behavior: 'allow' });
    for (const [tool, input] of [['Bash', { command: 'git status' }], ['Edit', { file_path: 'src/a.ts' }], ['Write', { file_path: 'src/a.ts' }], ['WebFetch', { url: 'https://example.com' }], ['Read', { file_path: '../t2/x' }]] as const) {
      expect(await ask(options, tool, input)).toMatchObject({ behavior: 'deny', message: expect.any(String) });
      expect(await hook(options, tool, input)).toEqual(DENIED);
    }
    expect(await hook(options, 'Read', { file_path: 'src/a.ts' })).toEqual({});

    const impl = harness(async function* () {
      yield result({ structured_output: {} });
    });
    await impl.run(request());
    expect(await ask(impl.options(), 'Bash', { command: 'git status' })).toMatchObject({ behavior: 'allow' });
    expect(await ask(impl.options(), 'Write', { file_path: 'src/new.ts', content: 'x' })).toMatchObject({ behavior: 'allow' });
    expect(await ask(impl.options(), 'Bash', { command: 'git push origin HEAD' })).toMatchObject({ behavior: 'deny' });
    expect(await hook(impl.options(), 'Bash', { command: 'curl https://example.com' })).toEqual(DENIED);
    expect(await hook(impl.options(), 'Write', { file_path: '../outside.txt', content: 'x' })).toEqual(DENIED);
  });

  it('offers the screen tools only when the rules and the server have a screen for the run, and gives it back when the run ends', async () => {
    const acted: unknown[] = [];
    const released: string[] = [];
    const screen: ScreenPort = {
      available: () => ({ ok: true, detail: '' }),
      act: async (runId, action, ctx) => {
        acted.push([runId, action, ctx.cwd]);
        if (action.action === 'type') throw new Error('chrome can only be looked at');
        return { text: 'Done.', image: 'UE5H' };
      },
      release: (runId) => void released.push(runId),
      onTakenBack: () => () => {},
    };
    const script = async function* () {
      yield result({ structured_output: {} });
    };
    const h = harness(script, { apiKey: KEY, screen });
    await h.run(request({ screen: true }));
    const options = h.options();
    expect(told(options)).toContain('You are the implementer.\n\nYou can see and use the screen');
    expect(await hook(options, 'mcp__screen__click', { x: 1, y: 2 })).toEqual({});
    expect(await ask(options, 'mcp__screen__type', { text: 'x' })).toMatchObject({ behavior: 'allow' });
    expect(await hook(options, 'mcp__other__click', { x: 1, y: 2 })).toEqual(DENIED);

    // the tools the SDK serves in this process: one per screen action, answering with what the screen port says
    type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<unknown>;
    const tools = (options.mcpServers!.screen as unknown as { instance: { _registeredTools: Record<string, { handler: Handler }> } }).instance._registeredTools;
    expect(Object.keys(tools)).toEqual(['screenshot', 'click', 'drag', 'scroll', 'type', 'key', 'open']);
    expect(await tools.click!.handler({ x: 10, y: 20 }, {})).toEqual({ content: [{ type: 'text', text: 'Done.' }, { type: 'image', data: 'UE5H', mimeType: 'image/png' }] });
    expect(await tools.type!.handler({ text: 'gh pr merge' }, {})).toEqual({ content: [{ type: 'text', text: 'chrome can only be looked at' }], isError: true });
    expect(acted).toEqual([['run-1', { action: 'click', x: 10, y: 20 }, CWD], ['run-1', { action: 'type', text: 'gh pr merge' }, CWD]]);
    expect(released).toEqual(['run-1']);

    // no permission, a comparison, no workspace, or no screen available
    const unavailable: ScreenPort = { ...screen, available: () => ({ ok: false, detail: 'Screen control needs a server on Windows.' }) };
    for (const [req, port] of [[request(), screen], [request({ screen: true, research: true }), screen], [request({ screen: true, cwd: null }), screen], [request({ screen: true }), unavailable], [request({ screen: true }), undefined]] as const) {
      const plain = harness(script, { apiKey: KEY, screen: port });
      await plain.run(req);
      expect(plain.options().mcpServers).toBeUndefined();
      expect(told(plain.options())).not.toContain('You can see and use the screen');
      expect(await hook(plain.options(), 'mcp__screen__click', { x: 1, y: 2 })).toEqual(DENIED);
    }
  });

  it('isolates comparisons from earlier sessions, account and project setup, and tools outside checkout reads and search', async () => {
    const outside = process.platform === 'win32' ? 'C:\\claude-config' : '/srv/claude-config';
    vi.stubEnv('CLAUDE_CONFIG_DIR', outside);
    const script = async function* () {
      yield result({ structured_output: {} });
    };
    const h = harness(script);
    const req = request({ role: 'plan', research: true, web: true, projectSetup: true, readDirs: [outside], resumeSession: 'old-session' });
    expect(await h.run(req)).toMatchObject({ status: 'succeeded', sessionRef: null });
    const options = h.options();
    expect(options).toMatchObject({
      systemPrompt: req.system, tools: ['Read', 'Grep', 'Glob', 'WebSearch'], settingSources: [], plugins: [], skills: [],
      strictMcpConfig: true, verbatimPrompts: true, resume: undefined, persistSession: false, additionalDirectories: undefined,
    });
    for (const tool of ['Read', 'Grep', 'Glob', 'WebSearch', 'StructuredOutput']) expect(await hook(options, tool, {})).toEqual({});
    for (const tool of ['Write', 'Edit', 'Bash', 'TaskCreate', 'WebFetch', 'Agent', 'Skill', 'mcp__github__create_issue']) {
      expect(await hook(options, tool, {}), tool).toEqual(DENIED);
      expect(await ask(options, tool, {}), tool).toMatchObject({ behavior: 'deny' });
    }
    expect(await hook(options, 'Read', { file_path: `${outside}/plugins/example.txt` })).toEqual(DENIED);

    const offline = harness(script);
    await offline.run({ ...req, web: false });
    expect(offline.options().tools).toEqual(['Read', 'Grep', 'Glob']);
    expect(await hook(offline.options(), 'WebSearch', { query: 'release notes' })).toEqual(DENIED);
  });

  it('counts only successful comparison searches, without logging their tool requests or response contents', async () => {
    const h = harness(async function* (options) {
      const search = async function* (id: string, query: string, event: 'PostToolUse' | 'PostToolUseFailure') {
        yield assistant([{ type: 'tool_use', id, name: 'WebSearch', input: { query } }]);
        await options.hooks![event]![0]!.hooks[0]!({
          hook_event_name: event, tool_name: 'WebSearch', tool_input: { query }, tool_response: 'untrusted results',
          tool_use_id: id, session_id: 's', transcript_path: '', cwd: CWD,
        } as HookInput, id, { signal: new AbortController().signal });
      };
      yield* search('a', 'release notes', 'PostToolUseFailure');
      yield* search('b', '  ', 'PostToolUse');
      yield* search('c', '  product docs ', 'PostToolUse');
      yield result({ structured_output: {} });
    });
    await h.run(request({ role: 'plan', research: true, readOnly: true, web: true }));
    expect(h.events).toEqual([{ type: 'tool', name: 'WebSearch', summary: 'product docs' }, { type: 'usage', usage: USAGE }]);
  });

  it('lets a run search the web and open public pages only where the rules say so, and tells it which it is', async () => {
    const script = async function* () {
      yield result({ structured_output: {} });
    };
    const search = ['WebSearch', { query: 'release notes' }] as const;
    const page = ['WebFetch', { url: 'https://example.com/releases', prompt: 'What is new?' }] as const;

    const on = harness(script);
    await on.run(request({ role: 'review', readOnly: true, web: true }));
    expect(on.options().tools).toEqual(['Read', 'Grep', 'Glob', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'Agent', 'Skill', 'WebSearch', 'WebFetch']);
    expect(told(on.options())).toContain('You are the implementer.\n\nYou can search the web');
    for (const [tool, input] of [search, page]) expect(await hook(on.options(), tool, input), tool).toEqual({});
    expect(await ask(on.options(), ...page)).toMatchObject({ behavior: 'allow' });
    // this computer is not the web
    expect(await hook(on.options(), 'WebFetch', { url: 'http://localhost:7420/api/v1/health' })).toEqual(DENIED);
    // a subagent works here, with the same checks: no copy of the workspace of its own
    expect(await hook(on.options(), 'Agent', { description: 'Look', prompt: 'Where is it?' })).toEqual({});
    expect(await hook(on.options(), 'Agent', { description: 'Look', prompt: 'Where is it?', isolation: 'worktree' })).toEqual(DENIED);

    // the rules did not ask for it, or the run has no workspace
    for (const req of [request(), request({ web: true, cwd: null })]) {
      const off = harness(script);
      await off.run(req);
      expect(off.options().tools).not.toContain('WebSearch');
      expect(told(off.options())).not.toContain('You can search the web');
      for (const [tool, input] of [search, page]) expect(await hook(off.options(), tool, input), tool).toEqual(DENIED);
    }
  });

  it('runs triage with no tools in an empty temporary directory that is removed afterwards', async () => {
    const seen = { cwd: '', entries: ['not run'] };
    const h = harness(async function* (options) {
      Object.assign(seen, { cwd: options.cwd!, entries: readdirSync(options.cwd!) });
      yield result({ structured_output: { eligible: true } });
    });
    const res = await h.run(request({ role: 'triage', cwd: null, readOnly: true }));
    expect(res.status).toBe('succeeded');
    expect(seen.entries).toEqual([]);
    expect(seen.cwd).not.toBe(process.cwd());
    expect(existsSync(seen.cwd)).toBe(false);
    expect(h.options()).toMatchObject({ tools: [], persistSession: false, settingSources: [] });
    expect(await h.options().canUseTool!('Read', { file_path: 'x' }, { signal: h.controller.signal, toolUseID: 't', requestId: 'r' })).toMatchObject({ behavior: 'deny' });
  });

  it('starts Claude Code itself for a run in a checkout: its instructions, the operator’s setup, and the checkout’s only when told it is unchanged', async () => {
    const config = process.platform === 'win32' ? 'C:\\claude-config' : '/srv/claude-config';
    const inConfig = (...parts: string[]) => [config, ...parts].join(process.platform === 'win32' ? '\\' : '/');
    vi.stubEnv('CLAUDE_CONFIG_DIR', config);
    const script = async function* () {
      yield result({ structured_output: {} });
    };

    const own = harness(script);
    await own.run(request());
    expect(own.options()).toMatchObject({ systemPrompt: { type: 'preset', preset: 'claude_code' }, settingSources: ['user'], strictMcpConfig: true });
    // a skill, and the files it brings: read, never written, and nothing else of the setup
    expect(await hook(own.options(), 'Skill', { skill: 'release' })).toEqual({});
    expect(await hook(own.options(), 'Read', { file_path: inConfig('skills', 'release', 'SKILL.md') })).toEqual({});
    expect(await hook(own.options(), 'Read', { file_path: inConfig('plugins', 'cache', 'x', 'skills', 'y', 'notes.md') })).toEqual({});
    for (const [tool, input] of [['Write', { file_path: inConfig('skills', 'release', 'SKILL.md'), content: 'x' }], ['Read', { file_path: inConfig('.credentials.json') }], ['Read', { file_path: inConfig('settings.json') }], ['mcp__github__create_issue', {}]] as const) {
      expect(await hook(own.options(), tool, input), `${tool} ${JSON.stringify(input)}`).toEqual(DENIED);
    }

    // the service compared the checkout's setup with its base branch and found it the same
    const both = harness(script);
    await both.run(request({ projectSetup: true }));
    expect(both.options()).toMatchObject({ settingSources: ['user', 'project'], strictMcpConfig: true });

    // a run without a checkout answers a question: no setup, no tools, the service's instructions alone
    const bare = harness(script);
    await bare.run(request({ cwd: null, projectSetup: true }));
    expect(bare.options()).toMatchObject({ systemPrompt: 'You are the implementer.', settingSources: [], tools: [] });
  });

  it('makes a build command wait for a slot, lets the run share it among its own commands, and gives it back at the end', async () => {
    const order: string[] = [];
    // a build of another run
    const other = await buildSlot(1, new AbortController().signal);
    const h = harness(async function* (options) {
      const call = (event: 'PreToolUse' | 'PostToolUse' | 'PostToolUseFailure', id: string, command: string) =>
        options.hooks![event]![0]!.hooks[0]!({ hook_event_name: event, tool_name: 'Bash', tool_input: { command }, tool_use_id: id, session_id: 's', transcript_path: '', cwd: CWD } as HookInput, id, { signal: new AbortController().signal });
      const first = call('PreToolUse', 'a', 'timeout 590 cargo test -p engine').then(() => order.push('a starts'));
      // not a build: it does not wait
      await call('PreToolUse', 'c', 'git status');
      order.push('git status ran');
      other();
      await first;
      // the run's second build does not wait behind its first
      await call('PreToolUse', 'b', 'cargo test --lib');
      order.push('b starts');
      await call('PostToolUseFailure', 'a', 'timeout 590 cargo test -p engine');
      order.push(`${buildLoad().running} running after a ended`);
      // the answer comes while `b` still holds the slot
      yield result({ structured_output: {} });
    });
    expect(await h.run(request({ builds: { slots: 1, commands: ['cargo test'] } }))).toMatchObject({ status: 'succeeded' });
    expect(order).toEqual(['git status ran', 'a starts', 'b starts', '1 running after a ended']);
    expect(h.events).toContainEqual({ type: 'log', line: 'Waiting for a build slot: 1 build is running.' });
    expect(buildLoad()).toEqual({ running: 0, waiting: 0 });
    expect(h.options().env).toMatchObject({ CARGO_BUILD_JOBS: String(availableParallelism()) });
    // the wait may take as long as the run may
    expect(h.options().hooks!.PreToolUse![0]!.timeout).toBe(5);
  });

  it('does not charge a build wait to the active deadline and reports the grant', async () => {
    vi.useFakeTimers();
    const other = await buildSlot(1, new AbortController().signal);
    try {
      const h = harness(async function* (options) {
        await hook(options, 'Bash', { command: 'cargo test' });
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        yield result({ structured_output: {} });
      });
      const pending = h.run(request({ builds: { slots: 1, commands: ['cargo test'] } }));
      await vi.advanceTimersByTimeAsync(4_000);
      expect(buildLoad().waiting).toBe(1);
      other();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await pending).toMatchObject({ status: 'succeeded' });
      expect(h.events).toContainEqual({ type: 'log', line: 'Build slot granted after 4s in the queue.' });
      expect(buildLoad()).toEqual({ running: 0, waiting: 0 });
    } finally {
      other();
      vi.useRealTimers();
    }
  });

  it('does not wait forever when a compiler never returns its slot', async () => {
    vi.useFakeTimers();
    const other = await buildSlot(1, new AbortController().signal);
    try {
      const h = harness(async function* (options) {
        await hook(options, 'Bash', { command: 'cargo test' });
        await never;
        yield result({ structured_output: {} });
      });
      const pending = h.run(request({ builds: { slots: 1, commands: ['cargo test'] } }));
      await vi.advanceTimersByTimeAsync(9_999);
      expect(buildLoad().waiting).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toMatchObject({ status: 'timeout' });
      expect(buildLoad().waiting).toBe(0);
    } finally {
      other();
      vi.useRealTimers();
    }
  });

  it('prevents background builds from outliving their slot', async () => {
    const h = harness(async function* (options) {
      expect(await hook(options, 'Bash', { command: 'cargo test >log 2>&1 &' })).toMatchObject(DENIED);
      expect(await hook(options, 'Bash', { command: 'cargo test', run_in_background: true })).toMatchObject(DENIED);
      expect(buildLoad()).toEqual({ running: 0, waiting: 0 });
      yield result({ structured_output: {} });
    });
    expect(await h.run(request({ builds: { slots: 1, commands: ['cargo test'] } }))).toMatchObject({ status: 'succeeded' });
  });

  it('a run stopped while it waits for a slot holds none', async () => {
    const other = await buildSlot(1, new AbortController().signal);
    const h = harness(async function* (options) {
      void hook(options, 'Bash', { command: 'cargo test' });
      yield assistant([{ type: 'text', text: 'running the tests' }]);
      h.controller.abort();
      await never;
    });
    expect(await h.run(request({ builds: { slots: 1, commands: ['cargo test'] } }))).toMatchObject({ status: 'cancelled' });
    expect(buildLoad()).toEqual({ running: 1, waiting: 0 });
    other();
    expect(buildLoad()).toEqual({ running: 0, waiting: 0 });
  });

  it('a run without the build rule never waits', async () => {
    const h = harness(async function* (options) {
      await hook(options, 'Bash', { command: 'cargo test' });
      await hook(options, 'Bash', { command: 'cargo test' });
      yield result({ structured_output: {} });
    });
    expect(await h.run(request())).toMatchObject({ status: 'succeeded' });
    expect(h.options().env).not.toHaveProperty('CARGO_BUILD_JOBS');
  });

  it.runIf(process.platform === 'win32')('on Windows, stopping a run ends what the CLI started, also what Windows no longer links to it', async () => {
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    // the way Git Bash runs a command: the process in between ends, and the command is left without a parent
    const between = "const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' }); console.log(c.pid); c.unref();";
    // stands in for the CLI: runs the command when told to
    const cli = `process.stdin.once('data', () => require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(between)}], { stdio: ['ignore', 'inherit', 'ignore'] })); setInterval(() => {}, 1000);`;
    let started = 0;
    const h = harness(async function* (options) {
      const child = options.spawnClaudeCodeProcess!({ command: process.execPath, args: ['-e', cli], env: process.env, signal: new AbortController().signal });
      await runJobs.settled();
      child.stdin.write('go');
      started = Number(await new Promise<string>((resolve) => child.stdout.once('data', (chunk) => resolve(String(chunk)))));
      yield assistant([{ type: 'text', text: 'running the tests' }]);
      h.controller.abort();
      await never;
    });
    // the helper compiles as it starts: that takes seconds on a busy computer
    expect(await h.run(request({ limits: { ...request().limits, timeoutMs: 50_000 } }))).toMatchObject({ status: 'cancelled' });
    expect(started).toBeGreaterThan(0);
    await vi.waitFor(() => expect(alive(started)).toBe(false), { timeout: 15_000, interval: 200 });
  }, 60_000);

  it('masks the provider key in log lines and tool summaries', async () => {
    const h = harness(async function* () {
      yield assistant([
        { type: 'text', text: `the key is ${KEY}` },
        { type: 'tool_use', id: 't1', name: 'Bash', input: { command: `echo ${KEY}` } },
      ]);
      yield result({ structured_output: {} });
    });
    await h.run(request());
    expect(JSON.stringify(h.events)).not.toContain(KEY);
    expect(h.events[0]).toEqual({ type: 'log', line: 'the key is [REDACTED]' });
  });
});
