import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

const ENV_ALLOW = ['PATH', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'TMPDIR', 'SystemRoot', 'ComSpec', 'PATHEXT', 'LANG'];

/** Environment for child processes: an allowlist, so tokens and keys in the service's own environment never reach them. */
export function scrubbedEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ENV_ALLOW) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...extra };
}

export interface ContainerConfig {
  runtime: 'docker' | 'podman';
  image: string;
  memory?: string;
  cpus?: string;
}

/** Arguments for one isolated validation command: no network, no capabilities, only the worktree mounted. */
export function containerArgs(container: Pick<ContainerConfig, 'image' | 'memory' | 'cpus'>, path: string, command: string, name?: string): string[] {
  return [
    'run', '--rm',
    ...(name ? ['--name', name] : []),
    '--network', 'none',
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--pids-limit', '512',
    '--memory', container.memory ?? '4g',
    '--cpus', container.cpus ?? '2',
    '--user', '1000:1000',
    '-v', `${path}:/work`,
    '-w', '/work',
    container.image,
    'sh', '-lc', command,
  ];
}

function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => child.kill());
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

export interface RunOptions {
  cwd?: string;
  env: Record<string, string>;
  /** run `command` as one platform-shell command line instead of an executable with arguments */
  shell?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** receives stdout and stderr as they arrive; when set, output is not buffered */
  onOutput?(chunk: string): void;
  /** extra cleanup when the run is stopped early (e.g. stopping a container the CLI started) */
  onStop?(): void;
}
export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  stopped: 'timeout' | 'aborted' | null;
}

/** Runs a process to completion. A timeout or abort kills the whole process tree. Rejects only when the process cannot start. */
export function run(command: string, args: string[], opts: RunOptions): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, opts.shell ? [] : args, {
      cwd: opts.cwd,
      env: opts.env,
      shell: opts.shell ?? false,
      // POSIX: own process group, so the whole tree can be signalled
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const result: RunResult = { code: null, stdout: '', stderr: '', stopped: null };
    const stop = (why: 'timeout' | 'aborted') => {
      if (result.stopped) return;
      result.stopped = why;
      opts.onStop?.();
      killTree(child);
    };
    const onAbort = () => stop('aborted');
    const timer = opts.timeoutMs === undefined ? undefined : setTimeout(() => stop('timeout'), opts.timeoutMs);
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener('abort', onAbort, { once: true });

    for (const stream of ['stdout', 'stderr'] as const) {
      child[stream].setEncoding('utf8');
      child[stream].on('data', (chunk: string) => {
        if (opts.onOutput) opts.onOutput(chunk);
        else result[stream] += chunk;
      });
    }
    const done = () => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    };
    child.on('error', (err) => {
      done();
      reject(err);
    });
    child.on('close', (code) => {
      done();
      resolve({ ...result, code });
    });
  });
}
