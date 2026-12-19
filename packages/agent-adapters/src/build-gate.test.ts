import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildBudget, buildEnv, buildLoad, buildSlot, detachedBuild, isBuild, startCompilerCache } from './build-gate';

afterEach(() => vi.unstubAllEnvs());

const COMMANDS = ['cargo test', 'cargo build', 'pnpm build', 'make', 'gradlew', 'tsc'];
const never = new AbortController().signal;

describe('isBuild', () => {
  it.each([
    'cargo test -p engine',
    'timeout 590 cargo test -p engine --lib',
    'timeout -k 5 590 cargo test',
    'cd crates/ui && cargo build --release',
    'RUSTFLAGS="-D warnings" CARGO_TERM_COLOR=never cargo test',
    'cargo   test',
    'git status; pnpm build',
    'ls | tee out.log\ncargo test',
    '(cargo build 2>&1) > build.log',
    'nohup time make -j8',
    'cd crates && RUSTC_WRAPPER= timeout 590 cargo test',
    'env CARGO_TERM_COLOR=never nohup cargo build > build.log 2>&1 &',
    "(RUSTC_WRAPPER= nohup sh -c 'RUSTC_WRAPPER= cargo test' > log 2>&1 &)",
    'bash -lc "cargo build --release"',
    'for p in a b; do timeout 300 cargo test -p "$p"; done',
    './gradlew assemble',
    'tsc --noEmit -p .',
  ])('a build or test command waits: %s', (command) => {
    expect(isBuild(command, COMMANDS)).toBe(true);
  });

  it.each([
    'git commit -m "make it work"',
    'grep -rn "cargo test" docs',
    'cargo fmt --check',
    'cargo test-support --list',
    'cat tsc.log',
    'echo cargo build',
    "echo 'cargo test'",
    'pnpm install',
  ])('anything else runs at once: %s', (command) => {
    expect(isBuild(command, COMMANDS)).toBe(false);
  });

  it('counts nothing when the list is empty', () => {
    expect(isBuild('cargo test', [])).toBe(false);
    expect(isBuild('cargo test', ['  '])).toBe(false);
  });
});

it('distinguishes detached builds from normal redirection, quoting and command chaining', () => {
  expect(detachedBuild('nohup cargo test > target/build.log 2>&1 &')).toBe(true);
  expect(detachedBuild('cargo test & wait')).toBe(true);
  expect(detachedBuild("sh -c 'cargo test & wait'")).toBe(true);
  expect(detachedBuild('bash -lc "cargo test 2>&1"')).toBe(false);
  expect(detachedBuild('cargo test 2>&1 | tail -40 && cargo build &> build.log')).toBe(false);
  expect(detachedBuild('cargo test "name & test"')).toBe(false);
});

describe('buildSlot', () => {
  it('keeps spare memory and cores, respects the ceiling and always permits progress', () => {
    expect(buildBudget(6, 32, 32, 0.5, 4)).toBe(6);
    expect(buildBudget(6, 32, 32, 0.93, 4)).toBe(3);
    expect(buildBudget(6, 32, 32, 0.85, 4)).toBe(4);
    expect(buildBudget(6, 32, 9, 0.3, 2)).toBe(3);
    expect(buildBudget(6, 8, 32, 0.3, 0)).toBe(2);
    expect(buildBudget(6, 1, 1, 1, 0)).toBe(1);
  });

  it('lets as many builds run as there are slots, the rest in the order they came', async () => {
    const waits: unknown[] = [];
    const a = await buildSlot(2, never, (load) => waits.push(load));
    const b = await buildSlot(2, never, (load) => waits.push(load));
    expect(waits).toEqual([]);

    const order: string[] = [];
    const c = buildSlot(2, never, (load) => waits.push(load)).then((free) => (order.push('c'), free));
    const d = buildSlot(2, never).then((free) => (order.push('d'), free));
    expect(waits).toEqual([{ running: 2, waiting: 0 }]);
    expect(buildLoad()).toEqual({ running: 2, waiting: 2 });

    a();
    // giving a slot back twice frees one slot, not two
    a();
    const freeC = await c;
    expect(order).toEqual(['c']);
    b();
    const freeD = await d;
    expect(order).toEqual(['c', 'd']);
    freeC();
    freeD();
    expect(buildLoad()).toEqual({ running: 0, waiting: 0 });
  });

  it('a run that is stopped while it waits leaves the queue and holds nothing', async () => {
    const held = await buildSlot(1, never);
    const stopped = new AbortController();
    const waiting = buildSlot(1, stopped.signal);
    stopped.abort();
    await expect(waiting).rejects.toThrow('aborted');
    await expect(buildSlot(1, stopped.signal)).rejects.toThrow('aborted');
    expect(buildLoad()).toEqual({ running: 1, waiting: 0 });
    held();
    expect(buildLoad()).toEqual({ running: 0, waiting: 0 });
  });
});

