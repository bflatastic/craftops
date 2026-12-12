import { execFile, spawn } from 'node:child_process';
import { mkdirSync, readdirSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SDKControlGetUsageResponse } from '@anthropic-ai/claude-agent-sdk';
import type { AccountsPort, AgentAccount, PlanLimit } from '@craftops/contracts';
import { OWN_ACCOUNT } from '@craftops/contracts';
import { agentEnv } from './shared';

/* Several Claude subscriptions on one computer: each registered account is a Claude Code configuration folder of its own, signed in by the CLI itself. */

/** What a look at one sign-in finds. `email` null: nobody is signed in there. `limits` null: they could not be read this time. */
export interface AccountCheck {
  email: string | null;
  plan: string | null;
  limits: PlanLimit[] | null;
}

/** A sign-in in progress in the CLI. `url` is the page it opened (null: it never said); `done` carries what went wrong, or null. */
export interface SignIn {
  url: Promise<string | null>;
  done: Promise<string | null>;
  write(code: string): void;
  stop(): void;
}

/** Claude Code as far as accounts need it; injectable so tests need neither the CLI nor a login. `dir` undefined is the computer's own login. */
export interface AccountsCli {
  check(dir: string | undefined): Promise<AccountCheck>;
  signIn(dir: string | undefined, email: string | undefined): SignIn;
  signOut(dir: string): Promise<void>;
}

export interface ClaudeAccountsOptions {
  /** where the registered accounts' folders are kept */
  root: string;
  now?: () => number;
  cli?: AccountsCli;
}

export interface ClaudeAccounts extends AccountsPort {
  /** The account the next run uses: the first one that is signed in and not out. With all of them out, the one that is back first; null only when `except` leaves none. */
  pick(except?: ReadonlySet<string>): { id: string; dir: string | undefined; name: string } | null;
  /** The provider refused this account: no run is given to it for that long. */
  out(id: string, retryAfterMs: number | null): void;
}

const CHECK_MS = 30_000;
/** How long the answer to a new sign-in waits for the CLI to name its page; a later one still reaches the list. */
const URL_MS = 15_000;
const SIGN_IN_MS = 10 * 60_000;
/** How long a refused account rests when the provider did not say; never less than a minute, so one run cannot go round in circles. */
const OUT_MS = 30 * 60_000;
const OUT_MIN_MS = 60_000;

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

/** When a plan that says it is used up takes work again; 0 while it still does. A limit on one model is left to the refusal itself. */
const usedUpUntil = (limits: PlanLimit[]) =>
  Math.max(0, ...limits.map((limit) => ((limit.label === FIVE_HOURS || limit.label === WEEK) && limit.percent >= 100 && Date.parse(limit.resetsAt ?? '')) || 0));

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

interface Entry extends Omit<AgentAccount, 'outUntil' | 'active'> {
  dir: string | undefined;
  outUntil: number;
  signIn: SignIn | null;
}

