import { existsSync } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, realpath, rm, statfs, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ChangedFile, ValidationResult, WorkspacePort } from '@craftops/contracts';
import { containerArgs, run, scrubbedEnv } from './proc';
import type { ContainerConfig, RunResult } from './proc';
import { redactSecrets } from './redact';

export interface WorkspaceManagerOptions {
  rootDir: string;
  /** the only branches `push` writes to by itself start with this prefix; any other branch needs the commit it must build on */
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
const assertSha = (v: string) => assertMatch('commit sha', v, /^[0-9a-f]{7,64}$/i);

/** A prepared worktree as the manager recorded it at `prepare` time; nothing here is read back from the checkout. */
interface Tree {
  path: string;
  /** the mirror's admin directory for this worktree: git is always pointed at it explicitly */
  gitDir: string;
  bare: string;
  /** the exact `.git` pointer file git wrote into the worktree */
  dotGit: string;
}
interface Auth {
  url: string;
  header: string | null;
}

/** maxRetries covers EBUSY/EPERM/ENOTEMPTY, which Windows reports while a handle is still closing */
const RM = { recursive: true, force: true, maxRetries: 8, retryDelay: 250 } as const;

/** Puts `file` back to `expected` when it is anything else: edited, replaced by a directory or a link, or gone. True when it had to. */
async function restore(file: string, expected: string): Promise<boolean> {
  const stat = await lstat(file).catch(() => null);
  if (stat?.isFile() && stat.size === Buffer.byteLength(expected) && (await readFile(file, 'utf8')) === expected) return false;
  await rm(file, RM);
  await writeFile(file, expected);
  return true;
}

export function createWorkspaceManager(opts: WorkspaceManagerOptions): WorkspacePort {
  if (!opts.botPrefix) throw new Error('botPrefix must not be empty: it is what limits where the service can push');
  const root = resolve(opts.rootDir);
  const hooksDir = join(root, 'no-hooks');
  const emptyFile = join(root, 'empty');
  const worktree = (taskId: string) => join(root, 'worktrees', taskId);
  const stateFile = (taskId: string) => join(root, 'state', `${taskId}.json`);
  /** Deletes a task's checkout and what was recorded about it; git forgets the worktree at its next prune. */
  const discard = async (taskId: string) => {
    await rm(worktree(taskId), RM);
    await rm(stateFile(taskId), { force: true });
  };
  /** true when both name the same directory, however each of them is spelled */
  const sameDir = async (a: string, b: string) => (await realpath(a).catch(() => a)) === (await realpath(b).catch(() => b));
  const identity = opts.botIdentity ?? { name: 'Automation', email: 'automation@noreply.invalid' };
  const container = opts.container ?? null;
  /** who a commit or a merge is made as */
  const author = ['-c', `user.name=${identity.name}`, '-c', `user.email=${identity.email}`];

  // the checkout is untrusted and the operator's git setup must not leak in: nothing may start a program (hooks, fsmonitor, ssh,
  // ext:: transports, credential helpers, submodule recursion), ask for a signature, or change what gets committed
  const baseArgs = [
    `core.hooksPath=${hooksDir}`, 'core.fsmonitor=false', 'core.sshCommand=false', 'protocol.ext.allow=never', 'credential.helper=', 'submodule.recurse=false',
    `core.excludesFile=${emptyFile}`, `core.attributesFile=${emptyFile}`, 'commit.gpgsign=false', 'core.autocrlf=false', 'core.longpaths=true',
  ].flatMap((setting) => ['-c', setting]);
  // system and per-user configuration are off; the only config file git reads is the mirror's own, which is checked before use
  const baseEnv = { GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: emptyFile };
  let ready: Promise<unknown> | undefined;

  /**
   * Runs git against an explicit repository: the bare mirror, or a worktree through the mirror's admin directory for it.
   * git never discovers the repository from the checkout, so a planted or replaced `.git` in there is not read.
   */
  async function gitRaw(target: Tree | string, args: string[], auth: Auth | null = null): Promise<RunResult> {
    await (ready ??= Promise.all([hooksDir, join(root, 'repos'), join(root, 'worktrees'), join(root, 'state')].map((dir) => mkdir(dir, { recursive: true }))).then(() => writeFile(emptyFile, '')));
    const [cwd, scope] = typeof target === 'string' ? [root, [`--git-dir=${target}`]] : [target.path, [`--git-dir=${target.gitDir}`, `--work-tree=${target.path}`]];
    // the header travels in this one process's environment only (not argv, not config, not the URL) and is sent to that URL only
    const env = scrubbedEnv(auth?.header ? { ...baseEnv, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `http.${auth.url}.extraheader`, GIT_CONFIG_VALUE_0: auth.header } : baseEnv);
    return run('git', [...baseArgs, ...scope, ...args], { cwd, env });
  }
  async function git(target: Tree | string, args: string[], auth: Auth | null = null): Promise<string> {
    const res = await gitRaw(target, args, auth);
    if (res.code === 0) return res.stdout;
    const secrets = auth?.header ? [auth.header, auth.header.slice(auth.header.lastIndexOf(' ') + 1)] : [];
    throw named('GitError', `git ${args.find((arg) => !arg.startsWith('-') && !arg.includes('=')) ?? ''} failed (exit ${res.code}): ${redactSecrets(res.stderr.trim(), secrets)}`);
  }
  const succeeds = async (target: Tree | string, args: string[]) => (await gitRaw(target, args)).code === 0;
  const head = async (tree: Tree) => (await git(tree, ['rev-parse', 'HEAD'])).trim();

  /** one git writer per bare repository at a time (fetch and worktree bookkeeping share ref locks) */
  const tails = new Map<string, Promise<unknown>>();
  function locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const next = (tails.get(key) ?? Promise.resolve()).then(fn, fn);
    tails.set(key, next.catch(() => {}));
    return next;
  }

