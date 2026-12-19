import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { availableParallelism, cpus, freemem } from 'node:os';
import { delimiter, join } from 'node:path';
import type { AgentRunRequest } from '@craftops/contracts';
import { agentEnv } from './shared';

/**
 * Build and test commands of all runs take turns. One build from scratch uses every core, so a dozen at once finish
 * later than the same dozen a few at a time: each is starved until its own time limit ends it, and it starts over.
 * One queue for the whole server, first come first served.
 */
interface Waiter {
  grant(): void;
}
const queue: Waiter[] = [];
let held = 0;
let capacity = 1;

/** Leave room for the desktop, agents and linking. Reduce new admissions under
 * pressure without taking a slot away from a compiler that is already running. */
export function buildBudget(limit: number, threads: number, freeGb: number, busy: number, running: number) {
  const byCpu = Math.max(1, Math.floor(threads / 4));
  const byMemory = running + Math.floor((freeGb - 6) / 3);
  const byLoad = busy >= 0.9 ? running - 1 : busy >= 0.8 ? running : limit;
  return Math.max(1, Math.min(limit, byCpu, byMemory, byLoad));
}

let sample: { at: number; idle: number; total: number; busy: number } | undefined;
export function buildCapacity(limit: number) {
  const at = performance.now();
  if (!sample || at - sample.at >= 5_000) {
    let idle = 0, total = 0;
    for (const { times } of cpus()) {
      idle += times.idle;
      total += times.user + times.nice + times.sys + times.idle + times.irq;
    }
    const busy = sample && total > sample.total ? 1 - (idle - sample.idle) / (total - sample.total) : 0;
    sample = { at, idle, total, busy };
  }
  return buildBudget(limit, availableParallelism(), freemem() / 1024 ** 3, sample.busy, held);
}

/** Only lend extra writing slots after sustained spare CPU, memory and build
 * capacity. A single queued build resets the quiet period, even between ticks. */
let quietSince: number | undefined;
export function writerCapacity(limit: number) {
  const buildCapacityNow = buildCapacity(limit);
  const now = performance.now();
  const quiet = buildCapacityNow === limit && limit >= 4 && held <= limit / 2 && !queue.length &&
    (sample?.busy ?? 1) < 0.6 && freemem() >= (12 + (limit - held) * 3) * 1024 ** 3;
  quietSince = quiet ? quietSince ?? now : undefined;
  const extraWriters = quietSince === undefined ? 0 : Math.min(2, Math.floor((now - quietSince) / 60_000));
  return { buildCapacity: buildCapacityNow, extraWriters };
}

let wake: ReturnType<typeof setTimeout> | undefined;
const admit = () => {
  clearTimeout(wake);
  if (!queue.length) return;
  const slots = capacity > 2 ? buildCapacity(capacity) : capacity;
  while (held < slots && queue.length > 0) queue.shift()!.grant();
  if (queue.length && held < capacity) {
    wake = setTimeout(admit, 5_000);
    wake.unref();
  }
};

/** How many builds run now, and how many wait for a slot. */
export const buildLoad = () => ({ running: held, waiting: queue.length });

/**
 * Resolves, once one of `slots` is free, to the function that gives it back (calling it twice is harmless).
 * `onWait` is told when there is none free right now. Rejects when `signal` aborts first; nothing is held then.
 */
export function buildSlot(slots: number, signal: AbortSignal, onWait?: (load: ReturnType<typeof buildLoad>) => void): Promise<() => void> {
  // the newest request carries the current rules
  capacity = Math.max(1, slots);
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('aborted'));
    const waiter: Waiter = {
      grant() {
        signal.removeEventListener('abort', leave);
        held++;
        let mine = true;
        resolve(() => {
          if (!mine) return;
          mine = false;
          held--;
          admit();
        });
      },
    };
    const leave = () => {
      queue.splice(queue.indexOf(waiter), 1);
      reject(new Error('aborted'));
      admit();
    };
    signal.addEventListener('abort', leave, { once: true });
    queue.push(waiter);
    admit();
    const ahead = queue.indexOf(waiter);
    if (ahead >= 0) {
      quietSince = undefined;
      onWait?.({ running: held, waiting: ahead });
    }
  });
}

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
let compiled: { key: string; test: RegExp | null } = { key: '', test: null };

/**
 * `command` runs one of `phrases` ("cargo test", "pnpm build") as a command of its own: at the start, after `&&`, `;`,
 * `|` or `(`, or behind `timeout`, `time`, `env`, `nice`, `nohup` and variable assignments. A phrase that is only
 * mentioned (`git commit -m "make it work"`, `grep "cargo test"`) does not count.
 */
