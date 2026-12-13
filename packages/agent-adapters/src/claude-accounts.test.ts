import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OWN_ACCOUNT, type PlanLimit } from '@craftops/contracts';
import { createClaudeAccounts, planLimits } from './claude-accounts';
import type { AccountsCli, SignIn } from './accounts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A CLI in memory: `logins` says who is signed in where (the key '' is the computer's own login). */
function setup(logins: Record<string, string> = { '': 'own@example.com' }, registered: string[] = []) {
  const root = mkdtempSync(join(tmpdir(), 'craftops-accounts-'));
  roots.push(root);
  for (const name of registered) mkdirSync(join(root, name));
  const clock = { now: 1_000_000 };
  const signedOut: string[] = [];
  const signIns: { dir: string | undefined; email: string | undefined; codes: string[]; finish(as: string | null): void }[] = [];
  const key = (dir: string | undefined) => (dir === undefined ? '' : basename(dir));
  /** what an account's plan reads, where a test says so */
  const limits: Record<string, PlanLimit[]> = {};
  const cli: AccountsCli = {
    check: async (dir) => ({ email: logins[key(dir)] ?? null, plan: logins[key(dir)] ? 'max' : null, limits: logins[key(dir)] ? (limits[key(dir)] ?? [{ label: 'This week, all models', percent: 40, resetsAt: null }]) : null }),
    signIn(dir, email) {
      let end = (_problem: string | null) => {};
      const done = new Promise<string | null>((resolve) => {
        end = resolve;
      });
      const codes: string[] = [];
      signIns.push({ dir, email, codes, finish: (as) => { if (as) logins[key(dir)] = as; end(null); } });
      const session: SignIn = { url: Promise.resolve('https://claude.ai/oauth/authorize?x=1'), done, write: (code) => void codes.push(code), stop: () => end(null) };
      return session;
    },
    signOut: async (dir) => {
      signedOut.push(key(dir));
      delete logins[key(dir)];
    },
  };
  const accounts = createClaudeAccounts({ root, now: () => clock.now, cli });
  let changes = 0;
  accounts.onChange(() => changes++);
  // the sign-in ends in a chain of promises: a turn of the timer queue lets all of it run
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  return { root, clock, accounts, limits, signIns, signedOut, settle, changes: () => changes };
}