describe('buildEnv', () => {
  it('gives one build its share of the cores, and says nothing for a run without builds', () => {
    expect(buildEnv({ slots: 2, commands: [] })).toEqual({ CARGO_BUILD_JOBS: String(Math.max(1, Math.floor(availableParallelism() / 2))) });
    expect(buildEnv({ slots: 1000, commands: [] })).toEqual({ CARGO_BUILD_JOBS: '1' });
    expect(buildEnv({ slots: 2, commands: [], concurrentBuilds: 8 })).toEqual({ CARGO_BUILD_JOBS: String(Math.max(1, Math.floor(availableParallelism() / 8))) });
    expect(buildEnv(undefined)).toEqual({});
  });
});

// last: once a compiler cache is found, every later build is told about it
describe('startCompilerCache', () => {
  it('is not used when it is not installed', () => {
    vi.stubEnv('CRAFTOPS_SCCACHE', '1');
    vi.stubEnv('PATH', tmpdir());
    expect(startCompilerCache()).toBeNull();
    expect(buildEnv({ slots: 2, commands: [] })).not.toHaveProperty('RUSTC_WRAPPER');
  });

  it('sends Rust builds through the cache that is installed, and keeps the place the person chose for it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'craftops-cache-'));
    try {
      // not a program: starting it fails, and builds are still told where it is
      const program = join(dir, process.platform === 'win32' ? 'sccache.exe' : 'sccache');
      writeFileSync(program, '');
      vi.stubEnv('CRAFTOPS_SCCACHE', '1');
      vi.stubEnv('PATH', [tmpdir(), dir].join(delimiter));
      vi.stubEnv('SCCACHE_DIR', undefined);
      vi.stubEnv('SCCACHE_SERVER_PORT', undefined);
      expect(startCompilerCache(dir)).toBe(program);
      expect(buildEnv({ slots: 2, commands: [] })).toMatchObject({ SCCACHE_DIR: join(dir, 'compiler-cache'), SCCACHE_SERVER_PORT: '43326' });
      expect(buildEnv({ slots: 2, commands: [] }, 'direct')).toEqual({
        RUSTC_WRAPPER: '', CARGO_BUILD_JOBS: String(Math.max(1, Math.floor(availableParallelism() / 2))),
      });
      vi.stubEnv('SCCACHE_DIR', dir);
      vi.stubEnv('SCCACHE_SERVER_PORT', '54321');
      expect(startCompilerCache(dir)).toBe(program);
      expect(buildEnv({ slots: 2, commands: [] })).toMatchObject({ RUSTC_WRAPPER: program, SCCACHE_DIR: dir, SCCACHE_SERVER_PORT: '54321', SCCACHE_IDLE_TIMEOUT: '0', SCCACHE_IGNORE_SERVER_IO_ERROR: '1', CARGO_BUILD_JOBS: expect.any(String) });
      expect(buildEnv(undefined)).toEqual({});
      vi.stubEnv('CRAFTOPS_SCCACHE', '0');
      expect(startCompilerCache(dir)).toBeNull();
      expect(buildEnv({ slots: 2, commands: [] })).toEqual({
        RUSTC_WRAPPER: '', CARGO_BUILD_JOBS: String(Math.max(1, Math.floor(availableParallelism() / 2))),
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
