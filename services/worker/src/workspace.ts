import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ChangedFile, ValidationResult, WorkspacePort } from '@craftops/contracts';
import { containerArgs, run, scrubbedEnv } from './proc';
import type { ContainerConfig, RunResult } from './proc';
import { redactSecrets } from './redact';

export interface WorkspaceManagerOptions {
  rootDir: string;
  /** the only branches `push` will ever write to start with this prefix */
  botPrefix: string;
  botIdentity?: { name: string; email: string };
  container?: ContainerConfig | null;
}

const TAIL_CHARS = 4000;
/** redaction runs on a wider window than the tail, so a secret cut by the tail boundary is still recognised */
const REDACT_WINDOW = 64_000;
const STATUS: Record<string, ChangedFile['status']> = { A: 'added', C: 'added', D: 'deleted', R: 'renamed' };

const named = (name: string, message: string) => Object.assign(new Error(message), { name });

function assertMatch(kind: string, value: string, pattern: RegExp): void {
  if (!pattern.test(value) || value.includes('..')) throw named('InvalidInputError', `Invalid ${kind}: ${JSON.stringify(value)}`);
}
const assertSegment = (kind: string, v: string) => assertMatch(kind, v, /^[A-Za-z0-9_][A-Za-z0-9._-]*$/);
/** rejects what git could read as an option or a refspec; git itself rejects the remaining invalid names */
const assertRef = (kind: string, v: string) => assertMatch(kind, v, /^(?![-+])(?!.*@\{)[^\s~^:?*[\\\p{Cc}]+(?<![/.])$/u);
/** a URL or path that git cannot mistake for an option */
const assertUrl = (v: string) => assertMatch('repository URL', v, /^[^-\s][^\s]*$/);

export function createWorkspaceManager(opts: WorkspaceManagerOptions): WorkspacePort {
  if (!opts.botPrefix) throw new Error('botPrefix must not be empty: it is what limits where the service can push');
  const root = resolve(opts.rootDir);
  const hooksDir = join(root, 'no-hooks');
  const identity = opts.botIdentity ?? { name: 'CraftOps Bot', email: 'bot@craftops.invalid' };
  const container = opts.container ?? null;

  // the checkout is untrusted and the operator's git setup must not leak in: no hooks, stored credentials, signing prompts or line-ending rewrites
  const baseArgs = ['-c', `core.hooksPath=${hooksDir}`, '-c', 'credential.helper=', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', '-c', 'core.longpaths=true'];
  let ready: Promise<unknown> | undefined;

  async function gitRaw(cwd: string, args: string[], authHeader: string | null = null): Promise<RunResult> {
    await (ready ??= Promise.all([hooksDir, join(root, 'repos'), join(root, 'worktrees')].map((dir) => mkdir(dir, { recursive: true }))));
    // the header travels in this one process's environment only: not argv, not config, not the URL
    const env = scrubbedEnv({ GIT_TERMINAL_PROMPT: '0' });
    if (authHeader) Object.assign(env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraheader', GIT_CONFIG_VALUE_0: authHeader });
    return run('git', [...baseArgs, ...args], { cwd, env });
  }
  async function git(cwd: string, args: string[], authHeader: string | null = null): Promise<string> {
    const res = await gitRaw(cwd, args, authHeader);
    if (res.code === 0) return res.stdout;
    const secrets = authHeader ? [authHeader, authHeader.slice(authHeader.lastIndexOf(' ') + 1)] : [];
    throw named('GitError', `git ${args[0]} failed (exit ${res.code}): ${redactSecrets(res.stderr.trim(), secrets)}`);
  }
  const succeeds = async (cwd: string, args: string[]) => (await gitRaw(cwd, args)).code === 0;
  const headSha = async (path: string) => (await git(path, ['rev-parse', 'HEAD'])).trim();

  /** one git writer per bare repository at a time (fetch and worktree bookkeeping share ref locks) */
  const tails = new Map<string, Promise<unknown>>();
  function locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const next = (tails.get(key) ?? Promise.resolve()).then(fn, fn);
    tails.set(key, next.catch(() => {}));
    return next;
  }

  async function capabilities(): Promise<{ container: boolean; detail: string }> {
    if (!container) return { container: false, detail: 'No container runtime is configured. Validation can only run on the host, which is for trusted first-party code.' };
    const label = container.runtime === 'docker' ? 'Docker' : 'Podman';
    const probe = await run(container.runtime, ['version'], { env: scrubbedEnv(), timeoutMs: 15_000 }).catch(() => null);
    if (!probe) return { container: false, detail: `${label} is not installed on this host, so isolated validation is unavailable.` };
    if (probe.code !== 0) return { container: false, detail: `${label} is installed but not responding (is the daemon running?), so isolated validation is unavailable.` };
    return { container: true, detail: `${label} is available; validation runs in ${container.image} without network access.` };
  }

  return {
    async prepare({ taskId, repo, cloneUrl, authHeader, baseRef, branch, checkoutSha }) {
      assertSegment('task id', taskId);
      assertSegment('repository owner', repo.owner);
      assertSegment('repository name', repo.name);
      assertRef('base ref', baseRef);
      assertRef('branch', branch);
      assertUrl(cloneUrl);
      if (checkoutSha !== undefined) assertMatch('commit sha', checkoutSha, /^[0-9a-f]{7,64}$/i);

      const bare = join(root, 'repos', `${repo.owner}__${repo.name}.git`);
      const path = join(root, 'worktrees', taskId);
      const base = `refs/remotes/origin/${baseRef}`;
      const hasRef = (ref: string) => succeeds(bare, ['show-ref', '--verify', '--quiet', ref]);

      return locked(bare, async () => {
        if (!existsSync(join(bare, 'HEAD'))) await git(root, ['init', '--bare', '--quiet', bare]);
        // fetched by URL every time: no remote (and so no URL or credential) is ever stored in the repository config
        await git(bare, ['fetch', '--quiet', '--prune', '--no-tags', cloneUrl, '+refs/heads/*:refs/remotes/origin/*'], authHeader);
        if (checkoutSha && !(await succeeds(bare, ['cat-file', '-e', `${checkoutSha}^{commit}`]))) {
          await git(bare, ['fetch', '--quiet', '--no-tags', cloneUrl, checkoutSha], authHeader);
        }

        if (existsSync(join(path, '.git'))) {
          // inspection worktrees follow the PR head; bot branches are left exactly as the task left them
          if (checkoutSha && (await headSha(path)) !== checkoutSha) await git(path, ['checkout', '--quiet', '--force', '--detach', checkoutSha]);
        } else {
          await git(bare, ['worktree', 'prune']);
          if (checkoutSha) await git(bare, ['worktree', 'add', '--quiet', '--detach', path, checkoutSha]);
          else if (await hasRef(`refs/heads/${branch}`)) await git(bare, ['worktree', 'add', '--quiet', path, branch]);
          else {
            // continue from the already-published bot branch when there is one, so the next push fast-forwards
            const published = `refs/remotes/origin/${branch}`;
            await git(bare, ['worktree', 'add', '--quiet', '--no-track', '-b', branch, path, (await hasRef(published)) ? published : base]);
          }
        }
        return { path, baseSha: (await git(path, ['merge-base', 'HEAD', base])).trim(), headSha: await headSha(path) };
      });
    },

    async commitAll(path, message) {
      await git(path, ['add', '-A']);
      if (await succeeds(path, ['diff', '--cached', '--quiet'])) return null;
      await git(path, ['-c', `user.name=${identity.name}`, '-c', `user.email=${identity.email}`, 'commit', '--quiet', '--no-verify', '-m', message]);
      return { sha: await headSha(path) };
    },

    /** Committed changes only (`baseSha..HEAD`): exactly what a push would publish. */
    async diff(path, baseSha) {
      assertMatch('commit sha', baseSha, /^[0-9a-f]{7,64}$/i);
      const range = ['--no-color', '--no-ext-diff', '--no-textconv', '-M', baseSha, 'HEAD'];
      const [patch, numstat, nameStatus] = await Promise.all([
        git(path, ['diff', ...range]),
        git(path, ['diff', '--numstat', '-z', ...range]),
        git(path, ['diff', '--name-status', '-z', ...range]),
      ]);

      // -z output: "adds\tdels\tpath\0", or for a rename "adds\tdels\t\0old\0new\0"; binary files report "-"
      const counts = new Map<string, { additions: number; deletions: number }>();
      const stats = numstat.split('\0');
      for (let i = 0; i < stats.length; i++) {
        const entry = /^(\S+)\t(\S+)\t([\s\S]*)$/.exec(stats[i]!);
        if (!entry) continue;
        const target = entry[3] === '' ? stats[(i += 2)]! : entry[3]!;
        counts.set(target, { additions: Number(entry[1]) || 0, deletions: Number(entry[2]) || 0 });
      }

      // -z output: "M\0path\0", or for a rename "R100\0old\0new\0"
      const files: ChangedFile[] = [];
      const names = nameStatus.split('\0');
      for (let i = 0; i + 1 < names.length; i += 2) {
        const code = names[i]![0]!;
        if (code === 'R' || code === 'C') i++;
        const file = names[i + 1]!;
        files.push({ path: file, status: STATUS[code] ?? 'modified', ...(counts.get(file) ?? { additions: 0, deletions: 0 }) });
      }
      return { patch, files };
    },

    headSha,

    async validate(path, commands, { runner, signal, onLog }) {
      if (runner === 'container') {
        const caps = await capabilities();
        // fail closed: untrusted code never falls back to the host
        if (!container || !caps.container) throw named('IsolationUnavailableError', caps.detail);
      }
      const results: ValidationResult[] = [];
      let blockedBy: string | null = null;
      for (const cmd of commands) {
        const entry = { name: cmd.name, command: cmd.run, required: cmd.required };
        if (blockedBy !== null || signal.aborted) {
          results.push({ ...entry, status: 'skipped', durationMs: 0, outputTail: signal.aborted ? 'Skipped: validation was cancelled.' : `Skipped: required check "${blockedBy}" failed.` });
          continue;
        }

        let window = '';
        let pending = '';
        const onOutput = (chunk: string) => {
          window = (window + chunk).slice(-REDACT_WINDOW);
          const lines = (pending + chunk).split(/\r?\n/);
          pending = lines.pop()!;
          for (const line of lines) onLog(redactSecrets(line));
        };
        const runOpts = { timeoutMs: cmd.timeoutMinutes * 60_000, signal, onOutput };
        const started = Date.now();
        let res: RunResult;
        if (runner === 'container' && container) {
          const name = `craftops-${randomUUID()}`;
          // killing the CLI client does not stop the container, so stop it by name
          const onStop = () => void run(container.runtime, ['kill', name], { env: scrubbedEnv() }).catch(() => {});
          res = await run(container.runtime, containerArgs(container, path, cmd.run, name), { ...runOpts, env: scrubbedEnv(), onStop });
        } else {
          res = await run(cmd.run, [], { ...runOpts, cwd: path, shell: true, env: scrubbedEnv({ CI: '1' }) });
        }
        if (pending) onLog(redactSecrets(pending));

        const note = res.stopped === 'timeout' ? `\nTimed out after ${cmd.timeoutMinutes} min.` : res.stopped === 'aborted' ? '\nCancelled.' : '';
        const passed = res.code === 0 && res.stopped === null;
        results.push({ ...entry, status: passed ? 'passed' : 'failed', durationMs: Date.now() - started, outputTail: (redactSecrets(window) + note).slice(-TAIL_CHARS) });
        if (!passed && cmd.required) blockedBy = cmd.name;
      }
      return results;
    },

    async push(path, { branch, remoteUrl, authHeader }) {
      if (!branch.startsWith(opts.botPrefix)) throw named('PushRefusedError', `Refusing to push "${branch}": the service only pushes branches starting with "${opts.botPrefix}".`);
      assertRef('branch', branch);
      assertUrl(remoteUrl);
      const sha = await headSha(path);
      // no force flag and no "+" refspec: git itself rejects anything that is not a fast-forward
      await git(path, ['push', '--quiet', remoteUrl, `${sha}:refs/heads/${branch}`], authHeader);
      return { sha };
    },

    async remove(taskId) {
      assertSegment('task id', taskId);
      const path = join(root, 'worktrees', taskId);
      if (!existsSync(path)) return;
      const common = await gitRaw(path, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
      // maxRetries covers EBUSY/EPERM/ENOTEMPTY, which Windows reports while a handle is still closing
      await rm(path, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
      const bare = common.stdout.trim();
      if (common.code === 0 && bare) await git(bare, ['worktree', 'prune']);
    },

    capabilities,
  };
}
