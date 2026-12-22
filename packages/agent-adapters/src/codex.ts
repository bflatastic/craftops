import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { tracingChannel } from 'node:diagnostics_channel';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { CodexOptions, ThreadEvent, ThreadOptions, TurnOptions, Usage as CodexUsage } from '@openai/codex-sdk';
import type { AgentAdapter, AgentRunRequest, AgentRunResult, Usage } from '@craftops/contracts';
import { z } from 'zod';
import { runOnAccounts } from './accounts';
import type { Accounts } from './accounts';
import { buildEnv } from './build-gate';
import { codexEnv } from './codex-accounts';
import { classifyFailure, cliLogin, modelOf, restrictResearch, runAgent, untilAborted, webPrompt } from './shared';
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
 * OpenAI's standard list prices in USD per million tokens (developers.openai.com/api/docs/pricing, checked 2026-12-15).
 * shortcut: the higher rates for a request over 272k input tokens are not applied (a turn reports one sum over all its requests), set CRAFTOPS_CODEX_PRICES if that matters.
 */
export const CODEX_PRICES: Record<string, ModelPrice> = {
  'gpt-6.3-astra': { inputPerMTok: 8, cachedInputPerMTok: 0.4, outputPerMTok: 40 },
  'gpt-6.2-astra': { inputPerMTok: 8, cachedInputPerMTok: 0.4, outputPerMTok: 40 },
  'gpt-6.2-sol': { inputPerMTok: 2, cachedInputPerMTok: 0.1, outputPerMTok: 10 },
  'gpt-6.1-sol': { inputPerMTok: 2, cachedInputPerMTok: 0.1, outputPerMTok: 10 },
  'gpt-6.1-terra': { inputPerMTok: 1, cachedInputPerMTok: 0.05, outputPerMTok: 5 },
  'gpt-6-astra': { inputPerMTok: 10, cachedInputPerMTok: 1, outputPerMTok: 50 },
  'gpt-6-sol': { inputPerMTok: 2, cachedInputPerMTok: 0.2, outputPerMTok: 10 },
  'gpt-6-luna': { inputPerMTok: 0.1, cachedInputPerMTok: 0.01, outputPerMTok: 0.5 },
  'gpt-5.6-sol': { inputPerMTok: 5, cachedInputPerMTok: 0.5, outputPerMTok: 30 },
  'gpt-5.6-terra': { inputPerMTok: 2, cachedInputPerMTok: 0.2, outputPerMTok: 12 },
  'gpt-5.6-luna': { inputPerMTok: 0.2, cachedInputPerMTok: 0.02, outputPerMTok: 1.2 },
  'gpt-5.3-codex': { inputPerMTok: 1.75, cachedInputPerMTok: 0.175, outputPerMTok: 14 },
};

/**
 * What a model with no known price is charged at. Deliberately high and not any model's real price:
 * unpriced spend is over-counted, so the budget caps stop it early instead of never seeing it.
 */
export const CODEX_FALLBACK_PRICE: ModelPrice = { inputPerMTok: 20, outputPerMTok: 80 };

