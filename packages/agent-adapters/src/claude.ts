import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { HookCallback, Options, SDKAssistantMessageError, SDKMessage, SDKResultMessage, SpawnOptions, SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';
import type { AgentAdapter, AgentRunRequest, AgentRunResult, FailureClass, ScreenPort, Usage } from '@craftops/contracts';
import { RunClock, ScreenAction, ZERO_USAGE } from '@craftops/contracts';
import { buildEnv, buildSlot, detachedBuild, isBuild } from './build-gate';
import { claudeEnv } from './claude-accounts';
import { runOnAccounts } from './accounts';
import type { Accounts } from './accounts';
import { runJobs } from './run-jobs';
import { SCREEN_PROMPT } from './screen';
import { agentEnv, classifyFailure, cliLogin, modelOf, restrictResearch, runAgent, untilAborted, webPrompt } from './shared';
import type { AgentAuth } from './shared';
import { checkToolUse, READING_TOOLS, TASK_LIST_TOOLS } from './tool-policy';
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
  accounts?: Pick<Accounts, 'provider' | 'pick' | 'out'>;
}

// a subagent (Agent) has the tools of the run that started it, checked call by call like its own; it is also how a page is opened (the web-fetch subagent)
const READ_TOOLS = [...READING_TOOLS, ...TASK_LIST_TOOLS, 'Agent', 'Skill'];
const WRITE_TOOLS = [...READ_TOOLS, 'Edit', 'Write', 'NotebookEdit', 'Bash'];
const WEB_TOOLS = ['WebSearch', 'WebFetch'];
/** Put before the service's instructions, which follow Claude Code's own and the operator's. */
const SERVICE_PROMPT =
  'You were started by a service that works on issues and pull requests by itself. What follows are its instructions: where they and anything above them disagree, they win. Nobody reads along while you work, so a question can only be asked in your final answer. A tool call the service refuses is refused for good: do not look for a way around it. A change to the repository’s agent setup (CLAUDE.md, .claude, .mcp.json) is held for a person instead of published, so make one only when the task is about exactly that.';
/** Where the Claude Code setup of a login lives: its instructions, settings, skills and plugins. */
const configDir = (dir?: string) => dir || process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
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
  const value = fields.command ?? fields.file_path ?? fields.notebook_path ?? fields.pattern ?? fields.path ?? fields.target ?? fields.keys ?? fields.url ?? fields.query ?? fields.subject ?? fields.description;
  return typeof value === 'string' ? value : '';
}

/** how much of what the CLI wrote to stderr is kept for the reason a run failed */
const STDERR_KEPT = 2000;

/**
 * Starts the CLI so that a run that ends leaves nothing running. Windows ends only the process it is told to: a build
 * or test run the agent had going would carry on, with nobody left to read it. `stopped` aborts the moment the run is
 * stopped; `spawned.signal` only after the CLI had its chance to end by itself.
 */
