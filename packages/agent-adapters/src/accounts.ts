import { mkdirSync, readdirSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { AccountProvider, AccountsPort, AgentAccount, AgentAdapter, AgentRunRequest, AgentRunResult, PlanLimit } from '@craftops/contracts';
import { ACCOUNT_PROVIDERS, OWN_ACCOUNT, accountUsage, ownAccountId } from '@craftops/contracts';

/* Several subscriptions of one provider on one computer: each registered account is a configuration folder of the provider's CLI, signed in by the CLI itself. */

/** What a look at one sign-in finds. `email` null: nobody is signed in there. `limits` null: they could not be read this time. */
export interface AccountCheck {
  email: string | null;
  plan: string | null;
  limits: PlanLimit[] | null;
}

/** A sign-in in progress in the CLI. `url` is the page to sign in on (null: it never said); `code` is what to type there, for a CLI that signs in that way; `done` carries what went wrong, or null. */
export interface SignIn {
  url: Promise<string | null>;
  code?: Promise<string | null>;
  done: Promise<string | null>;
  write(code: string): void;
  stop(): void;
}

/** A provider's CLI as far as accounts need it; injectable so tests need neither the CLI nor a login. `dir` undefined is the computer's own login. */
export interface AccountsCli {
  check(dir: string | undefined): Promise<AccountCheck>;
  signIn(dir: string | undefined, email: string | undefined): SignIn;
  signOut(dir: string): Promise<void>;
}

/** What tells one provider's accounts from another's. A provider gets accounts by one of these, and an entry in `ACCOUNT_PROVIDERS`. */
export interface AccountsProvider {
  provider: AccountProvider;
  /** where its sign-in happens, named when the browser answered for an account that is already registered */
  site: string;
  cli: AccountsCli;
  /** whether a limit that reads used up stops every model of the plan; a limit on one model is left to the refusal itself */
  stopsAll(limit: PlanLimit): boolean;
}

export interface AccountsOptions {
  /** where the registered accounts' folders are kept */
  root: string;
  now?: () => number;
  cli?: AccountsCli;
}

export interface Accounts extends AccountsPort {
  readonly provider: AccountProvider;
  /** The next eligible account, preferring more available quota on Codex. */
  pick(except?: ReadonlySet<string>): { id: string; dir: string | undefined; name: string } | null;
  /** The provider refused this account: no run is given to it for that long. */
  out(id: string, retryAfterMs: number | null): void;
}

/** How long the answer to a new sign-in waits for the CLI to name its page; a later one still reaches the list. */
const URL_MS = 15_000;
/** How long a refused account rests when the provider did not say; never less than a minute, so one run cannot go round in circles. */
const OUT_MS = 30 * 60_000;
const OUT_MIN_MS = 60_000;

interface Entry extends Omit<AgentAccount, 'outUntil' | 'active'> {
  dir: string | undefined;
  outUntil: number;
  signIn: SignIn | null;
}

export function createAccounts({ provider, site, cli: providerCli, stopsAll }: AccountsProvider, { root, now = Date.now, cli = providerCli }: AccountsOptions): Accounts {
  mkdirSync(root, { recursive: true });
  const { product } = ACCOUNT_PROVIDERS[provider];
  const ownId = ownAccountId(provider);
  /** an account's id says whose it is: its folder's name, behind what its provider puts before every id */
  const idOf = (name: string) => `${ownId.slice(0, -OWN_ACCOUNT.length)}${name}`;
  const entry = (id: string, dir: string | undefined, state: Entry['state']): Entry => ({ id, provider, dir, email: null, plan: null, state, signInUrl: null, signInCode: null, detail: null, limits: [], outUntil: 0, signIn: null });
  // a registered account counts once its first check found it signed in. Folder names sort by when they were made: the tie-break order.
  const registered = readdirSync(root, { withFileTypes: true }).filter((item) => item.isDirectory()).map((item) => item.name).sort();
  const entries = new Map<string, Entry>([[ownId, entry(ownId, undefined, 'ready')], ...registered.map((name) => [idOf(name), entry(idOf(name), join(root, name), 'signed_out')] as const)]);
  const own = entries.get(ownId)!;

  const pick = (except?: ReadonlySet<string>): Entry | null => {
    const ready = [...entries.values()].filter((e) => e.state === 'ready' && !except?.has(e.id));
    const at = now();
    let free: Entry | undefined;
    let lowest = Infinity;
    for (const e of ready) {
      if (e.outUntil > at) continue;
      // Codex windows cover every model. Unknown usage comes last and ties keep registration order.
      const used = provider === 'codex' ? accountUsage(e, at) ?? Infinity : 0;
      if (!free || used < lowest) {
        free = e;
        lowest = used;
        if (used === 0) break;
      }
    }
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

  /** When a plan that says it is used up takes work again; 0 while it still does. */
  const usedUpUntil = (limits: PlanLimit[]) => Math.max(0, ...limits.map((limit) => (stopsAll(limit) && limit.percent >= 100 && Date.parse(limit.resetsAt ?? '')) || 0));

  async function check(e: Entry): Promise<void> {
    if (e.signIn) return;
    const previousUntil = e.outUntil;
    const found = await cli.check(e.dir).catch(() => null);
    // not answered, or signed in again or removed meanwhile: what is known stays
    if (!found || e.signIn || entries.get(e.id) !== e) return;
    // a used-up plan rests until it resets: the next account takes over without a run being refused to find that out
    if (found.email) {
      // A subscription can reset early. Only a fresh reading of every exhausted window
      // can release it. A missing reading or a newer refusal must keep its own deadline.
      const exhausted = e.limits.filter((limit) => stopsAll(limit) && limit.percent >= 100);
      const reset = e.email === found.email && previousUntil === e.outUntil && exhausted.length > 0 &&
        exhausted.every((old) => found.limits?.some((limit) => limit.label === old.label && limit.percent < 100));
      const missing = exhausted.filter((old) => Date.parse(old.resetsAt ?? '') > now() && !found.limits?.some((limit) => limit.label === old.label));
      const limits = found.limits ? [...found.limits, ...missing] : e.limits;
      const outUntil = Math.max(reset ? 0 : e.outUntil, usedUpUntil(limits));
      Object.assign(e, { email: found.email, plan: found.plan, limits, state: 'ready', detail: null, outUntil });
    } else Object.assign(e, { plan: null, limits: [], state: 'signed_out', detail: e.detail ?? (e === own ? `${product} is not signed in on this computer.` : 'This account is signed out.') });
  }

  async function finish(e: Entry, session: SignIn, problem: string | null): Promise<void> {
    if (e.signIn !== session) return;
    Object.assign(e, { signIn: null, signInUrl: null, signInCode: null, state: 'signed_out', detail: problem ?? 'The sign-in was not finished.' });
    await check(e);
    const twin = e.state === 'ready' && e.dir !== undefined && [...entries.values()].some((other) => other !== e && other.state === 'ready' && other.email?.toLowerCase() === e.email?.toLowerCase());
    if (twin) {
      // the browser answered for the account it was already signed in to
      await cli.signOut(e.dir!).catch(() => {});
      Object.assign(e, { plan: null, limits: [], state: 'signed_out', detail: `That sign-in was for ${e.email}, which is already registered. Sign out of ${site} in the browser, or open the sign-in page in a private window, then sign in again.` });
    }
    changed();
  }

  return {
    provider,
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
        while (entries.has(idOf(name))) name += '-2';
        await mkdir(join(root, name), { recursive: true });
        e = entry(idOf(name), join(root, name), 'signed_out');
        entries.set(e.id, e);
      }
      e.signIn?.stop();
      const session = cli.signIn(e.dir, email);
      Object.assign(e, { signIn: session, signInUrl: null, signInCode: null, state: 'signing_in', detail: null, email: email ?? e.email });
      changed();
      const account = e;
      void session.done.then((problem) => finish(account, session, problem));
      void Promise.all([session.url, session.code ?? null]).then(([url, code]) => {
        if (!url || account.signIn !== session) return;
        Object.assign(account, { signInUrl: url, signInCode: code });
        changed();
      });
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([session.url, new Promise((resolve) => (timer = setTimeout(resolve, URL_MS)))]);
      clearTimeout(timer);
      return list().find((known) => known.id === account.id) ?? null;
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

/** The accounts of several providers as the one list the server and the apps work with: an account's id says whose it is. */
export function combineAccounts(all: Accounts[]): AccountsPort {
  return {
    list: () => all.flatMap((accounts) => accounts.list()),
    async refresh() {
      await Promise.all(all.map((accounts) => accounts.refresh()));
    },
    async signIn(input) {
      const { id } = input;
      const accounts = id === undefined ? all.find((known) => known.provider === (input.provider ?? 'claude')) : all.find((known) => known.list().some((account) => account.id === id));
      return accounts ? accounts.signIn(input) : null;
    },
    submitCode: (id, code) => all.some((accounts) => accounts.submitCode(id, code)),
    async remove(id) {
      for (const accounts of all) if (await accounts.remove(id)) return true;
      return false;
    },
    onChange: (listener) => all.forEach((accounts) => accounts.onChange(listener)),
    close: () => all.forEach((accounts) => accounts.close()),
  };
}

/** Why a provider turned an account away, where another account may be let through. */
const REFUSALS: Partial<Record<string, string>> = { quota: 'its quota is used up', rate_limit: 'rate limited', auth: 'its sign-in was refused' };

/**
 * One run on a provider's accounts: an account that is refused rests, and the next one takes over, all within the run's one time limit.
 * `lostSession`: how the CLI says that the session to resume is not kept under this login (another account's, or another provider's): the work goes on without it.
 */
export async function runOnAccounts(
  accounts: Pick<Accounts, 'provider' | 'pick' | 'out'> | undefined,
  lostSession: RegExp,
  req: AgentRunRequest,
  ctx: Parameters<AgentAdapter['run']>[1],
  once: (req: AgentRunRequest, dir: string | undefined) => Promise<AgentRunResult>,
): Promise<AgentRunResult> {
  const refused = new Set<string>();
  const now = () => ctx.clock?.now() ?? Date.now();
  const deadline = now() + req.limits.timeoutMs;
  for (let request = req; ; ) {
    const account = accounts?.pick(refused);
    const result = await once({ ...request, limits: { ...request.limits, timeoutMs: Math.max(1, Math.ceil(deadline - now())) } }, account?.dir);
    if (request.resumeSession && result.status === 'failed' && lostSession.test(result.failureDetail ?? '')) {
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
    // A Codex thread belongs to its CODEX_HOME. Keep the worktree and prompt, but start a fresh thread on handoff.
    if (accounts.provider === 'codex' && request.resumeSession) request = { ...request, resumeSession: null };
    ctx.onEvent({ type: 'log', line: `${ACCOUNT_PROVIDERS[accounts.provider].label} refused ${account.name} (${why}); continuing on ${next.name}.` });
  }
}
