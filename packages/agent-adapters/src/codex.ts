import { homedir } from 'node:os';
import { join } from 'node:path';
import type { CodexOptions, ThreadEvent, ThreadOptions, TurnOptions, Usage as CodexUsage } from '@openai/codex-sdk';
import type { AgentAdapter, Usage } from '@craftops/contracts';
import { z } from 'zod';
import { agentEnv, classifyFailure, cliLogin, modelOf, runAgent, untilAborted } from './shared';
import type { AgentAuth } from './shared';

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

/**
 * What a model without an entry in the price table is charged at. Deliberately high and not any model's real price:
 * unpriced spend is over-counted, so the budget caps stop it early instead of never seeing it.
 */
export const CODEX_FALLBACK_PRICE: ModelPrice = { inputPerMTok: 20, outputPerMTok: 80 };

export interface CodexAdapterOptions {
  /** default `api-key`; `cli` runs on the Codex login saved on this computer and ignores any key */
  auth?: AgentAuth;
  /** defaults to the CODEX_API_KEY, then OPENAI_API_KEY environment variable, read at call time */
  apiKey?: string;
  /** USD per million tokens, keyed by the model id used in policy (including `default`). A model without an entry is charged at CODEX_FALLBACK_PRICE. */
  prices?: Record<string, ModelPrice>;
  codexFactory?: (options: CodexOptions) => CodexClient | Promise<CodexClient>;
}

const rate = z.number().nonnegative();
const priceTable = z.record(z.string(), z.strictObject({ inputPerMTok: rate, outputPerMTok: rate, cachedInputPerMTok: rate.optional() }));

/** Reads CRAFTOPS_CODEX_PRICES: JSON `{ "<model>": { "inputPerMTok": n, "outputPerMTok": n, "cachedInputPerMTok": n } }`, USD per million tokens. */
export function parseCodexPrices(raw: string | undefined): Record<string, ModelPrice> {
  if (!raw?.trim()) return {};
  try {
    return priceTable.parse(JSON.parse(raw));
  } catch (err) {
    // a table that cannot be read must not quietly become "no prices"
    throw new Error(`CRAFTOPS_CODEX_PRICES must be JSON like {"<model>":{"inputPerMTok":1,"outputPerMTok":2,"cachedInputPerMTok":0.5}}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Codex reports tokens only, so cost is always an estimate. `input_tokens` includes the cached ones; `output_tokens` includes reasoning. */
function estimate(tokens: CodexUsage, price: ModelPrice): Usage {
  const cached = Math.min(tokens.cached_input_tokens, tokens.input_tokens);
  const fresh = tokens.input_tokens - cached;
  const costUsd = (fresh * price.inputPerMTok + cached * (price.cachedInputPerMTok ?? price.inputPerMTok) + tokens.output_tokens * price.outputPerMTok) / 1_000_000;
  return { inputTokens: fresh, outputTokens: tokens.output_tokens, cacheReadTokens: cached, cacheWriteTokens: tokens.cache_write_input_tokens ?? 0, costUsd, estimated: true };
}

export function createCodexAdapter(opts: CodexAdapterOptions = {}): AgentAdapter {
  const cli = opts.auth === 'cli';
  // `||`: a variable that is set but empty counts as not set
  const apiKey = () => (cli ? '' : opts.apiKey || process.env.CODEX_API_KEY || process.env.OPENAI_API_KEY || '');

  return {
    provider: 'codex',

    async available() {
      if (cli) return cliLogin('Codex', join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'auth.json'), 'codex login');
      return apiKey() ? { ok: true, detail: 'An OpenAI API key is configured.' } : { ok: false, detail: 'Neither CODEX_API_KEY nor OPENAI_API_KEY is set on the server.' };
    },

    async run(req, ctx) {
      const key = apiKey();
      return runAgent(req, ctx, key, async (run) => {
        // without a key the CLI would fall back to a personal login stored on this machine; that only happens when `cli` asks for it
        if (!cli && !key) return run.fail('auth', 'Neither CODEX_API_KEY nor OPENAI_API_KEY is set on the server.');

        const codexOptions: CodexOptions = {
          // no key at all under `cli`: the CLI then signs in with its own saved login
          ...(key && { apiKey: key }),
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
            const price = opts.prices?.[req.model];
            if (!price) run.log(`No price is configured for the Codex model "${req.model}" (CRAFTOPS_CODEX_PRICES): its cost is estimated at the fallback price.`);
            const usage = estimate(event.usage, price ?? CODEX_FALLBACK_PRICE);
            run.usage(usage);
            // Codex reports tokens only when a turn ends, so this is the first moment the limit can be checked
            if (usage.costUsd > req.limits.maxCostUsd) return run.fail('budget', `The estimated cost of $${usage.costUsd.toFixed(2)} went over the limit of $${req.limits.maxCostUsd}.`);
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