  const tampered = (what: string[]) =>
    named('WorktreeTamperedError', `Something inside the worktree changed git state that only the service may write: ${what.join(', ')}. It was put back or removed; look at the task before it continues.`);

  /** The mirror's configuration decides what its git commands may run and where they connect, so it must be exactly what `git init` wrote. */
  const mirrorIntact = async (bare: string) => !(await restore(join(bare, 'config'), await readFile(`${bare}.config`, 'utf8')));

  async function load(taskId: string): Promise<Tree | null> {
    const text = await readFile(stateFile(taskId), 'utf8').catch(() => null);
    if (text === null) return null;
    const { gitDir, dotGit } = JSON.parse(text) as Pick<Tree, 'gitDir' | 'dotGit'>;
    return { path: worktree(taskId), gitDir, bare: dirname(dirname(gitDir)), dotGit };
  }
  /** Stops the task when the checkout's `.git` entry or the mirror's configuration is not what the service wrote. */
  async function verify(tree: Tree): Promise<void> {
    const changed = [...((await restore(join(tree.path, '.git'), tree.dotGit)) ? ['the .git entry'] : []), ...((await mirrorIntact(tree.bare)) ? [] : ['the mirror configuration'])];
    if (changed.length) throw tampered(changed);
  }
  /** The recorded worktree for `path`, verified. */
  async function open(path: string): Promise<Tree> {
    const taskId = basename(resolve(path));
    const tree = resolve(path) === worktree(taskId) ? await load(taskId) : null;
    if (!tree) throw named('InvalidInputError', `Not a prepared worktree: ${JSON.stringify(path)}`);
    await verify(tree);
    return tree;
  }

