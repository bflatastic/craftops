import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Options, SDKAssistantMessageError, SDKMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import type { AgentAdapter, AgentRunRequest, AgentRunResult, FailureClass, ScreenPort, Usage } from '@craftops/contracts';
import { ScreenAction, ZERO_USAGE } from '@craftops/contracts';
import { claudeEnv } from './claude-accounts';
import type { ClaudeAccounts } from './claude-accounts';
import { SCREEN_PROMPT } from './screen';
import { agentEnv, classifyFailure, cliLogin, modelOf, runAgent, untilAborted } from './shared';
import type { AgentAuth } from './shared';
import { checkToolUse } from './tool-policy';
import type { ToolDecision } from './tool-policy';

/** The part of the Claude Agent SDK's `query` the adapter uses; injectable so tests need no network or credentials. */
export type ClaudeQuery = (params: { prompt: string; options: Options }) => AsyncIterable<SDKMessage>;

export interface ClaudeAdapterOptions {
  /** default `api-key`; `cli` runs on the Claude Code login saved on this computer and ignores any key */
  auth?: AgentAuth;
  /** defaults to the ANTHROPIC_API_KEY environment variable, read at call time */
  apiKey?: string;
  query?: ClaudeQuery;
  /** the screen of this computer, for runs whose rules allow it; without it no run gets the screen tools */
  screen?: ScreenPort;
  /** with `cli`: the sign-ins runs are spread over; a run refused on one goes on with the next. Without it every run uses the computer's own login. */
  accounts?: Pick<ClaudeAccounts, 'pick' | 'out'>;
}

const READ_TOOLS = ['Read', 'Grep', 'Glob'];
const WRITE_TOOLS = [...READ_TOOLS, 'Edit', 'Write', 'Bash'];
const SCREEN_TOOL = 'mcp__screen__';

const API_ERRORS: Partial<Record<SDKAssistantMessageError, FailureClass>> = {
  authentication_failed: 'auth',
  oauth_org_not_allowed: 'auth',
  cloud_credential_error: 'auth',
  account_on_hold: 'auth',
  verification_required: 'auth',
  billing_error: 'quota',
  rate_limit: 'rate_limit',
  overloaded: 'rate_limit',
};

/** Why Claude turned an account away, where another account may be let through. */
const REFUSALS: Partial<Record<string, string>> = { quota: 'its quota is used up', rate_limit: 'rate limited', auth: 'its sign-in was refused' };

/** modelUsage covers every model call of the run (the top-level `usage` field is main-loop only); cost is the provider's own figure. */
function usageOf(result: SDKResultMessage): Usage {
  const usage = { ...ZERO_USAGE, costUsd: Math.max(0, result.total_cost_usd || 0) };
  for (const model of Object.values(result.modelUsage ?? {})) {
    usage.inputTokens += model.inputTokens;
    usage.outputTokens += model.outputTokens;
    usage.cacheReadTokens += model.cacheReadInputTokens;
    usage.cacheWriteTokens += model.cacheCreationInputTokens;
  }
  return usage;
}

function summarize(input: unknown): string {
  const fields = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
  // never `content`, `old_string` or `new_string`: summaries must not carry file contents
  // of the screen tools only what is opened and which keys: never typed text
  const value = fields.command ?? fields.file_path ?? fields.pattern ?? fields.path ?? fields.target ?? fields.keys;
  return typeof value === 'string' ? value : '';
}