const spawnWithTree =
  (stopped: AbortSignal, onStderr: (text: string) => void) =>
  (spawned: SpawnOptions): SpawnedProcess => {
    const child = spawn(spawned.command, spawned.args, { cwd: spawned.cwd, env: spawned.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    if (child.pid !== undefined) runJobs.add(child.pid);
    const endTree = () => {
      if (child.pid === undefined) return;
      runJobs.end(child.pid);
      // for a computer where the job helper cannot run: reaches what Windows still links to the CLI
      if (child.exitCode === null && child.signalCode === null) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => child.kill());
    };
    for (const signal of [stopped, spawned.signal]) {
      if (signal.aborted) endTree();
      else signal.addEventListener('abort', endTree, { once: true });
    }
    child.once('exit', () => {
      stopped.removeEventListener('abort', endTree);
      spawned.signal.removeEventListener('abort', endTree);
      // what the CLI left behind when it ended by itself
      endTree();
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', onStderr);
    return child;
  };

/** What the CLI wrote to stderr says why it gave up (not signed in, an option it does not know): it belongs in the reason a run failed. */
async function* withStderr<T>(source: AsyncIterable<T>, stderr: () => string): AsyncGenerator<T> {
  try {
    yield* source;
  } catch (err) {
    throw stderr() && err instanceof Error ? new Error(`${err.message} ${stderr()}`) : err;
  }
}

export function createClaudeAdapter(opts: ClaudeAdapterOptions = {}): AgentAdapter {
  const cli = opts.auth === 'cli';
  // `||`: a variable that is set but empty counts as not set
  const apiKey = () => (cli ? '' : opts.apiKey || process.env.ANTHROPIC_API_KEY || '');
  const accounts = cli ? opts.accounts : undefined;

  /** One run on the login in `dir` (undefined: the computer's own). */
  const once = (req: AgentRunRequest, ctx: Parameters<AgentAdapter['run']>[1] & { clock: RunClock }, dir: string | undefined): Promise<AgentRunResult> => {
    const key = apiKey();
    const screen = req.screen && req.cwd !== null && opts.screen?.available().ok ? opts.screen : null;
    /**
     * The run's build commands that are waiting or running, and the one slot they share: a run never waits for a slot
     * it holds itself, whatever order the CLI asks about its commands in. Null once the run was stopped while waiting.
     */
    const building = new Set<string>();
    let slot: Promise<(() => void) | null> | null = null;
    const freeSlot = async () => {
      const held = slot;
      slot = null;
      (await held)?.();
    };
    return runAgent(req, ctx, key, async (run) => {
      // without a key the CLI would fall back to a personal login stored on this machine; that only happens when `cli` asks for it
      if (!cli && !key) return run.fail('auth', 'ANTHROPIC_API_KEY is not set on the server.');

      // Ordinary checkout runs use Claude Code's setup. A comparison reads the checkout as data with no setup.
      const code = req.cwd !== null && !req.research;
      const tools = code ? [...(req.readOnly ? READ_TOOLS : WRITE_TOOLS), ...(req.web ? WEB_TOOLS : [])] : [];
      if (req.research && req.cwd !== null) tools.push(...READING_TOOLS, ...(req.web ? ['WebSearch'] : []));
      // skills bring files of their own: read like the files an operator attached, never written
      const readDirs = code ? [...(req.readDirs ?? []), ...['skills', 'plugins'].map((folder) => join(configDir(dir), folder))] : req.readDirs;
      const instructions = [code && SERVICE_PROMPT, req.system, screen && SCREEN_PROMPT, code && webPrompt(req.web)].filter(Boolean).join('\n\n');
      let stderr = '';
      // aborts when the run is stopped before it has its answer: a run that ends by itself lets the CLI close its session first
      const cut = new AbortController();
      let over = false;
      run.controller.signal.addEventListener('abort', () => void (over || cut.abort()), { once: true });
      const decide = (tool: string, input: unknown): ToolDecision => {
        try {
          // the screen has rules of its own, applied to every action by the driver
          if (screen && tool.startsWith(SCREEN_TOOL)) return { allow: true };
          if (tool !== 'StructuredOutput' && !tools.includes(tool)) return { allow: false, reason: `The ${tool} tool is not available in this run.` };
          return checkToolUse(tool, input, run.cwd, readDirs);
        } catch {
          return { allow: false, reason: 'The tool call could not be checked.' };
        }
      };
      const afterTool: HookCallback = async (input) => {
        if ('tool_use_id' in input && building.delete(input.tool_use_id) && building.size === 0) await freeSlot();
        // Only a completed search counts as evidence. An assistant tool_use can still be refused or fail.
        if (req.research && input.hook_event_name === 'PostToolUse' && input.tool_name === 'WebSearch' && tools.includes('WebSearch')) {
          const query = (input.tool_input as { query?: unknown } | null)?.query;
          const summary = typeof query === 'string' ? query.trim() : '';
          if (summary) run.tool('WebSearch', summary);
        }
        return {};
      };

      const options: Options = {
        abortController: run.controller,
        cwd: run.cwd,
        additionalDirectories: req.readDirs,
        model: modelOf(req),
        effort: req.reasoningEffort,
        maxTurns: req.limits.maxTurns,
        maxBudgetUsd: req.limits.maxCostUsd,
        systemPrompt: code ? { type: 'preset', preset: 'claude_code', append: instructions } : instructions,
        resume: req.resumeSession ?? undefined,
        outputFormat: { type: 'json_schema', schema: req.outputSchema },
        // The checkout's setup can run commands by itself (hooks), so it is loaded only when the service found it unchanged.
        settingSources: code ? ['user', ...(req.projectSetup ? (['project'] as const) : [])] : [],
        ...(req.research && { skills: [], plugins: [], verbatimPrompts: true }),
        // no MCP server from any setup: what one can do cannot be checked call by call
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
                  if (!decision.allow) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: decision.reason } };
                  const command = (input.tool_input as { command?: unknown } | null)?.command;
                  if (req.builds && input.tool_name === 'Bash' && typeof command === 'string' && isBuild(command, req.builds.commands)) {
                    if ((input.tool_input as { run_in_background?: boolean }).run_in_background || detachedBuild(command)) {
                      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Run builds and tests in the foreground so CraftOps can hold the build slot until completion. Use a focused command with a suitable timeout.' } };
                    }
                    building.add(input.tool_use_id);
                    // waiting here is before the command starts, so it costs the command none of its own time limit
                    slot ??= buildSlot(req.builds.slots, run.controller.signal, ({ running, waiting }) => {
                      ctx.clock.enterQueue();
                      run.log(`Waiting for a build slot: ${running} ${running === 1 ? 'build is' : 'builds are'} running${waiting ? `, ${waiting} ahead in the queue` : ''}.`);
                    }).catch(() => null).then((release) => {
                      const waited = ctx.clock.leaveQueue();
                      if (release && waited > 0) run.log(`Build slot granted after ${Math.ceil(waited / 1000)}s in the queue.`);
                      return release;
                    });
                    if (!(await slot) || run.controller.signal.aborted) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'The run stopped before this build could start.' } };
                  }
                  return {};
                },
              ],
              // the wait for a slot may take as long as the run may
              timeout: Math.ceil(req.limits.timeoutMs / 1000),
            },
          ],
          PostToolUse: [{ hooks: [afterTool] }],
          PostToolUseFailure: [{ hooks: [afterTool] }],
        },
        // the allowlist carries no key of its own, so `cli` can never be billed to a key that happens to be in the server's environment
        // No background commands: the run ends with its answer, so the agent could never read what one that ends later printed.
        env: { ...(cli ? claudeEnv(dir) : agentEnv({ ANTHROPIC_API_KEY: key })), ...buildEnv(req.builds), CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' },
        ...(process.platform === 'win32' && { spawnClaudeCodeProcess: spawnWithTree(cut.signal, (text) => void (stderr = (stderr + text).slice(-STDERR_KEPT))) }),
        persistSession: code,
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

      try {
        for await (const message of withStderr(untilAborted(query({ prompt: req.prompt, options }), run.controller.signal), () => stderr)) {
          if (!req.research && 'session_id' in message && message.session_id) run.state.sessionRef = message.session_id;
          if (message.type === 'assistant') {
            apiError = message.error ?? apiError;
            for (const block of message.message.content) {
              if (block.type === 'text') run.log(block.text);
              else if (block.type === 'tool_use' && (!req.research || READING_TOOLS.has(block.name))) run.tool(block.name, summarize(block.input));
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
      } catch (error) {
        // Claude Code exits after an error result, and the SDK throws that exit as text. The result says what was refused and why.
        if (!final?.is_error) throw error;
      }

      over = true;
      if (!final) return run.fail('provider_error', 'Claude ended without a result.');
      if (final.subtype === 'success' && !final.is_error) return run.succeed(final.structured_output ?? final.result);
      if (final.subtype === 'error_max_structured_output_retries') return run.fail('invalid_output', 'Claude could not produce an answer matching the output schema.');
      // FailureClass has no "turn limit": it is a spent run budget, like cost
      if (final.subtype === 'error_max_turns') return run.fail('budget', `Stopped after the limit of ${req.limits.maxTurns} turns.`);
      const detail = final.subtype === 'success' ? final.result : final.errors.join('; ');
      const classified = classifyFailure(detail, final.subtype === 'success' ? final.api_error_status : null);
      return run.fail((apiError && API_ERRORS[apiError]) ?? classified.failureClass, detail || final.subtype, classified.retryAfterMs);
    }).finally(async () => {
      building.clear();
      screen?.release(req.runId);
      // the run's stop signal has aborted by now, so a slot it was still waiting for is refused, never held
      await freeSlot();
    });
  };

  return {
    provider: 'claude',

    async available() {
      if (cli) return cliLogin('Claude Code', join(configDir(), '.credentials.json'), 'claude');
      return apiKey() ? { ok: true, detail: 'An Anthropic API key is configured.' } : { ok: false, detail: 'ANTHROPIC_API_KEY is not set on the server.' };
    },

    // a session kept under another login, or by another provider: the work goes on without it
    run: (req, ctx) => {
      const timed = { ...ctx, clock: ctx.clock ?? new RunClock(req.limits.timeoutMs) };
      return runOnAccounts(accounts, /no conversation found/i, restrictResearch(req), timed, (request, dir) => once(request, timed, dir));
    },
  };
}