  /**
   * Removes the `.git` of every nested repository `git add` would look into. For a populated submodule path git runs
   * `git status` inside it under that repository's own configuration: a clean filter planted there ran on the host when tried.
   */
  async function dropNestedRepos(tree: Tree): Promise<string[]> {
    const dropped: string[] = [];
    for (const entry of (await git(tree, ['ls-files', '-z', '--stage', '--others', '--exclude-standard'])).split('\0')) {
      // a submodule entry in the index ("160000 <sha> <stage>\t<path>") or an untracked repository ("<path>/")
      const dir = /^160000 \S+ \d\t([\s\S]+)$/.exec(entry)?.[1] ?? (entry.endsWith('/') ? entry.slice(0, -1) : null);
      if (dir === null) continue;
      let target = join(tree.path, dir, '.git');
      if (!(await lstat(target).catch(() => null))) continue;
      let at = tree.path;
      for (const part of dir.split('/')) {
        at = join(at, part);
        // never delete through a link (Git for Windows follows directory junctions): the link itself goes
        if ((await lstat(at)).isSymbolicLink()) {
          target = at;
          break;
        }
      }
      await rm(target, RM);
      dropped.push(`a nested repository at ${dir}`);
    }
    return dropped;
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
      if (checkoutSha !== undefined) assertSha(checkoutSha);

      const bare = join(root, 'repos', `${repo.owner}__${repo.name}.git`);
      const path = worktree(taskId);
      // git names the admin directory after the worktree folder
      const gitDir = join(bare, 'worktrees', taskId);
      const base = `refs/remotes/origin/${baseRef}`;
      const auth = { url: cloneUrl, header: authHeader };
      const hasRef = (ref: string) => succeeds(bare, ['show-ref', '--verify', '--quiet', ref]);

      return locked(bare, async () => {
        if (!existsSync(`${bare}.config`)) {
          // the known-good copy always comes from a configuration git has just generated, also after an interrupted first run
          await rm(join(bare, 'config'), { force: true });
          await git(bare, ['init', '--bare', '--quiet']);
          await copyFile(join(bare, 'config'), `${bare}.config`);
        }
        if (!(await mirrorIntact(bare))) throw tampered(['the mirror configuration']);
        // fetched by URL every time: no remote (and so no URL or credential) is ever stored in the repository config
        await git(bare, ['fetch', '--quiet', '--prune', '--no-tags', cloneUrl, '+refs/heads/*:refs/remotes/origin/*'], auth);
        if (checkoutSha && !(await succeeds(bare, ['cat-file', '-e', `${checkoutSha}^{commit}`]))) {
          await git(bare, ['fetch', '--quiet', '--no-tags', cloneUrl, checkoutSha], auth);
        }

        let tree = await load(taskId);
        if (tree?.gitDir === gitDir && existsSync(path) && existsSync(join(gitDir, 'HEAD'))) {
          await verify(tree);
          // inspection worktrees follow the PR head; bot branches are left exactly as the task left them
          if (checkoutSha && (await head(tree)) !== checkoutSha) await git(tree, ['checkout', '--quiet', '--force', '--detach', checkoutSha]);
        } else {
          // no record means no agent has worked here: anything on disk is left over from an interrupted prepare
          await rm(path, RM);
          await git(bare, ['worktree', 'prune']);
          await rm(gitDir, RM);
          // a branch belongs to one task: a checkout of ours that still holds it was left by a task that is gone, and git would refuse
          const holder = checkoutSha ? undefined : /^worktree (.+)$/m.exec((await git(bare, ['worktree', 'list', '--porcelain'])).split(/\r?\n\r?\n/).find((entry) => entry.split(/\r?\n/).includes(`branch refs/heads/${branch}`)) ?? '')?.[1];
          if (holder && (await sameDir(holder, worktree(basename(holder))))) {
            await discard(basename(holder));
            await git(bare, ['worktree', 'prune']);
          }
          if (checkoutSha) await git(bare, ['worktree', 'add', '--quiet', '--detach', path, checkoutSha]);
          else if (await hasRef(`refs/heads/${branch}`)) await git(bare, ['worktree', 'add', '--quiet', path, branch]);
          else {
            // continue from the already-published bot branch when there is one, so the next push fast-forwards
            const published = `refs/remotes/origin/${branch}`;
            await git(bare, ['worktree', 'add', '--quiet', '--no-track', '-b', branch, path, (await hasRef(published)) ? published : base]);
          }
          if (!existsSync(join(gitDir, 'HEAD'))) throw named('GitError', `git did not create the expected admin directory for task ${taskId}`);
          // recorded now, while the checkout is still exactly what git wrote
          tree = { path, gitDir, bare, dotGit: await readFile(join(path, '.git'), 'utf8') };
          await writeFile(stateFile(taskId), JSON.stringify({ gitDir, dotGit: tree.dotGit }));
        }
        return { path, baseSha: (await git(tree, ['merge-base', 'HEAD', base])).trim(), headSha: await head(tree) };
      });
    },