export function createClaudeAdapter(opts: ClaudeAdapterOptions = {}): AgentAdapter {
  const cli = opts.auth === 'cli';
  // `||`: a variable that is set but empty counts as not set
  const apiKey = () => (cli ? '' : opts.apiKey || process.env.ANTHROPIC_API_KEY || '');
  const accounts = cli ? opts.accounts : undefined;

  /** One run on the login in `dir` (undefined: the computer's own). */
  const once = (req: AgentRunRequest, ctx: Parameters<AgentAdapter['run']>[1], dir: string | undefined): Promise<AgentRunResult> => {
    const key = apiKey();
    const screen = req.screen && req.cwd !== null && opts.screen?.available().ok ? opts.screen : null;
    return runAgent(req, ctx, key, async (run) => {
      // without a key the CLI would fall back to a personal login stored on this machine; that only happens when `cli` asks for it
      if (!cli && !key) return run.fail('auth', 'ANTHROPIC_API_KEY is not set on the server.');

      const tools = req.cwd === null ? [] : req.readOnly ? READ_TOOLS : WRITE_TOOLS;
      const decide = (tool: string, input: unknown): ToolDecision => {
        try {
          // the screen has rules of its own, applied to every action by the driver
          if (screen && tool.startsWith(SCREEN_TOOL)) return { allow: true };
          if (tool !== 'StructuredOutput' && !tools.includes(tool)) return { allow: false, reason: `The ${tool} tool is not available in this run.` };
          return checkToolUse(tool, input, run.cwd, req.readDirs);
        } catch {
          return { allow: false, reason: 'The tool call could not be checked.' };
        }
      };

      const options: Options = {
        abortController: run.controller,
        cwd: run.cwd,
        additionalDirectories: req.readDirs,
        model: modelOf(req),
        effort: req.reasoningEffort,
        maxTurns: req.limits.maxTurns,
        maxBudgetUsd: req.limits.maxCostUsd,
        systemPrompt: screen ? `${req.system}\n\n${SCREEN_PROMPT}` : req.system,
        resume: req.resumeSession ?? undefined,
        outputFormat: { type: 'json_schema', schema: req.outputSchema },
        // nothing from the untrusted checkout or the operator's own Claude setup: no settings files, CLAUDE.md, hooks, plugins or MCP servers
        settingSources: [],
        strictMcpConfig: true,
        tools,
        permissionMode: 'default',
        canUseTool: async (tool, input) => {
          const decision = decide(tool, input);
          return decision.allow ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: decision.reason ?? 'Denied.' };
        },
        // canUseTool is only consulted when a call would prompt; this hook sees every call
        hooks: {
          PreToolUse: [
            {
              hooks: [
                async (input) => {
                  if (input.hook_event_name !== 'PreToolUse') return {};
                  const decision = decide(input.tool_name, input.tool_input);
                  return decision.allow ? {} : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: decision.reason } };
                },
              ],
            },
          ],
        },
        // the allowlist carries no key of its own, so `cli` can never be billed to a key that happens to be in the server's environment
        // No background commands: the run ends with its answer, so the agent could never read what one that ends later printed.
        env: { ...(cli ? claudeEnv(dir) : agentEnv({ ANTHROPIC_API_KEY: key })), CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' },
        // sessions are only resumed for workspace runs
        persistSession: req.cwd !== null,
      };

      const sdk = opts.query && !screen ? null : await import('@anthropic-ai/claude-agent-sdk');
      if (screen && sdk) {
        const tools = ScreenAction.options.map((option) => {
          const { action, ...shape } = option.shape;
          return sdk.tool(action.value, option.description ?? '', shape, async (args) => {
            try {
              const { text, image } = await screen.act(req.runId, ScreenAction.parse({ ...args, action: action.value }), { cwd: run.cwd, signal: run.controller.signal });
              return { content: [{ type: 'text', text }, ...(image ? [{ type: 'image' as const, data: image, mimeType: 'image/png' }] : [])] };
            } catch (error) {
              return { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true };
            }
          });
        });
        options.mcpServers = { screen: sdk.createSdkMcpServer({ name: 'screen', tools }) };
      }
      const query = opts.query ?? sdk!.query;
      let final: SDKResultMessage | null = null;
      let apiError: SDKAssistantMessageError | undefined;

      for await (const message of untilAborted(query({ prompt: req.prompt, options }), run.controller.signal)) {
        if ('session_id' in message && message.session_id) run.state.sessionRef = message.session_id;
        if (message.type === 'assistant') {
          apiError = message.error ?? apiError;
          for (const block of message.message.content) {
            if (block.type === 'text') run.log(block.text);
            else if (block.type === 'tool_use') run.tool(block.name, summarize(block.input));
          }
        } else if (message.type === 'system' && message.subtype === 'api_retry') {
          apiError = message.error;
          run.state.retryAfterMs = message.retry_delay_ms;
          const rejected = API_ERRORS[message.error];
          // the CLI retries a rejected key or an unpaid account for minutes; neither can succeed, so stop now
          if (rejected === 'auth' || rejected === 'quota') return run.fail(rejected, `The provider rejected the request: ${message.error} (HTTP ${message.error_status ?? 'unknown'}).`);
        } else if (message.type === 'rate_limit_event' && message.rate_limit_info.status === 'rejected') {
          apiError ??= 'rate_limit';
          const resetsAt = message.rate_limit_info.resetsAt;
          // epoch seconds or milliseconds: the SDK types do not say which
          if (resetsAt) run.state.retryAfterMs = Math.max(0, (resetsAt < 1e12 ? resetsAt * 1000 : resetsAt) - Date.now());
        } else if (message.type === 'result') {
          final = message;
          // on a subscription login the figure is what the API would have charged, not a bill
          run.usage(cli ? { ...usageOf(message), estimated: true } : usageOf(message));
          if (message.subtype === 'error_max_budget_usd' || (message.is_error && run.state.usage.costUsd > req.limits.maxCostUsd)) {
            run.stop('budget');
            break;
          }
          // An answer ends the run. The SDK closes its side after it, so a turn the CLI starts later (a background command
          // ended) has every tool call refused and ends in prose that would replace it. A result without an answer does not:
          // a resumed session first reports the commands its last run left behind, in a turn of its own, before the prompt.
          if (message.subtype === 'success' && message.structured_output != null) break;
        }
      }

      if (!final) return run.fail('provider_error', 'Claude ended without a result.');
      if (final.subtype === 'success' && !final.is_error) return run.succeed(final.structured_output ?? final.result);
      if (final.subtype === 'error_max_structured_output_retries') return run.fail('invalid_output', 'Claude could not produce an answer matching the output schema.');
      // FailureClass has no "turn limit": it is a spent run budget, like cost
      if (final.subtype === 'error_max_turns') return run.fail('budget', `Stopped after the limit of ${req.limits.maxTurns} turns.`);
      const detail = final.subtype === 'success' ? final.result : final.errors.join('; ');
      const classified = classifyFailure(detail, final.subtype === 'success' ? final.api_error_status : null);
      return run.fail((apiError && API_ERRORS[apiError]) ?? classified.failureClass, detail || final.subtype, classified.retryAfterMs);
    }).finally(() => screen?.release(req.runId));
  };

  return {
    provider: 'claude',

    async available() {
      if (cli) return cliLogin('Claude Code', join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), '.credentials.json'), 'claude');
      return apiKey() ? { ok: true, detail: 'An Anthropic API key is configured.' } : { ok: false, detail: 'ANTHROPIC_API_KEY is not set on the server.' };
    },

    async run(req, ctx) {
      const refused = new Set<string>();
      // one time limit for the whole run, however many accounts it takes
      const deadline = Date.now() + req.limits.timeoutMs;
      for (let request = req; ; ) {
        const account = accounts?.pick(refused);
        const result = await once({ ...request, limits: { ...request.limits, timeoutMs: Math.max(1, deadline - Date.now()) } }, ctx, account?.dir);
        // a session kept under another login, or by another provider: the work goes on without it
        if (request.resumeSession && result.status === 'failed' && /no conversation found/i.test(result.failureDetail ?? '')) {
          request = { ...request, resumeSession: null };
          continue;
        }
        // what another account can get past: a used-up plan, a rate limit, a sign-in that stopped working. An overloaded service refuses everyone.
        const why = REFUSALS[result.failureClass ?? ''];
        if (!account || !accounts || !why || /overloaded|\b529\b/i.test(result.failureDetail ?? '')) return result;
        refused.add(account.id);
        const next = accounts.pick(refused);
        // a sign-in that fails with nobody to take over is reported as it is, not as an account that is resting
        if (next || result.failureClass !== 'auth') accounts.out(account.id, result.retryAfterMs);
        if (!next) return result;
        ctx.onEvent({ type: 'log', line: `Claude refused ${account.name} (${why}); continuing on ${next.name}.` });
      }
    },
  };
}
