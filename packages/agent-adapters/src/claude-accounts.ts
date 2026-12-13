import { execFile, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import type { SDKControlGetUsageResponse } from '@anthropic-ai/claude-agent-sdk';
import type { PlanLimit } from '@craftops/contracts';
import { createAccounts } from './accounts';
import type { Accounts, AccountsCli, AccountsOptions } from './accounts';
import { agentEnv } from './shared';

/* Claude subscriptions: an account is a Claude Code configuration folder of its own. */

const CHECK_MS = 30_000;
const SIGN_IN_MS = 10 * 60_000;

/** The environment of a Claude process that runs on the login in `dir`. */
export const claudeEnv = (dir: string | undefined) => agentEnv({ CLAUDE_CONFIG_DIR: dir ?? process.env.CLAUDE_CONFIG_DIR });

/** The limits that stop every model of a plan. */
const FIVE_HOURS = '5-hour limit';
const WEEK = 'This week, all models';

type Window = { utilization: number | null; resets_at: string | null } | null | undefined;
const row = (label: string, window: Window): PlanLimit[] => (window && window.utilization !== null ? [{ label, percent: window.utilization, resetsAt: window.resets_at }] : []);

/** The limits a plan has, in the order Claude Code's own usage screen lists them; a window the plan does not have is left out. */
export function planLimits(limits: SDKControlGetUsageResponse['rate_limits']): PlanLimit[] {
  if (!limits) return [];
  const models = limits.model_scoped?.flatMap((model) => row(`This week, ${model.display_name}`, model)) ?? [...row('This week, Opus', limits.seven_day_opus), ...row('This week, Sonnet', limits.seven_day_sonnet)];
  return [...row(FIVE_HOURS, limits.five_hour), ...row(WEEK, limits.seven_day), ...models];
}

const claudeCli: AccountsCli = {
  async check(dir) {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    let release = () => {};
    const ended = new Promise<void>((resolve) => {
      release = resolve;
    });
    // a prompt that never comes: the session is only asked about its account, so nothing is sent to a model
    const idle: AsyncIterable<never> = { [Symbol.asyncIterator]: () => ({ next: () => ended.then(() => ({ done: true, value: undefined })) }) };
    const session = query({
      prompt: idle,
      options: { cwd: tmpdir(), settingSources: [], strictMcpConfig: true, tools: [], persistSession: false, env: claudeEnv(dir) },
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        (async () => {
          const account = await session.accountInfo();
          // shortcut: the SDK marks this call experimental and may rename it. The lockfile pins the SDK; without the call only the limits are missing.
          const usage = account.email ? await session.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }).catch(() => null) : null;
          return { email: account.email ?? null, plan: account.subscriptionType ?? null, limits: usage && planLimits(usage.rate_limits) };
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Claude Code did not answer.')), CHECK_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      release();
      session.close();
    }
  },

  signIn(dir, email) {
    // shortcut: `claude` must be on the PATH as a program (the native installer's claude.exe); an npm shim (claude.cmd) on Windows is not found
    const child = spawn('claude', ['auth', 'login', '--claudeai', ...(email ? ['--email', email] : [])], { env: claudeEnv(dir), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let said = '';
    let found = (_url: string | null) => {};
    const url = new Promise<string | null>((resolve) => {
      found = resolve;
    });
    const hear = (chunk: unknown) => {
      said = (said + String(chunk)).slice(-8000);
      // the address is complete once something follows it
      const match = /(https:\/\/\S+)\s/.exec(said);
      if (match) found(match[1]!);
    };
    child.stdout.on('data', hear);
    child.stderr.on('data', hear);
    child.stdin.on('error', () => {});
    const timer = setTimeout(() => child.kill(), SIGN_IN_MS);
    const done = new Promise<string | null>((resolve) => {
      const end = (problem: string | null) => {
        clearTimeout(timer);
        found(null);
        resolve(problem);
      };
      child.once('error', () => end('Claude Code was not found on the server: install it there, then sign in again.'));
      child.once('close', () => end(null));
    });
    return { url, done, write: (code) => void child.stdin.write(`${code}\n`), stop: () => void child.kill() };
  },

  signOut: (dir) =>
    new Promise((resolve, reject) => {
      execFile('claude', ['auth', 'logout'], { env: claudeEnv(dir), windowsHide: true, timeout: CHECK_MS }, (error) => (error ? reject(error) : resolve()));
    }),
};

export const createClaudeAccounts = (options: AccountsOptions): Accounts =>
  createAccounts({ provider: 'claude', site: 'claude.ai', cli: claudeCli, stopsAll: (limit) => limit.label === FIVE_HOURS || limit.label === WEEK }, options);
