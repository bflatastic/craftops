import type { CodexOptions, ThreadEvent, ThreadOptions, TurnOptions, Usage as CodexUsage } from '@openai/codex-sdk';
import type { AgentAdapter, Usage } from '@craftops/contracts';
import { agentEnv, classifyFailure, modelOf, runAgent, untilAborted } from './shared';

/** The part of the Codex SDK the adapter uses; injectable so tests need no network or credentials. */
export interface CodexThread {
  runStreamed(input: string, turnOptions?: TurnOptions): Promise<{ events: AsyncIterable<ThreadEvent> }>;
}
export interface CodexClient {
  startThread(options?: ThreadOptions): CodexThread;
  resumeThread(id: string, options?: ThreadOptions): CodexThread;
}

export interface ModelPrice {
  inputPerMTok: number;
  outputPerMTok: number;
  cachedInputPerMTok?: number;
}

export interface CodexAdapterOptions {
  /** defaults to the CODEX_API_KEY, then OPENAI_API_KEY environment variable, read at call time */
  apiKey?: string;
  /** USD per million tokens, keyed by the model id used in policy (including `default`). Without an entry cost is reported as 0. */
  prices?: Record<string, ModelPrice>;
  codexFactory?: (options: CodexOptions) => CodexClient | Promise<CodexClient>;
}

/** Codex reports tokens only, so cost is always an estimate. `input_tokens` includes the cached ones; `output_tokens` includes reasoning. */
function estimate(tokens: CodexUsage, price: ModelPrice | undefined): Usage {
  const cached = Math.min(tokens.cached_input_tokens, tokens.input_tokens);
  const fresh = tokens.input_tokens - cached;
  const costUsd = price ? (fresh * price.inputPerMTok + cached * (price.cachedInputPerMTok ?? price.inputPerMTok) + tokens.output_tokens * price.outputPerMTok) / 1_000_000 : 0;
  return { inputTokens: fresh, outputTokens: tokens.output_tokens, cacheReadTokens: cached, cacheWriteTokens: tokens.cache_write_input_tokens ?? 0, costUsd, estimated: true };
}

export function createCodexAdapter(opts: CodexAdapterOptions = {}): AgentAdapter {
  // `||`: a variable that is set but empty counts as not set
  const apiKey = () => opts.apiKey || process.env.CODEX_API_KEY || process.env.OPENAI_API_KEY || '';

  return {
    provider: 'codex',

    async available() {
      return apiKey() ? { ok: true, detail: 'An OpenAI API key is configured.' } : { ok: false, detail: 'Neither CODEX_API_KEY nor OPENAI_API_KEY is set on the server.' };
    },

    async run(req, ctx) {
      const key = apiKey();
      return runAgent(req, ctx, key, async (run) => {
        // without a key the CLI could fall back to a personal login stored on this machine; never do that silently
        if (!key) return run.fail('auth', 'Neither CODEX_API_KEY nor OPENAI_API_KEY is set on the server.');

        const codexOptions: CodexOptions = {
          apiKey: key,
          env: agentEnv({ CODEX_HOME: process.env.CODEX_HOME }),
          // the trusted instructions go in as developer instructions; AGENTS.md from the untrusted checkout is not loaded
          config: { developer_instructions: req.system, project_doc_max_bytes: 0 },
        };
        const threadOptions: ThreadOptions = {
          model: modelOf(req),
          modelReasoningEffort: req.reasoningEffort,
          workingDirectory: run.cwd,
          // triage runs in an empty temporary directory, which is not a repository
          skipGitRepoCheck: req.cwd === null,
          sandboxMode: req.readOnly || req.cwd === null ? 'read-only' : 'workspace-write',
          networkAccessEnabled: false,
          webSearchMode: 'disabled',
          // unattended: nobody can answer an approval prompt, so anything outside the sandbox simply fails
          approvalPolicy: 'never',
        };

        const codex = await (opts.codexFactory ?? (async (o) => new (await import('@openai/codex-sdk')).Codex(o)))(codexOptions);
        const thread = req.resumeSession ? codex.resumeThread(req.resumeSession, threadOptions) : codex.startThread(threadOptions);
        const { events } = await thread.runStreamed(req.prompt, { outputSchema: req.outputSchema, signal: run.controller.signal });

        let answer: string | null = null;
        let completed = false;
        let streamError: string | null = null;
        for await (const event of untilAborted(events, run.controller.signal)) {
          if (event.type === 'thread.started') run.state.sessionRef = event.thread_id;
          else if (event.type === 'turn.completed') {
            completed = true;
            run.usage(estimate(event.usage, opts.prices?.[req.model]));
          } else if (event.type === 'turn.failed') {
            const { failureClass, retryAfterMs } = classifyFailure(event.error.message);
            return run.fail(failureClass, event.error.message, retryAfterMs);
          } else if (event.type === 'error') streamError = event.message;
          else if (event.type === 'item.completed') {
            const item = event.item;
            if (item.type === 'agent_message') {
              answer = item.text;
              run.log(item.text);
            } else if (item.type === 'command_execution') run.tool('shell', item.command);
            else if (item.type === 'file_change') run.tool('apply_patch', item.changes.map((c) => `${c.kind} ${c.path}`).join(', '));
            else if (item.type === 'mcp_tool_call') run.tool(`${item.server}.${item.tool}`, '');
            else if (item.type === 'web_search') run.tool('web_search', item.query);
            else if (item.type === 'error') run.log(item.message);
          }
        }

        if (!completed) {
          const detail = streamError ?? 'Codex ended without completing the turn.';
          const { failureClass, retryAfterMs } = classifyFailure(detail);
          return run.fail(failureClass, detail, retryAfterMs);
        }
        return run.succeed(answer ?? '');
      });
    },
  };
}