    async commitAll(path, message) {
      const tree = await open(path);
      const nested = await dropNestedRepos(tree);
      if (nested.length) throw tampered(nested);
      await git(tree, ['add', '-A']);
      if (await succeeds(tree, ['diff', '--cached', '--quiet'])) return null;
      await git(tree, [...author, 'commit', '--quiet', '--no-verify', '-m', message]);
      return { sha: await head(tree) };
    },

    /** Committed changes only (`baseSha..HEAD`): exactly what a push would publish. */
    async diff(path, baseSha) {
      assertSha(baseSha);
      const tree = await open(path);
      const range = ['--no-color', '--no-ext-diff', '--no-textconv', '-M', baseSha, 'HEAD'];
      const [patch, numstat, nameStatus] = await Promise.all([
        git(tree, ['diff', ...range]),
        git(tree, ['diff', '--numstat', '-z', ...range]),
        git(tree, ['diff', '--name-status', '-z', ...range]),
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

    headSha: async (path) => head(await open(path)),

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

    async push(path, { branch, remoteUrl, authHeader, onto }) {
      const refused = (why: string) => named('PushRefusedError', `Refusing to push "${branch}": ${why}`);
      if (onto === undefined && !branch.startsWith(opts.botPrefix)) throw refused(`without a commit to build on, the service only pushes branches starting with "${opts.botPrefix}".`);
      assertRef('branch', branch);
      assertUrl(remoteUrl);
      const tree = await open(path);
      const sha = await head(tree);
      const auth = { url: remoteUrl, header: authHeader };
      if (onto !== undefined) {
        // someone else's branch: only new commits on top of exactly what is there now, so nothing of theirs is rewritten or brought back
        assertSha(onto);
        if (!(await succeeds(tree, ['merge-base', '--is-ancestor', onto, sha]))) throw refused(`the commit does not build on ${onto}.`);
        const [remote = ''] = (await git(tree, ['ls-remote', remoteUrl, `refs/heads/${branch}`], auth)).split('\t');
        if (remote !== onto) throw refused(`its head on the remote is ${remote || 'gone'}, not ${onto}.`);
      }
      // no force flag and no "+" refspec: git itself rejects anything that is not a fast-forward
      await git(tree, ['push', '--quiet', remoteUrl, `${sha}:refs/heads/${branch}`], auth).catch((error: Error) => {
        // the remote said no (permissions, branch rules, a head that moved): trying again gives the same answer
        throw /rejected|denied|\b403\b/i.test(error.message) ? refused(error.message) : error;
      });
      return { sha };
    },

    async mergeBase(path, baseRef) {
      assertRef('base ref', baseRef);
      const tree = await open(path);
      const base = `refs/remotes/origin/${baseRef}`;
      // an interrupted run can leave a half-finished merge behind: start from the commit again
      await gitRaw(tree, ['merge', '--abort']);
      await git(tree, ['reset', '--quiet', '--hard', 'HEAD']);
      // nothing is committed here: the caller commits the merge together with the resolved conflicts
      const merge = await gitRaw(tree, [...author, 'merge', '--quiet', '--no-commit', '--no-ff', base]);
      const conflicts = (await git(tree, ['diff', '--name-only', '--diff-filter=U', '-z'])).split('\0').filter(Boolean);
      if (merge.code !== 0 && !conflicts.length) throw named('GitError', `git merge failed (exit ${merge.code}): ${redactSecrets(merge.stderr.trim())}`);
      return { baseSha: (await git(tree, ['rev-parse', base])).trim(), conflicts };
    },

    async remove(taskId) {
      assertSegment('task id', taskId);
      const tree = await load(taskId);
      await discard(taskId);
      if (tree && existsSync(join(tree.bare, 'HEAD'))) await git(tree.bare, ['worktree', 'prune']);
    },

    capabilities,

    freeDiskBytes: () => statfs(root).then((disk) => disk.bavail * disk.bsize, () => null),

    async reclaim(taskId) {
      assertSegment('task id', taskId);
      // -X: only what git ignores. Untracked work that is not ignored stays, and so does everything committed.
      if (await load(taskId)) await git(await open(worktree(taskId)), ['clean', '-ffdqX']);
    },
  };
}
