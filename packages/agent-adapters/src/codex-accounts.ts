import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import type { PlanLimit } from '@craftops/contracts';
import { createAccounts } from './accounts';
import type { AccountCheck, Accounts, AccountsCli, AccountsOptions } from './accounts';
import { agentEnv } from './shared';

/* ChatGPT subscriptions that Codex runs on: an account is a Codex home folder of its own. */

const CHECK_MS = 30_000;
/** the one-time code of a sign-in lasts 15 minutes */
const SIGN_IN_MS = 14 * 60_000;

/** The environment of a Codex process that runs on the login in `dir`. */
export const codexEnv = (dir: string | undefined, extra: Record<string, string | undefined> = {}) => agentEnv({ CODEX_HOME: dir ?? process.env.CODEX_HOME, ...extra });

// shortcut: `codex` must be on the PATH of the server. Its npm install is a script on Windows, which only a shell can start; `command` is always fixed text.
const codex = (command: string, dir: string | undefined) => spawn(`codex ${command}`, { shell: true, env: codexEnv(dir), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
/** Ends the CLI together with the shell that started it. */
const end = (child: ChildProcess) => {
  if (process.platform === 'win32' && child.pid !== undefined) spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }).on('error', () => {});
  else child.kill();
};

/** One window of a plan's limits as Codex's app server reports it; `resetsAt` in seconds. */
interface Window {
  usedPercent: number;
  windowDurationMins?: number | null;
  resetsAt?: number | null;
}
const windowName = (minutes: number | null | undefined) =>
  !minutes ? 'Limit' : minutes === 300 ? '5-hour limit' : minutes === 10_080 ? 'This week' : minutes < 2880 ? `${Math.round(minutes / 60)}-hour limit` : `${Math.round(minutes / 1440)}-day limit`;

/** The limits a plan has, shortest window first; a window the plan does not have is left out. */
export function codexLimits(limits: { primary?: Window | null; secondary?: Window | null } | null | undefined): PlanLimit[] {
  return [limits?.primary, limits?.secondary]
    .filter((window) => !!window)
    .sort((a, b) => (a.windowDurationMins ?? 0) - (b.windowDurationMins ?? 0))
    .map((window) => ({ label: windowName(window.windowDurationMins), percent: window.usedPercent, resetsAt: window.resetsAt ? new Date(window.resetsAt * 1000).toISOString() : null }));
}

interface AccountAnswer {
  account?: { type: string; email?: string | null; planType?: string | null } | null;
}

/** the colours the CLI writes its output in */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

const codexCli: AccountsCli = {
  /** Asks Codex's own app server, over its standard input and output: nothing is sent to a model. */
  check: (dir) =>
    new Promise<AccountCheck>((resolve, reject) => {
      const child = codex('app-server', dir);
      const waiting = new Map<number, (message: { result?: unknown; error?: unknown }) => void>();
      let said = '';
      let calls = 0;
      // an answer that is an error is not "nobody is signed in": the check fails, and what is known stays
      const call = <T>(method: string, params?: unknown) =>
        new Promise<T | null>((answer, refuse) => {
          const id = ++calls;
          waiting.set(id, (message) => (message.error === undefined ? answer((message.result as T | undefined) ?? null) : refuse(new Error(`Codex refused ${method}.`))));
          child.stdin.write(`${JSON.stringify({ id, method, ...(params !== undefined && { params }) })}\n`);
        });
      let over = false;
      const finish = (act: () => void) => {
        if (over) return;
        over = true;
        clearTimeout(timer);
        end(child);
        act();
      };
      const timer = setTimeout(() => finish(() => reject(new Error('Codex did not answer.'))), CHECK_MS);
      child.once('error', (error) => finish(() => reject(error)));
      child.once('close', () => finish(() => reject(new Error('Codex ended without an answer.'))));
      child.stdin.on('error', () => {});
      child.stdout.on('data', (chunk) => {
        said += String(chunk);
        for (let at = said.indexOf('\n'); at >= 0; at = said.indexOf('\n')) {
          const line = said.slice(0, at).trim();
          said = said.slice(at + 1);
          try {
            // one answer per line; what it tells unasked is not needed here
            const message = JSON.parse(line) as { id?: number; result?: unknown; error?: unknown };
            if (message.id !== undefined) waiting.get(message.id)?.(message);
          } catch {}
        }
      });
      void (async () => {
        await call('initialize', { clientInfo: { name: 'account-status', version: '1.0.0' } });
        child.stdin.write(`${JSON.stringify({ method: 'initialized' })}\n`);
        const { account } = (await call<AccountAnswer>('account/read', { refreshToken: false })) ?? {};
        // a login by key has no subscription: it is named by its kind, and has no limits to read
        const email = account ? (account.type === 'chatgpt' ? (account.email ?? null) : account.type) : null;
        const limits = account?.type === 'chatgpt' ? await call<{ rateLimits?: Parameters<typeof codexLimits>[0] }>('account/rateLimits/read').catch(() => null) : null;
        finish(() => resolve({ email, plan: account?.planType ?? null, limits: limits ? codexLimits(limits.rateLimits) : null }));
      })().catch((error: unknown) => finish(() => reject(error)));
    }),

  /** Codex signs in with a one-time code typed on its page, so the page can be opened on any device; the email is not used. */
  signIn(dir) {
    const child = codex('login --device-auth', dir);
    let said = '';
    let found = (_page: { url: string; code: string } | null) => {};
    const page = new Promise<{ url: string; code: string } | null>((resolve) => {
      found = resolve;
    });
    const hear = (chunk: unknown) => {
      said = (said + String(chunk).replace(ANSI, '')).slice(-8000);
      // the page first, then the code to type there
      const match = /(https:\/\/\S+)[\s\S]*?\b([A-Z0-9]{4,}-[A-Z0-9]{4,})\b/.exec(said);
      if (match) found({ url: match[1]!, code: match[2]! });
    };
    child.stdout.on('data', hear);
    child.stderr.on('data', hear);
    child.stdin.on('error', () => {});
    const timer = setTimeout(() => end(child), SIGN_IN_MS);
    const done = new Promise<string | null>((resolve) => {
      const finish = (problem: string | null) => {
        clearTimeout(timer);
        found(null);
        resolve(problem);
      };
      child.once('error', () => finish('Codex was not found on the server: install it there, then sign in again.'));
      child.once('close', () => finish(null));
    });
    return { url: page.then((p) => p?.url ?? null), code: page.then((p) => p?.code ?? null), done, write: () => {}, stop: () => end(child) };
  },

  signOut: (dir) =>
    new Promise((resolve, reject) => {
      const child = codex('logout', dir);
      const timer = setTimeout(() => end(child), CHECK_MS);
      child.once('error', reject);
      child.once('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error('Codex did not sign out.'));
      });
    }),
};

/** Every limit of a ChatGPT plan stops Codex as a whole. */
export const createCodexAccounts = (options: AccountsOptions): Accounts => createAccounts({ provider: 'codex', site: 'chatgpt.com', cli: codexCli, stopsAll: () => true }, options);