export function createClaudeAccounts({ root, now = Date.now, cli = claudeCli }: ClaudeAccountsOptions): ClaudeAccounts {
  mkdirSync(root, { recursive: true });
  const entry = (id: string, dir: string | undefined, state: Entry['state']): Entry => ({ id, dir, email: null, plan: null, state, signInUrl: null, detail: null, limits: [], outUntil: 0, signIn: null });
  // a registered account counts once its first check found it signed in. Folder names sort by when they were made: the order accounts take over in.
  const registered = readdirSync(root, { withFileTypes: true }).filter((item) => item.isDirectory()).map((item) => item.name).sort();
  const entries = new Map<string, Entry>([[OWN_ACCOUNT, entry(OWN_ACCOUNT, undefined, 'ready')], ...registered.map((name) => [name, entry(name, join(root, name), 'signed_out')] as const)]);
  const own = entries.get(OWN_ACCOUNT)!;

  const pick = (except?: ReadonlySet<string>): Entry | null => {
    const ready = [...entries.values()].filter((e) => e.state === 'ready' && !except?.has(e.id));
    const free = ready.find((e) => e.outUntil <= now());
    if (free || except?.size) return free ?? null;
    // every account is out: the one that is back first, so a run that tries anyway waits no longer than it must
    return ready.sort((a, b) => a.outUntil - b.outUntil)[0] ?? own;
  };

  const list = (): AgentAccount[] => {
    const active = pick()?.id;
    return [...entries.values()].map(({ dir: _dir, signIn: _signIn, outUntil, ...account }) => ({ ...account, outUntil: outUntil > now() ? new Date(outUntil).toISOString() : null, active: account.id === active }));
  };

  const listeners: (() => void)[] = [];
  let told = '';
  const changed = () => {
    const next = JSON.stringify(list());
    if (next === told) return;
    told = next;
    for (const listener of listeners) listener();
  };

  async function check(e: Entry): Promise<void> {
    if (e.signIn) return;
    const found = await cli.check(e.dir).catch(() => null);
    // not answered, or signed in again or removed meanwhile: what is known stays
    if (!found || e.signIn || entries.get(e.id) !== e) return;
    // a used-up plan rests until it resets: the next account takes over without a run being refused to find that out
    if (found.email) Object.assign(e, { email: found.email, plan: found.plan, limits: found.limits ?? e.limits, state: 'ready', detail: null, outUntil: Math.max(e.outUntil, usedUpUntil(found.limits ?? [])) });
    else Object.assign(e, { plan: null, limits: [], state: 'signed_out', detail: e.detail ?? (e === own ? 'Claude Code is not signed in on this computer.' : 'This account is signed out.') });
  }

  async function finish(e: Entry, session: SignIn, problem: string | null): Promise<void> {
    if (e.signIn !== session) return;
    Object.assign(e, { signIn: null, signInUrl: null, state: 'signed_out', detail: problem ?? 'The sign-in was not finished.' });
    await check(e);
    const twin = e.state === 'ready' && e.dir !== undefined && [...entries.values()].some((other) => other !== e && other.state === 'ready' && other.email?.toLowerCase() === e.email?.toLowerCase());
    if (twin) {
      // the browser answered for the account it was already signed in to
      await cli.signOut(e.dir!).catch(() => {});
      Object.assign(e, { plan: null, limits: [], state: 'signed_out', detail: `That sign-in was for ${e.email}, which is already registered. Sign out of claude.ai in the browser, or open the sign-in page in a private window, then sign in again.` });
    }
    changed();
  }

  return {
    list,
    pick: (except) => {
      const e = pick(except);
      return e && { id: e.id, dir: e.dir, name: e.email ?? (e === own ? 'the account of this computer' : 'another account') };
    },
    out(id, retryAfterMs) {
      const e = entries.get(id);
      if (!e) return;
      e.outUntil = now() + Math.max(retryAfterMs ?? OUT_MS, OUT_MIN_MS);
      changed();
    },
    async refresh() {
      await Promise.all([...entries.values()].map(check));
      changed();
    },
    async signIn({ id, email }) {
      let e = id === undefined ? undefined : entries.get(id);
      if (id !== undefined && !e) return null;
      if (!e) {
        let name = `account-${now().toString(36)}`;
        while (entries.has(name)) name += '-2';
        await mkdir(join(root, name), { recursive: true });
        e = entry(name, join(root, name), 'signed_out');
        entries.set(name, e);
      }
      e.signIn?.stop();
      const session = cli.signIn(e.dir, email);
      Object.assign(e, { signIn: session, signInUrl: null, state: 'signing_in', detail: null, email: email ?? e.email });
      changed();
      const account = e;
      void session.done.then((problem) => finish(account, session, problem));
      void session.url.then((url) => {
        if (!url || account.signIn !== session) return;
        account.signInUrl = url;
        changed();
      });
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([session.url, new Promise((resolve) => (timer = setTimeout(resolve, URL_MS)))]);
      clearTimeout(timer);
      return list().find((account) => account.id === e.id) ?? null;
    },
    submitCode(id, code) {
      const session = entries.get(id)?.signIn;
      session?.write(code);
      return !!session;
    },
    async remove(id) {
      const e = entries.get(id);
      if (!e || e.dir === undefined) return false;
      entries.delete(id);
      e.signIn?.stop();
      e.signIn = null;
      await cli.signOut(e.dir).catch(() => {});
      // a folder a running agent still holds open stays, signed out: it shows again after a restart and can be removed then
      await rm(e.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
      changed();
      return true;
    },
    onChange: (listener) => void listeners.push(listener),
    close() {
      for (const e of entries.values()) {
        const session = e.signIn;
        // forgotten first: its end is then nobody's business, and nothing is checked or announced while the server stops
        e.signIn = null;
        session?.stop();
      }
    },
  };
}