export function isBuild(command: string, phrases: readonly string[]): boolean {
  const key = phrases.join('\n');
  if (compiled.key !== key) {
    const names = phrases.map((phrase) => phrase.trim()).filter(Boolean).map((phrase) => literal(phrase).replace(/\s+/g, '\\s+'));
    const wrapper = String.raw`(?:timeout(?:\s+(?:-\S+|\d[\w.]*))+|time|env|nice|nohup|setsid|do|then|\w+=(?:"[^"]*"|'[^']*'|[^\s"']*))\s+`;
    const shell = String.raw`(?:ba|da|z)?sh\s+-[a-zA-Z]*c\s+['"]?`;
    const prefix = `(?:${wrapper}|${shell})*`;
    compiled = { key, test: names.length ? new RegExp(String.raw`(?:^|[;&|(\n])\s*${prefix}(?:\.[\\/])?(?:${names.join('|')})(?![\w-])`) : null };
  }
  return compiled.test?.test(command) ?? false;
}

/** A detached shell releases its build slot before the compiler and its children finish. */
export function detachedBuild(command: string): boolean {
  // A quoted sh -c argument is an executable script. Keep its operators visible.
  const shell = command.replace(/\b(?:ba|da|z)?sh\s+-[a-zA-Z]*c\s+(['"])(.*?)\1/gs, '($2)').replace(/"(?:\\.|[^"\\])*"|'[^']*'|\\./g, '');
  return /(?:^|[;&|(\s])(?:nohup|setsid|disown)\b|(?<![&<>|])&(?![&>])/.test(shell);
}

/** What makes the agents' Rust builds go through the compiler cache; empty without one. */
let cache: Record<string, string> = {};

/**
 * Uses a compiler cache (sccache) when one is installed: the working copies of tasks then share the libraries they
 * compile, which each would otherwise build from scratch. Its server is started here, so it belongs to no run and
 * ending a run's processes never ends it. Returns where the cache program is, or null without one.
 */
export function startCompilerCache(dataDir?: string): string | null {
  // A responsive Windows daemon can still stall actual compiler requests.
  const enabled = process.env.CRAFTOPS_SCCACHE ?? (process.platform === 'win32' ? '0' : '1');
  cache = enabled === '1' ? {} : { RUSTC_WRAPPER: '' };
  if (enabled !== '1') return null;
  const program = (process.env.PATH ?? '')
    .split(delimiter)
    .flatMap((dir) => ['sccache.exe', 'sccache'].map((name) => join(dir, name)))
    .find((file) => existsSync(file));
  if (!program) return null;
  cache = {
    RUSTC_WRAPPER: program,
    // it never stops by itself: one that a run's compiler had to start again would belong to that run
    SCCACHE_IDLE_TIMEOUT: '0',
    // a compile the cache cannot serve runs without it instead of failing
    SCCACHE_IGNORE_SERVER_IO_ERROR: '1',
    // Keep agent builds off the default workstation daemon. Different daemons must
    // also have different cache directories. Keep explicit local settings intact.
    ...(dataDir && !process.env.SCCACHE_DIR && !process.env.SCCACHE_SERVER_PORT
      ? { SCCACHE_SERVER_PORT: '43326', SCCACHE_DIR: join(dataDir, 'compiler-cache') } : {}),
    ...Object.fromEntries(['SCCACHE_DIR', 'SCCACHE_CACHE_SIZE', 'SCCACHE_SERVER_PORT'].flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : []))),
  };
  try {
    // a server that already runs answers "address in use", which is fine
    spawn(program, ['--start-server'], { env: { ...agentEnv({}), ...cache }, stdio: 'ignore', windowsHide: true }).on('error', () => {});
  } catch {
    // not a program that can be started: builds go on without the cache (see SCCACHE_IGNORE_SERVER_IO_ERROR)
  }
  return program;
}

/**
 * What the build tools an agent starts are told: one build keeps to its share of the cores, so the builds that run at
 * the same time fit the computer together, and Rust builds use the compiler cache. A tool that does not know a variable
 * ignores it.
 */
export function buildEnv(builds: AgentRunRequest['builds'], compiler: 'direct' | 'cached' = 'cached'): Record<string, string> {
  if (!builds) return {};
  const concurrent = Math.max(1, builds.slots, builds.concurrentBuilds ?? 0);
  // sccache uses a loopback socket. Network-isolated workers can hang before
  // compiling their first dependency. Empty RUSTC_WRAPPER also resets Cargo's config.
  const wrapper = compiler === 'direct' ? { RUSTC_WRAPPER: '' } : cache;
  return { ...wrapper, CARGO_BUILD_JOBS: String(Math.max(1, Math.floor(availableParallelism() / concurrent))) };
}
