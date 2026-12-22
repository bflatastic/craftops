import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CodexOptions, ThreadEvent } from '@openai/codex-sdk';
import { OWN_ACCOUNT, ownAccountId } from '@craftops/contracts';
import type { AgentEvent, AgentRunRequest, PlanLimit } from '@craftops/contracts';
import { combineAccounts } from './accounts';
import type { AccountsCli, SignIn } from './accounts';
import { createClaudeAccounts } from './claude-accounts';
import { codexSandboxDefaults, createCodexAdapter } from './codex';
import { codexLimits, createCodexAccounts } from './codex-accounts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const OWN = ownAccountId('codex');
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A CLI in memory: `logins` says who is signed in where (the key '' is the computer's own login). A sign-in gives a page and a code to type there. */
function setup(logins: Record<string, string> = { '': 'own@example.com' }, registered: string[] = []) {
  const root = mkdtempSync(join(tmpdir(), 'craftops-codex-accounts-'));
  roots.push(root);
  for (const name of registered) mkdirSync(join(root, name));
  const clock = { now: 1_000_000 };
  const key = (dir: string | undefined) => (dir === undefined ? '' : basename(dir));
  const limits: Record<string, PlanLimit[]> = {};
  const signIns: { dir: string | undefined; finish(as: string | null): void }[] = [];
  const cli: AccountsCli = {
    check: async (dir) => ({ email: logins[key(dir)] ?? null, plan: logins[key(dir)] ? 'plus' : null, limits: logins[key(dir)] ? (limits[key(dir)] ?? [{ label: 'This week', percent: 40, resetsAt: null }]) : null }),
    signIn(dir) {
      let end = (_problem: string | null) => {};
      const done = new Promise<string | null>((resolve) => {
        end = resolve;
      });
      signIns.push({ dir, finish: (as) => { if (as) logins[key(dir)] = as; end(null); } });
      const session: SignIn = { url: Promise.resolve('https://auth.openai.com/codex/device'), code: Promise.resolve('ABCD-12345'), done, write: () => {}, stop: () => end(null) };
      return session;
    },
    signOut: async (dir) => void delete logins[key(dir)],
  };
  return { root, clock, limits, signIns, cli, accounts: createCodexAccounts({ root, now: () => clock.now, cli }) };
}

describe('codex accounts', () => {
  it('supplies a Windows sandbox only for a managed login without its own configuration', () => {
    const { root } = setup();
    expect(codexSandboxDefaults(undefined, 'win32')).toEqual({});
    expect(codexSandboxDefaults(root, 'linux')).toEqual({});
    expect(codexSandboxDefaults(root, 'win32')).toEqual({ windows: { sandbox: 'unelevated' } });
    writeFileSync(join(root, 'config.toml'), '[windows]\nsandbox = "elevated"\n');
    expect(codexSandboxDefaults(root, 'win32')).toEqual({});
  });

  it('selects the same lower-usage account for scheduling and execution before a refusal', async () => {
    const { accounts, root, limits, clock } = setup({ '': 'own@example.com', 'account-a': 'second@example.com' }, ['account-a']);
    limits[''] = [{ label: '5-hour limit', percent: 0, resetsAt: null }, { label: 'This week', percent: 91, resetsAt: null }];
    limits['account-a'] = [{ label: 'This week', percent: 0, resetsAt: null }];
    await accounts.refresh();
    expect(accounts.list().map((a) => a.active)).toEqual([false, true]);
    expect(accounts.pick()).toMatchObject({ id: 'codex:account-a', dir: join(root, 'account-a') });
    expect(accounts.pick(new Set(['codex:account-a']))?.id).toBe(OWN);
    accounts.out('codex:account-a', 60_000);
    expect(accounts.pick()?.id).toBe(OWN);
    clock.now += 60_001;
    expect(accounts.pick()?.id).toBe('codex:account-a');
  });

  it('ignores expired windows, ranks unknown usage last and breaks ties in registration order', async () => {
    const { accounts, limits, clock } = setup({ '': 'own@example.com', 'account-a': 'second@example.com' }, ['account-a']);
    limits[''] = [{ label: 'This week', percent: 91, resetsAt: new Date(clock.now).toISOString() }];
    await accounts.refresh();
    expect(accounts.pick()?.id).toBe('codex:account-a');
    limits[''].push({ label: '5-hour limit', percent: 40, resetsAt: null });
    await accounts.refresh();
    expect(accounts.pick()?.id).toBe(OWN);
  });

  it('names a plan’s limits by their window, shortest first', () => {
    expect(codexLimits({ primary: { usedPercent: 52, windowDurationMins: 10_080, resetsAt: 1_797_655_038 }, secondary: { usedPercent: 7, windowDurationMins: 300, resetsAt: null } })).toEqual([
      { label: '5-hour limit', percent: 7, resetsAt: null },
      { label: 'This week', percent: 52, resetsAt: '2026-12-19T04:37:18.000Z' },
    ]);
    expect(codexLimits({ primary: { usedPercent: 1, windowDurationMins: 1440 }, secondary: null })).toEqual([{ label: '24-hour limit', percent: 1, resetsAt: null }]);
    expect(codexLimits(null)).toEqual([]);
  });

  it('keeps its accounts apart from Claude’s by their ids, and passes over one whose plan reads used up', async () => {
    const { accounts, limits, clock } = setup({ '': 'own@example.com', 'account-a': 'second@example.com' }, ['account-a']);
    // any limit of a ChatGPT plan stops Codex as a whole
    const reset = clock.now + 3_600_000;
    limits[''] = [{ label: 'This week', percent: 100, resetsAt: new Date(reset).toISOString() }];
    await accounts.refresh();
    expect(accounts.list().map((a) => [a.id, a.provider, a.email, a.active, a.outUntil])).toEqual([
      [OWN, 'codex', 'own@example.com', false, new Date(reset).toISOString()],
      ['codex:account-a', 'codex', 'second@example.com', true, null],
    ]);
    expect(OWN).not.toBe(OWN_ACCOUNT);
    expect(accounts.pick()).toMatchObject({ id: 'codex:account-a', dir: expect.stringMatching(/account-a$/) });
    clock.now = reset + 1;
    limits[''] = [{ label: 'This week', percent: 0, resetsAt: null }];
    await accounts.refresh();
    expect(accounts.pick()).toMatchObject({ id: OWN, dir: undefined });
  });

  it('recognises an early reset without clearing a separate cooldown or trusting a partial reading', async () => {
    const { accounts, limits, clock } = setup();
    const resetsAt = new Date(clock.now + 86_400_000).toISOString();
    limits[''] = [{ label: 'This week', percent: 100, resetsAt }];
    await accounts.refresh();
    limits[''] = [{ label: '5-hour limit', percent: 1, resetsAt }];
    await accounts.refresh();
    expect(accounts.list()[0]!.outUntil).toBe(resetsAt);
    limits[''] = [{ label: 'This week', percent: 0, resetsAt }];
    await accounts.refresh();
    expect(accounts.list()[0]!.outUntil).toBeNull();
    accounts.out(OWN, 60_000);
    await accounts.refresh();
    expect(accounts.list()[0]!.outUntil).toBe(new Date(clock.now + 60_000).toISOString());
  });

  it('signs a new account in with the page and the one-time code the CLI gives', async () => {
    const { accounts, signIns } = setup();
    await accounts.refresh();
    const started = await accounts.signIn({});
    expect(started).toMatchObject({ provider: 'codex', state: 'signing_in', signInUrl: 'https://auth.openai.com/codex/device', signInCode: 'ABCD-12345' });
    expect(started!.id).toMatch(/^codex:account-/);
    signIns[0]!.finish('second@example.com');
    await settle();
    expect(accounts.list().find((a) => a.id === started!.id)).toMatchObject({ state: 'ready', email: 'second@example.com', plan: 'plus', signInUrl: null, signInCode: null });
    // the code is typed on the page, so there is none to bring back; removing it signs it out
    expect(await accounts.remove(started!.id)).toBe(true);
    expect(await accounts.remove(OWN)).toBe(false);
  });

  it('is one list with Claude’s: a new account goes to the provider that is named, and an id finds its own', async () => {
    const codex = setup();
    const claudeRoot = mkdtempSync(join(tmpdir(), 'craftops-claude-accounts-'));
    roots.push(claudeRoot);
    const claude = createClaudeAccounts({ root: claudeRoot, cli: { ...codex.cli, check: async () => ({ email: 'claude@example.com', plan: 'max', limits: [] }) } });
    const all = combineAccounts([claude, codex.accounts]);
    let changes = 0;
    all.onChange(() => changes++);
    await all.refresh();
    expect(all.list().map((a) => [a.id, a.provider])).toEqual([[OWN_ACCOUNT, 'claude'], [OWN, 'codex']]);
    expect(changes).toBe(2);

    expect(await all.signIn({ provider: 'codex' })).toMatchObject({ provider: 'codex', state: 'signing_in' });
    // without a provider it is Claude's, as before there were others
    const second = await all.signIn({ email: 'second@example.com' });
    expect(second).toMatchObject({ provider: 'claude', state: 'signing_in' });
    expect(await all.signIn({ id: 'nobody' })).toBeNull();
    expect(await all.signIn({ id: OWN })).toMatchObject({ id: OWN, provider: 'codex', state: 'signing_in' });
    expect(all.submitCode(second!.id, 'code')).toBe(true);
    expect(all.submitCode('nobody', 'code')).toBe(false);
    expect(await all.remove(second!.id)).toBe(true);
    expect(await all.remove(OWN_ACCOUNT)).toBe(false);
    all.close();
  });
});

describe('codex adapter with several accounts', () => {
  const request: AgentRunRequest = {
    runId: 'run-1', role: 'review', model: 'default', reasoningEffort: 'medium', cwd: process.platform === 'win32' ? 'C:\\craftops\\worktrees\\t1' : '/srv/craftops/worktrees/t1', readOnly: true,
    system: 'You are the reviewer.', prompt: 'Review this change.', outputSchema: { type: 'object' }, limits: { maxTurns: 12, timeoutMs: 5_000, maxCostUsd: 50 }, resumeSession: null,
  };

  it('goes on with the next account when one is refused, each under its own login', async () => {
    const dirs: Record<string, string | undefined> = { own: undefined, second: 'D:/codex/second' };
    const out: [string, number | null][] = [];
    const homes: (string | undefined)[] = [];
    const attempts: string[] = [];
    const events: AgentEvent[] = [];
    const adapter = createCodexAdapter({
      auth: 'cli',
      accounts: {
        provider: 'codex',
        pick: (except) => Object.keys(dirs).filter((id) => !except?.has(id)).map((id) => ({ id, dir: dirs[id], name: `${id}@example.com` }))[0] ?? null,
        out: (id, retryAfterMs) => void out.push([id, retryAfterMs]),
      },
      codexFactory: (codex: CodexOptions) => {
        const home = codex.env?.CODEX_HOME;
        homes.push(home);
        // the computer's own plan is used up; the second account answers
        const thread = {
          runStreamed: async () => ({
            events: (async function* (): AsyncGenerator<ThreadEvent> {
              yield { type: 'thread.started', thread_id: 'thread-1' };
              if (home !== 'D:/codex/second') return yield { type: 'turn.failed', error: { message: "You've hit your usage limit. Try again in 2 days." } };
              yield { type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: '{"verdict":"approve"}' } };
              yield { type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 5, reasoning_output_tokens: 0 } };
            })(),
          }),
        };
        return {
          startThread(options) {
            attempts.push(`new ${options?.sandboxMode} ${options?.workingDirectory}`);
            return thread;
          },
          resumeThread(id) {
            attempts.push(`resume ${id}`);
            return thread;
          },
        };
      },
    });
    const result = await adapter.run({ ...request, role: 'implement', readOnly: false, resumeSession: 'previous' }, { signal: new AbortController().signal, onEvent: (e) => void events.push(e) });
    expect(attempts).toEqual(['resume previous', `new workspace-write ${request.cwd}`]);
    expect(result.status).toBe('succeeded');
    expect(homes[1]).toBe('D:/codex/second');
    expect(homes[0]).not.toBe('D:/codex/second');
    // the refused account rests for as long as a run may be told to wait: it is asked again after that, and its limits are read in between
    expect(out).toEqual([['own', 3_600_000]]);
    expect(events).toContainEqual({ type: 'log', line: 'Codex refused own@example.com (its quota is used up); continuing on second@example.com.' });
  });
});