export interface CodexAdapterOptions {
  /** default `api-key`; `cli` runs on the Codex login saved on this computer and ignores any key */
  auth?: AgentAuth;
  /** defaults to the CODEX_API_KEY, then OPENAI_API_KEY environment variable, read at call time */
  apiKey?: string;
  /** USD per million tokens, keyed by the model id used in policy (including `default`); wins over CODEX_PRICES. A model in neither is charged at CODEX_FALLBACK_PRICE. */
  prices?: Record<string, ModelPrice>;
  codexFactory?: (options: CodexOptions) => CodexClient | Promise<CodexClient>;
  /** the subscriptions to run on, under `cli`: a run that one refuses goes on with the next */
  accounts?: Pick<Accounts, 'provider' | 'pick' | 'out'>;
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

const codexHome = () => process.env.CODEX_HOME || join(homedir(), '.codex');

/** A separate CLI login does not inherit the desktop's Windows sandbox setup. */
export function codexSandboxDefaults(dir: string | undefined, platform = process.platform): NonNullable<CodexOptions['config']> {
  if (platform !== 'win32' || !dir || existsSync(join(dir, 'config.toml'))) return {};
  return { windows: { sandbox: 'unelevated' } };
}

// The SDK writes the prompt without a stdin error listener or a spawn hook. An early CLI exit can
// therefore crash the server with write EOF/EPIPE. Match only our own CLI by its per-turn signal,
// even when a cancelled turn is still preparing its schema file and hasn't spawned the CLI yet.
const promptErrors = new WeakMap<AbortSignal, (error: Error) => void>();
tracingChannel('child_process.spawn').start.subscribe((message) => {
  const { process: child, options } = message as { process?: ChildProcess; options?: SpawnOptions };
  const handle = options?.signal && promptErrors.get(options.signal);
  if (handle) child?.once('spawn', () => child.stdin?.on('error', handle));
});

/** The model `default` stands for: the top-level `model` of Codex's own config file. Null when it names none; which model Codex then picks is not known here. */
function configuredModel(): string | null {
  try {
    // only the keys before the first [table] are top-level
    const top = readFileSync(join(codexHome(), 'config.toml'), 'utf8').split(/^\s*\[/m)[0]!;
    return /^\s*model\s*=\s*["']([^"']+)["']/m.exec(top)?.[1] ?? null;
  } catch {
    return null;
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

  const accounts = cli ? opts.accounts : undefined;

  /** One attempt, on a new thread or the one to resume, under the login in `dir`. */
  const once = (req: AgentRunRequest, ctx: Parameters<AgentAdapter['run']>[1], dir?: string): Promise<AgentRunResult> => {
    const key = apiKey();
    return runAgent(req, ctx, key, async (run) => {
      // without a key the CLI would fall back to a personal login stored on this machine; that only happens when `cli` asks for it
      if (!cli && !key) return run.fail('auth', 'Neither CODEX_API_KEY nor OPENAI_API_KEY is set on the server.');

      const codexOptions: CodexOptions = {
        // no key at all under `cli`: the CLI then signs in with its own saved login
        ...(key && { apiKey: key }),
        env: codexEnv(dir, buildEnv(req.builds, 'direct')),
        // the trusted instructions go in as developer instructions; AGENTS.md from the untrusted checkout is not loaded
        config: {
          ...codexSandboxDefaults(dir),
          developer_instructions: req.cwd === null ? req.system : `${req.system}\n\n${webPrompt(req.web)}`,
          project_doc_max_bytes: 0,
        },
      };
      const threadOptions: ThreadOptions = {
        model: modelOf(req),
        modelReasoningEffort: req.reasoningEffort,
        workingDirectory: run.cwd,
        // triage runs in an empty temporary directory, which is not a repository
        skipGitRepoCheck: req.cwd === null,
        sandboxMode: req.readOnly || req.cwd === null ? 'read-only' : 'workspace-write',
        networkAccessEnabled: false,
        // the search is run by the provider; the sandbox itself stays without a network
        webSearchMode: req.web && req.cwd !== null ? 'live' : 'disabled',
        // unattended: nobody can answer an approval prompt, so anything outside the sandbox simply fails
        approvalPolicy: 'never',
      };

      const codex = await (opts.codexFactory ?? (async (o) => new (await import('@openai/codex-sdk')).Codex(o)))(codexOptions);
      const thread = req.resumeSession ? codex.resumeThread(req.resumeSession, threadOptions) : codex.startThread(threadOptions);
      let streamError: string | null = null;
      promptErrors.set(run.controller.signal, (error) => {
        streamError ??= `Could not send the prompt to Codex: ${error.message}`;
      });
      const { events } = await thread.runStreamed(req.prompt, { outputSchema: req.outputSchema, signal: run.controller.signal });

      let answer: string | null = null;
      let completed = false;
      for await (const event of untilAborted(events, run.controller.signal)) {
        if (event.type === 'thread.started' && !req.research) run.state.sessionRef = event.thread_id;
        else if (event.type === 'turn.completed') {
          completed = true;
          const model = modelOf(req) ?? configuredModel();
          const price = opts.prices?.[req.model] ?? (model ? CODEX_PRICES[model] : undefined);
          if (!price) run.log(`No price is configured for the Codex model "${model ?? req.model}" (CRAFTOPS_CODEX_PRICES): its cost is estimated at the fallback price.`);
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
          else if (item.type === 'web_search') {
            const query = req.research ? item.query.trim() : item.query;
            if (!req.research || (threadOptions.webSearchMode === 'live' && query)) run.tool('web_search', query);
          } else if (item.type === 'error') run.log(item.message);
        }
      }

      if (!completed) {
        const detail = streamError ?? 'Codex ended without completing the turn.';
        const { failureClass, retryAfterMs } = classifyFailure(detail);
        return run.fail(failureClass, detail, retryAfterMs);
      }
      return run.succeed(answer ?? '');
    });
  };

  return {
    provider: 'codex',

    async available() {
      if (cli) return cliLogin('Codex', join(codexHome(), 'auth.json'), 'codex login');
      return apiKey() ? { ok: true, detail: 'An OpenAI API key is configured.' } : { ok: false, detail: 'Neither CODEX_API_KEY nor OPENAI_API_KEY is set on the server.' };
    },

    // a thread kept under another login, or by another provider (the role was moved here from Claude): the work goes on without it
    run: (req, ctx) => runOnAccounts(accounts, /no rollout found/i, restrictResearch(req), ctx, (request, dir) => once(request, ctx, dir)),
  };
}