describe('claude accounts', () => {
  it('goes straight to the next account while a plan reads used up, and comes back once it has reset', async () => {
    const { accounts, clock, limits } = setup({ '': 'own@example.com', 'account-a': 'a@example.com' }, ['account-a']);
    const reset = new Date(clock.now + 3_600_000).toISOString();
    limits[''] = [{ label: 'This week, all models', percent: 100, resetsAt: reset }];
    // a limit on one model stops that model only: the account still takes work
    limits['account-a'] = [{ label: 'This week, Opus', percent: 100, resetsAt: reset }];
    await accounts.refresh();
    expect(accounts.list().map((a) => [a.id, a.active, a.outUntil])).toEqual([
      [OWN_ACCOUNT, false, reset],
      ['account-a', true, null],
    ]);
    expect(accounts.pick()).toMatchObject({ id: 'account-a' });

    clock.now += 3_600_000;
    limits[''] = [{ label: 'This week, all models', percent: 0, resetsAt: null }];
    await accounts.refresh();
    expect(accounts.pick()).toMatchObject({ id: OWN_ACCOUNT });
  });

  it('runs on the computer’s own login, moves to the next signed-in account while one is refused, and comes back', async () => {
    const { accounts, clock } = setup({ '': 'own@example.com', 'account-a': 'a@example.com', 'account-b': 'b@example.com' }, ['account-b', 'account-a']);
    // before the first check a registered account is not trusted to be signed in
    expect(accounts.pick()).toMatchObject({ id: OWN_ACCOUNT, dir: undefined });
    await accounts.refresh();
    expect(accounts.list().map((a) => [a.id, a.email, a.state, a.active])).toEqual([
      [OWN_ACCOUNT, 'own@example.com', 'ready', true],
      ['account-a', 'a@example.com', 'ready', false],
      ['account-b', 'b@example.com', 'ready', false],
    ]);

    accounts.out(OWN_ACCOUNT, 600_000);
    expect(accounts.pick()).toMatchObject({ id: 'account-a', name: 'a@example.com' });
    expect(accounts.pick()!.dir).toContain('account-a');
    expect(accounts.list()[0]).toMatchObject({ active: false, outUntil: new Date(clock.now + 600_000).toISOString() });
    // what one run was already refused on is not offered to it again
    expect(accounts.pick(new Set([OWN_ACCOUNT, 'account-a']))).toMatchObject({ id: 'account-b' });
    expect(accounts.pick(new Set([OWN_ACCOUNT, 'account-a', 'account-b']))).toBeNull();

    // all out: the one that is back first, and never a wait shorter than a minute
    accounts.out('account-a', null);
    accounts.out('account-b', 5);
    expect(accounts.pick()).toMatchObject({ id: 'account-b' });
    expect(accounts.pick(new Set([OWN_ACCOUNT]))).toBeNull();
    clock.now += 60_001;
    expect(accounts.pick()).toMatchObject({ id: 'account-b' });
    clock.now += 600_000;
    expect(accounts.pick()).toMatchObject({ id: OWN_ACCOUNT });
    expect(accounts.list()[0]).toMatchObject({ active: true, outUntil: null });
  });

  it('registers an account by a sign-in of its own, and refuses one the browser answered for an account already here', async () => {
    const { root, accounts, signIns, signedOut, settle, changes } = setup();
    await accounts.refresh();
    const before = changes();

    const started = await accounts.signIn({ email: 'second@example.com' });
    expect(started).toMatchObject({ email: 'second@example.com', state: 'signing_in', signInUrl: 'https://claude.ai/oauth/authorize?x=1', active: false });
    expect(existsSync(join(root, started!.id))).toBe(true);
    expect(signIns[0]).toMatchObject({ email: 'second@example.com' });
    expect(signIns[0]!.dir).toBe(join(root, started!.id));
    // an account that is still signing in gets no run
    accounts.out(OWN_ACCOUNT, 600_000);
    expect(accounts.pick()).toMatchObject({ id: OWN_ACCOUNT });

    expect(accounts.submitCode(started!.id, 'abc#def')).toBe(true);
    expect(accounts.submitCode('nobody', 'abc#def')).toBe(false);
    expect(signIns[0]!.codes).toEqual(['abc#def']);
    signIns[0]!.finish('second@example.com');
    await settle();
    expect(accounts.list()[1]).toMatchObject({ email: 'second@example.com', plan: 'max', state: 'ready', signInUrl: null, detail: null, active: true });
    expect(accounts.submitCode(started!.id, 'late')).toBe(false);
    expect(changes()).toBeGreaterThan(before);

    // the browser was still signed in to the first account
    const third = await accounts.signIn({});
    signIns[1]!.finish('OWN@example.com');
    await settle();
    expect(accounts.list()[2]).toMatchObject({ state: 'signed_out', limits: [] });
    expect(accounts.list()[2]!.detail).toContain('already registered');
    expect(signedOut).toEqual([third!.id]);

    // given up: said so, and it can be tried again on the same account
    const again = await accounts.signIn({ id: third!.id });
    expect(again).toMatchObject({ id: third!.id, state: 'signing_in', detail: null });
    signIns[2]!.finish(null);
    await settle();
    expect(accounts.list()[2]).toMatchObject({ state: 'signed_out', detail: 'The sign-in was not finished.' });
    expect(await accounts.signIn({ id: 'nobody' })).toBeNull();
  });

  it('forgets a registered account with its folder, and never the computer’s own', async () => {
    const { root, accounts, signedOut } = setup({ '': 'own@example.com', 'account-a': 'a@example.com' }, ['account-a']);
    await accounts.refresh();
    expect(await accounts.remove(OWN_ACCOUNT)).toBe(false);
    expect(await accounts.remove('nobody')).toBe(false);
    expect(await accounts.remove('account-a')).toBe(true);
    expect(signedOut).toEqual(['account-a']);
    expect(existsSync(join(root, 'account-a'))).toBe(false);
    expect(accounts.list().map((a) => a.id)).toEqual([OWN_ACCOUNT]);
  });

  it('says when the computer’s own login is gone, and still gives it the runs there is nobody else for', async () => {
    const { accounts } = setup({});
    await accounts.refresh();
    expect(accounts.list()).toEqual([{ id: OWN_ACCOUNT, provider: 'claude', email: null, plan: null, state: 'signed_out', signInUrl: null, signInCode: null, detail: 'Claude Code is not signed in on this computer.', limits: [], outUntil: null, active: true }]);
    expect(accounts.pick()).toMatchObject({ id: OWN_ACCOUNT });
  });

  it('lists a plan’s limits as Claude Code does, leaving out the windows the plan does not have', () => {
    const window = (utilization: number | null) => ({ utilization, resets_at: '2026-12-12T03:00:00Z' });
    expect(planLimits(null)).toEqual([]);
    expect(planLimits({ five_hour: null, seven_day: window(34), model_scoped: [{ display_name: 'Fable', ...window(66) }], seven_day_opus: window(1) })).toEqual([
      { label: 'This week, all models', percent: 34, resetsAt: '2026-12-12T03:00:00Z' },
      { label: 'This week, Fable', percent: 66, resetsAt: '2026-12-12T03:00:00Z' },
    ]);
    expect(planLimits({ five_hour: window(12), seven_day: window(null), seven_day_opus: window(80), seven_day_sonnet: null }).map((limit) => [limit.label, limit.percent])).toEqual([
      ['5-hour limit', 12],
      ['This week, Opus', 80],
    ]);
  });
});
