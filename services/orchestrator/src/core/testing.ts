import type { AccountsPort, Actor, ScreenPort, Task } from '@craftops/contracts';
import { createFakeAdapter, createFakeGitHub, createFakeWorkspace } from '@craftops/test-fixtures';
import type { FakeAdapter, FakeGitHub, FakeWorkspace, ItemInput } from '@craftops/test-fixtures';
import { createCore } from './index';
import type { CoreOptions } from './types';

/* Test harness: the real core on fakes, an injected clock and manual ticks. Not used by the service. */

export const USER: Actor = { kind: 'user', id: 'tester' };
export const REPO = 'acme/app';
export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A promise a test settles by hand, to hold a fake run open. */
export function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
}

export interface Clock {
  now: () => number;
  advance: (ms: number) => void;
}
export interface HarnessOptions {
  dbPath?: string;
  /** reuse the outside world of an earlier core (restart tests) */
  world?: { github: FakeGitHub; workspace: FakeWorkspace; clock: Clock };
  core?: Partial<CoreOptions>;
  /** a screen to lend to runs; none by default, like a server that has no screen */
  screen?: ScreenPort;
  /** the sign-ins Claude runs on; none by default, like a server that runs on keys */
  accounts?: AccountsPort;
}
export type Harness = ReturnType<typeof harness>;

export function harness(options: HarnessOptions = {}) {
  let time = Date.UTC(2026, 0, 15, 12);
  const clock: Clock = options.world?.clock ?? { now: () => time, advance: (ms: number) => void (time += ms) };
  const github = options.world?.github ?? createFakeGitHub({ now: clock.now, repos: [{ owner: 'acme', name: 'app' }] });
  const workspace = options.world?.workspace ?? createFakeWorkspace();
  workspace.onPush = (push) => github.recordPush(push.remoteUrl, push.branch, push.sha);
  const claude: FakeAdapter = createFakeAdapter('claude', {}, workspace);
  const codex: FakeAdapter = createFakeAdapter('codex', {}, workspace);
  const core = createCore({
    dbPath: options.dbPath ?? ':memory:', mode: 'live', version: '0.0.0-test', tickMs: 0, reconcileMs: 0, now: clock.now, startPaused: false,
    ports: { github, adapters: { claude, codex }, workspace, ...(options.screen && { screen: options.screen }), ...(options.accounts && { accounts: options.accounts }) }, ...options.core,
  });

  const tasks = () => core.snapshot().tasks;
  const h = {
    core, github, workspace, claude, codex, clock,
    world: { github, workspace, clock },
    tasks,
    /** the task tracking issue (or PR) `number` */
    task(number: number, kind: Task['kind'] = 'issue'): Task {
      const found = tasks().find((t) => t.number === number && t.kind === kind);
      if (!found) throw new Error(`No ${kind} task for #${number}`);
      return found;
    },
    detail: (number: number, kind: Task['kind'] = 'issue') => core.taskDetail(h.task(number, kind).id)!,
    /** registers the fake repository and switches it on. It works by itself, as most tests are about the work; `autoStart: false` leaves the picking to the test. */
    async enable(mode: 'draft_pr' | 'read_only' = 'draft_pr', autoStart = true) {
      const [repo] = await core.syncRepos(USER);
      return core.patchRepo(repo!.id, { enabled: true, mode, autoStart }, USER)!;
    },
    /** an eligible issue (carries the trusted label) */
    issue: (title: string, input: Partial<ItemInput> = {}) => github.addIssue(REPO, { title, labels: ['agent'], author: 'maintainer', ...input }).number,
    /** a community pull request whose head already has a passing required check (CI is required by default) */
    pr(title: string, input: Partial<ItemInput> = {}) {
      const pr = github.addPr(REPO, { title, author: 'mika', ...input });
      github.setChecks(REPO, pr.pr!.headSha, [{ name: 'ci/test' }]);
      return pr;
    },
    /** one scheduler pass, then wait for every run it started */
    async round() {
      await core.tick();
      await core.idle();
    },
    /** rounds until nothing changes any more */
    async settle(maxRounds = 60) {
      for (let i = 0; i < maxRounds; i++) {
        const before = core.snapshot().seq;
        await h.round();
        if (core.snapshot().seq === before) return;
      }
      throw new Error(`Still changing after ${maxRounds} rounds`);
    },
    /** passes without waiting for runs to finish (some are held open by the test) */
    async pump(passes = 6) {
      for (let i = 0; i < passes; i++) {
        await core.tick();
        await sleep(2);
      }
    },
    policy: (yaml: string) => core.updatePolicy({ repoId: null, yaml }, USER),
    eventTypes: () => core.events({ limit: 500 }).map((e) => e.type),
  };
  return h;
}
