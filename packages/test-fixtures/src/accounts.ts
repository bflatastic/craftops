import type { AccountsPort, AgentAccount } from '@craftops/contracts';
import { OWN_ACCOUNT } from '@craftops/contracts';

const HOUR = 3_600_000;

/** Two made-up subscriptions: the computer's own, well into its week, and a second one that would take over. */
export const demoAccounts = (now: number): AgentAccount[] => {
  const at = (hours: number) => new Date(now + hours * HOUR).toISOString();
  const account = (id: string, email: string, active: boolean, [session, week, model]: [number, number, number]): AgentAccount => ({
    id, email, plan: 'max', state: 'ready', signInUrl: null, detail: null, outUntil: null, active,
    limits: [
      { label: '5-hour limit', percent: session, resetsAt: at(2) },
      { label: 'This week, all models', percent: week, resetsAt: at(90) },
      { label: 'This week, Opus', percent: model, resetsAt: at(90) },
    ],
  });
  return [account(OWN_ACCOUNT, 'you@example.com', true, [46, 72, 91]), account('account-2', 'studio@example.com', false, [0, 18, 9])];
};

export interface FakeAccounts extends AccountsPort {
  /** what `signIn` and `submitCode` were given, in order */
  calls: unknown[];
}

/** Accounts in memory. A sign-in finishes when a code is given, or by itself after `signInMs` (0: only by a code). */
export function createFakeAccounts(seed: AgentAccount[], { signInMs = 0 }: { signInMs?: number } = {}): FakeAccounts {
  let accounts = seed;
  const listeners: (() => void)[] = [];
  const timers = new Set<NodeJS.Timeout>();
  const set = (id: string, patch: Partial<AgentAccount>) => {
    accounts = accounts.map((account) => (account.id === id ? { ...account, ...patch } : account));
    for (const listener of listeners) listener();
  };
  const finish = (id: string) => {
    if (accounts.find((account) => account.id === id)?.state === 'signing_in') set(id, { state: 'ready', plan: 'max', signInUrl: null, limits: [{ label: 'This week, all models', percent: 0, resetsAt: null }] });
  };
  const calls: unknown[] = [];
  return {
    calls,
    list: () => accounts,
    refresh: async () => {},
    async signIn(input) {
      calls.push(input);
      const id = input.id ?? `account-${accounts.length + 1}`;
      if (input.id === undefined) accounts = [...accounts, { id, email: null, plan: null, state: 'signed_out', signInUrl: null, detail: null, limits: [], outUntil: null, active: false }];
      const account = accounts.find((known) => known.id === id);
      if (!account) return null;
      set(id, { state: 'signing_in', detail: null, signInUrl: 'https://claude.ai/oauth/authorize?demo', email: input.email ?? account.email });
      if (signInMs > 0) {
        const timer = setTimeout(() => {
          timers.delete(timer);
          finish(id);
        }, signInMs);
        timer.unref();
        timers.add(timer);
      }
      return accounts.find((known) => known.id === id) ?? null;
    },
    submitCode(id, code) {
      calls.push({ id, code });
      const waiting = accounts.some((account) => account.id === id && account.state === 'signing_in');
      finish(id);
      return waiting;
    },
    async remove(id) {
      if (id === OWN_ACCOUNT || !accounts.some((account) => account.id === id)) return false;
      accounts = accounts.filter((account) => account.id !== id);
      for (const listener of listeners) listener();
      return true;
    },
    onChange: (listener) => void listeners.push(listener),
    close() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    },
  };
}
