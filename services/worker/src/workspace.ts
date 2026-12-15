import { existsSync } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, realpath, rm, statfs, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ApprovedResolutions, BaseMerge, BaseUpdate, ChangedFile, RepoRef, ValidationResult, WorkspacePort } from '@craftops/contracts';
import { assistMerge } from './resolutions';
import { containerArgs, run, scrubbedEnv } from './proc';
import type { ContainerConfig, RunResult } from './proc';
import { redactSecrets } from './redact';

export interface WorkspaceManagerOptions {
  rootDir: string;
  /** the only branches `push` writes to by itself start with this prefix; any other branch needs the commit it must build on */
  botPrefix: string;
  botIdentity?: { name: string; email: string };
  container?: ContainerConfig | null;
  /** free space of the drive a folder is on, in bytes; the file system is asked unless a test says otherwise */
  freeBytes?: (dir: string) => Promise<number>;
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

/** The files `isAgentSetup` of the contracts names, as git path patterns. */
const AGENT_SETUP = ['**/.claude', '**/.claude/**', '**/CLAUDE.md', '**/CLAUDE.local.md', '**/.mcp.json'].map((pattern) => `:(glob,icase)${pattern}`);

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

/** A worktree stays on its drive while this much is free there; below it, it moves to a location with at least twice the room. */
const ROOMY_BYTES = 50 * 1024 ** 3;

/** maxRetries covers EBUSY/EPERM/ENOTEMPTY, which Windows reports while a handle is still closing */
const RM = { recursive: true, force: true, maxRetries: 8, retryDelay: 250 } as const;

async function matchesFile(file: string, expected: string): Promise<boolean> {
  const stat = await lstat(file).catch(() => null);
  return !!stat?.isFile() && stat.size === Buffer.byteLength(expected) && (await readFile(file, 'utf8')) === expected;
}

/** Puts `file` back to `expected` when it is anything else: edited, replaced by a directory or a link, or gone. True when it had to. */
async function restore(file: string, expected: string): Promise<boolean> {
  if (await matchesFile(file, expected)) return false;
  await rm(file, RM);
  await writeFile(file, expected);
  return true;
}

export function createWorkspaceManager(opts: WorkspaceManagerOptions): WorkspacePort {
  if (!opts.botPrefix) throw new Error('botPrefix must not be empty: it is what limits where the service can push');
  const root = resolve(opts.rootDir);
  const hooksDir = join(root, 'no-hooks');
  const emptyFile = join(root, 'empty');
  const home = join(root, 'worktrees');
  const freeBytes = opts.freeBytes ?? ((dir: string) => statfs(dir).then((disk) => disk.bavail * disk.bsize));
  /** where a worktree is unless its record says otherwise */
  const worktree = (taskId: string) => join(home, taskId);
  const stateFile = (taskId: string) => join(root, 'state', `${taskId}.json`);
  /** Deletes a task's checkout and what was recorded about it; git forgets the worktree at its next prune. */
  const discard = async (taskId: string) => {
    for (const path of new Set([worktree(taskId), (await load(taskId))?.path ?? worktree(taskId)])) await rm(path, RM);
    await rm(stateFile(taskId), { force: true });
  };
  /** The folders worktrees may be in, each with its free space: the service's own first, then the ones the rules add. One that cannot be made or read counts as full. */
  const places = (locations: readonly string[] = []) =>
    Promise.all(
      [home, ...locations.map((dir) => join(resolve(dir), 'worktrees'))].map(async (dir) => ({
        dir,
        free: await mkdir(dir, { recursive: true }).then(() => freeBytes(dir)).catch(() => null),
      })),
    );
  /** Where a task's worktree belongs: where it is while that drive has room, otherwise where the most space is free (the first of equals). */
  async function placeFor(taskId: string, current: string | null, locations: readonly string[] | undefined): Promise<string> {
    if (!locations?.length) return current ?? worktree(taskId);
    const all = await places(locations);
    const best = all.reduce((a, b) => ((b.free ?? -1) > (a.free ?? -1) ? b : a));
    if (current === null) return join(best.dir, taskId);
    // one in a folder the rules no longer name stays where it is
    const here = all.find((place) => place.dir === dirname(current));
    return here && (here.free ?? 0) < ROOMY_BYTES && (best.free ?? 0) >= (here.free ?? 0) * 2 && best !== here ? join(best.dir, taskId) : current;
  }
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
  async function gitRaw(target: Tree | string, args: string[], auth: Auth | null = null, timeoutMs?: number): Promise<RunResult> {
    await (ready ??= Promise.all([hooksDir, join(root, 'repos'), join(root, 'worktrees'), join(root, 'state')].map((dir) => mkdir(dir, { recursive: true }))).then(() => writeFile(emptyFile, '')));
    const [cwd, scope] = typeof target === 'string' ? [root, [`--git-dir=${target}`]] : [target.path, [`--git-dir=${target.gitDir}`, `--work-tree=${target.path}`]];
    // the header travels in this one process's environment only (not argv, not config, not the URL) and is sent to that URL only
    const env = scrubbedEnv(auth?.header ? { ...baseEnv, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `http.${auth.url}.extraheader`, GIT_CONFIG_VALUE_0: auth.header } : baseEnv);
    return run('git', [...baseArgs, ...scope, ...args], { cwd, env, timeoutMs });
  }
  async function git(target: Tree | string, args: string[], auth: Auth | null = null): Promise<string> {
    const res = await gitRaw(target, args, auth);
    if (res.code === 0) return res.stdout;
    const secrets = auth?.header ? [auth.header, auth.header.slice(auth.header.lastIndexOf(' ') + 1)] : [];
    throw named('GitError', `git ${args.find((arg) => !arg.startsWith('-') && !arg.includes('=')) ?? ''} failed (exit ${res.code}): ${redactSecrets(res.stderr.trim(), secrets)}`);
  }
  const succeeds = async (target: Tree | string, args: string[]) => (await gitRaw(target, args)).code === 0;
  const head = async (tree: Tree) => (await git(tree, ['rev-parse', 'HEAD'])).trim();
  const merging = (tree: Tree) => existsSync(join(tree.gitDir, 'MERGE_HEAD'));
  /**
   * Making the checkout again loses nothing: it is on `branch` (null: at a commit that is checked out by force anyway), and holds
   * no change, staged or not, no untracked file git does not ignore and no merge in progress.
   */
  const movable = async (tree: Tree, branch: string | null) =>
    (branch === null || (await git(tree, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim() === branch) &&
    !merging(tree) &&
    (await succeeds(tree, ['diff', '--cached', '--quiet'])) &&
    (await git(tree, ['ls-files', '-z', '--modified', '--deleted', '--others', '--exclude-standard'])) === '';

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

  // Only consecutive requests with the same upstream and credentials may share a fetch. An
  // intervening request for a different upstream could replace the refs before checkout.
  const fetching = new Map<string, { auth: Auth; done: Promise<void> }>();
  function fetchMirror(bare: string, auth: Auth): Promise<void> {
    const current = fetching.get(bare);
    if (current && current.auth.url === auth.url && current.auth.header === auth.header) return current.done;
    const done: Promise<void> = locked(bare, async () => {
      try {
        if (!existsSync(`${bare}.config`)) {
          // Always record a freshly generated configuration, even after an interrupted first run.
          await rm(join(bare, 'config'), { force: true });
          await git(bare, ['init', '--bare', '--quiet']);
          await copyFile(join(bare, 'config'), `${bare}.config`);
        }
        if (!(await mirrorIntact(bare))) throw tampered(['the mirror configuration']);
        await git(bare, ['fetch', '--quiet', '--prune', '--no-tags', auth.url, '+refs/heads/*:refs/remotes/origin/*'], auth);
      } finally {
        // Drop credentials and the result on success or failure, before any checkout starts.
        if (fetching.get(bare)?.done === done) fetching.delete(bare);
      }
    });
    fetching.set(bare, { auth, done });
    return done;
  }

  async function load(taskId: string): Promise<Tree | null> {
    const text = await readFile(stateFile(taskId), 'utf8').catch(() => null);
    if (text === null) return null;
    const { gitDir, dotGit, path } = JSON.parse(text) as Pick<Tree, 'gitDir' | 'dotGit'> & { path?: string };
    return { path: path ?? worktree(taskId), gitDir, bare: dirname(dirname(gitDir)), dotGit };
  }
  /** Stops the task when the checkout's `.git` entry or the mirror's configuration is not what the service wrote. */
  async function verify(tree: Tree): Promise<void> {
    const changed = [...((await restore(join(tree.path, '.git'), tree.dotGit)) ? ['the .git entry'] : []), ...((await mirrorIntact(tree.bare)) ? [] : ['the mirror configuration'])];
    if (changed.length) throw tampered(changed);
  }
  /** The recorded worktree for `path`, verified. */
  async function open(path: string): Promise<Tree> {
    const tree = await load(basename(resolve(path)));
    if (tree?.path !== resolve(path)) throw named('InvalidInputError', `Not a prepared worktree: ${JSON.stringify(path)}`);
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

  // Pin the exact commit before merging. Another task fetching into this mirror can move the remote ref in the meantime.
  const baseTip = async (tree: Tree, baseRef: string) => (await git(tree, ['rev-parse', '--verify', `refs/remotes/origin/${baseRef}`])).trim();
  async function advancedBase(path: string, { branch, headSha, baseRef, baseSha }: BaseUpdate) {
    assertRef('branch', branch);
    assertRef('base ref', baseRef);
    assertSha(headSha);
    assertSha(baseSha);
    if (branch === baseRef || !branch.startsWith(opts.botPrefix) || headSha === baseSha) return null;
    const tree = await open(path);
    const tip = await baseTip(tree, baseRef);
    if (tip === baseSha || (await head(tree)) !== headSha) return null;
    if ((await git(tree, ['merge-base', headSha, tip])).trim() !== baseSha) return null;
    return { tree, tip };
  }

  const conflictPaths = async (tree: Tree) => (await git(tree, ['diff', '--name-only', '--diff-filter=U', '-z'])).split('\0').filter(Boolean);

  /** Disable whitespace warnings. Git still checks conflict markers, including custom marker sizes. */
  async function checkMergeMarkers(tree: Tree, staged = false) {
    const check = await gitRaw(tree, ['-c', 'core.whitespace=-blank-at-eol,-blank-at-eof,-space-before-tab',
      'diff', '--no-ext-diff', '--no-textconv', '--check', ...(staged ? ['--cached'] : []), 'HEAD', '--']);
    if (check.stopped || check.code !== 0) throw named('GitError', 'Cannot commit the merge until Git verifies that all conflict markers are resolved.');
  }

  /** A retry can find a partially resolved merge. Reuse its pinned parent without resetting any edits. */
  async function resumeMerge(tree: Tree, tip: string, { branch, headSha, baseSha }: BaseUpdate) {
    const pending = (await git(tree, ['rev-parse', '--verify', 'MERGE_HEAD'])).trim();
    assertSha(pending);
    if (!(await matchesFile(join(tree.gitDir, 'MERGE_HEAD'), `${pending}\n`)) ||
      !(await matchesFile(join(tree.gitDir, 'ORIG_HEAD'), `${headSha}\n`)) ||
      (await git(tree, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim() !== branch || (await head(tree)) !== headSha ||
      (pending !== tip && !(await succeeds(tree, ['merge-base', '--is-ancestor', pending, tip]))) ||
      (await git(tree, ['merge-base', headSha, pending])).trim() !== baseSha) {
      throw named('GitError', 'The interrupted merge no longer matches this branch and base. The workspace was left unchanged.');
    }
    return { baseSha: pending, conflicts: await conflictPaths(tree) };
  }

  async function mergeInto(tree: Tree, baseSha: string, approved?: ApprovedResolutions): Promise<BaseMerge> {
    // The caller commits the merge together with the resolved conflicts, keeping both parents.
    const style = approved ? ['-c', 'merge.conflictStyle=diff3'] : [];
    const merge = await gitRaw(tree, [...author, ...style, 'merge', '--quiet', '--no-commit', '--no-ff', '--no-overwrite-ignore', baseSha]);
    const conflicts = await conflictPaths(tree);
    if (merge.stopped || (merge.code !== 0 && (merge.code !== 1 || !conflicts.length))) throw named('GitError', `git merge failed (exit ${merge.code}): ${redactSecrets(merge.stderr.trim())}`);
    if (!approved || !conflicts.length) return { baseSha, conflicts };
    const assistance = await assistMerge(tree.path, (args) => git(tree, args), conflicts, approved);
    const remaining = assistance.combined.length || assistance.reused.length ? await conflictPaths(tree) : conflicts;
    return { baseSha, conflicts: remaining, assistance };
  }

  function mirror(repo: RepoRef) {
    assertSegment('repository owner', repo.owner);
    assertSegment('repository name', repo.name);
    return join(root, 'repos', `${repo.owner}__${repo.name}.git`);
  }

  async function preview(target: Tree | string, left: string, right: string, timeoutMs?: number) {
    const result = await gitRaw(target, ['merge-tree', '--write-tree', '--name-only', '-z', '--no-messages', left, right], null, timeoutMs);
    if (!result.stopped && result.code === 129) return null;
    if (!result.stopped && result.code === 0) return [];
    if (!result.stopped && result.code === 1 && /^(?:[a-f0-9]{40}|[a-f0-9]{64})\0[^\0]+\0/.test(result.stdout)) {
      return result.stdout.split('\0').slice(1, 101).filter(Boolean);
    }
    throw named('GitError', `git merge-tree failed (exit ${result.code}): ${redactSecrets(result.stderr.trim())}`);
  }

  return {
    async predictConflicts(repo, left, right) {
      assertSha(left);
      assertSha(right);
      const bare = mirror(repo);
      const expected = await readFile(`${bare}.config`, 'utf8').catch(() => null);
      if (!expected || !(await matchesFile(join(bare, 'config'), expected))) return null;
      return preview(bare, left, right, 5_000).catch(() => null);
    },

    async prepare({ taskId, repo, cloneUrl, authHeader, baseRef, branch, checkoutSha, startSha, locations }) {
      assertSegment('task id', taskId);
      assertRef('base ref', baseRef);
      assertRef('branch', branch);
      assertUrl(cloneUrl);
      if (checkoutSha !== undefined) assertSha(checkoutSha);
      if (startSha !== undefined) assertSha(startSha);

      const bare = mirror(repo);
      // git names the admin directory after the worktree folder
      const gitDir = join(bare, 'worktrees', taskId);
      const base = `refs/remotes/origin/${baseRef}`;
      const auth = { url: cloneUrl, header: authHeader };
      const hasRef = (ref: string) => succeeds(bare, ['show-ref', '--verify', '--quiet', ref]);

      // Queue both operations before yielding so no other fetch can slip between them.
      const fetched = fetchMirror(bare, auth);
      return locked(bare, async () => {
        await fetched;
        if (!(await mirrorIntact(bare))) throw tampered(['the mirror configuration']);
        for (const sha of [checkoutSha, startSha]) {
          if (sha && !(await succeeds(bare, ['cat-file', '-e', `${sha}^{commit}`]))) await git(bare, ['fetch', '--quiet', '--no-tags', cloneUrl, sha], auth);
        }

        let tree = await load(taskId);
        if (!(tree?.gitDir === gitDir && existsSync(tree.path) && existsSync(join(gitDir, 'HEAD')))) tree = null;
        if (tree) await verify(tree);
        let path = await placeFor(taskId, tree?.path ?? null, locations);
        // it moves by being made again from its branch or commit, so only one whose work is all committed moves; its build output is gone with the old folder
        if (tree && path !== tree.path && (await movable(tree, checkoutSha ? null : branch))) {
          await rm(tree.path, RM);
          tree = null;
        } else if (tree) path = tree.path;
        if (tree) {
          // inspection worktrees follow the PR head; bot branches are left exactly as the task left them
          if (checkoutSha && (await head(tree)) !== checkoutSha) await git(tree, ['checkout', '--quiet', '--force', '--detach', checkoutSha]);
        } else {
          // no record means no agent has worked here: anything on disk is left over from an interrupted prepare
          await rm(path, RM);
          await git(bare, ['worktree', 'prune']);
          await rm(gitDir, RM);
          // a branch belongs to one task: a checkout of ours that still holds it was left by a task that is gone, and git would refuse
          const holder = checkoutSha ? undefined : /^worktree (.+)$/m.exec((await git(bare, ['worktree', 'list', '--porcelain'])).split(/\r?\n\r?\n/).find((entry) => entry.split(/\r?\n/).includes(`branch refs/heads/${branch}`)) ?? '')?.[1];
          if (holder && (await sameDir(holder, (await load(basename(holder)))?.path ?? worktree(basename(holder))))) {
            await discard(basename(holder));
            await git(bare, ['worktree', 'prune']);
          }
          if (checkoutSha) await git(bare, ['worktree', 'add', '--quiet', '--detach', path, checkoutSha]);
          else if (await hasRef(`refs/heads/${branch}`)) await git(bare, ['worktree', 'add', '--quiet', path, branch]);
          else {
            // continue from the already-published bot branch when there is one, so the next push fast-forwards
            const published = `refs/remotes/origin/${branch}`;
            await git(bare, ['worktree', 'add', '--quiet', '--no-track', '-b', branch, path, (await hasRef(published)) ? published : (startSha ?? base)]);
          }
          if (!existsSync(join(gitDir, 'HEAD'))) throw named('GitError', `git did not create the expected admin directory for task ${taskId}`);
          // recorded now, while the checkout is still exactly what git wrote
          tree = { path, gitDir, bare, dotGit: await readFile(join(path, '.git'), 'utf8') };
          await writeFile(stateFile(taskId), JSON.stringify({ gitDir, dotGit: tree.dotGit, path }));
        }
        return { path, baseSha: (await git(tree, ['merge-base', 'HEAD', base])).trim(), headSha: await head(tree) };
      });
    },

    async authors(path, baseSha, headSha) {
      assertSha(baseSha);
      assertSha(headSha);
      const names = (await git(await open(path), ['log', '--no-merges', '--format=%an <%ae>', `${baseSha}..${headSha}`])).split(/\r?\n/);
      // what goes into a commit trailer: one line, one address
      return [...new Set(names.filter((name) => /^[^<>@]+ <[^<>\s]+@[^<>\s]+>$/.test(name) && !name.endsWith(`<${identity.email}>`)))];
    },

    async commitAll(path, message) {
      const tree = await open(path);
      const nested = await dropNestedRepos(tree);
      if (nested.length) throw tampered(nested);
      const inMerge = merging(tree);
      // Preserve unmerged index entries for retry, then verify the final index including newly added files.
      if (inMerge) await checkMergeMarkers(tree);
      await git(tree, ['add', '-A']);
      if (inMerge) await checkMergeMarkers(tree, true);
      // A valid resolution can keep our entire tree. The merge still needs to record the other parent.
      if (!inMerge && await succeeds(tree, ['diff', '--cached', '--quiet'])) return null;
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

    async revisionPatch(path, previousSha, headSha) {
      assertSha(previousSha);
      assertSha(headSha);
      const tree = await open(path);
      // Never diff against a mutable ref. After a force push, shallow fetch or
      // cleanup, the prior review may not apply. Fall back to full review.
      if (previousSha === headSha || !(await succeeds(tree, ['merge-base', '--is-ancestor', previousSha, headSha]))) return undefined;
      const result = await gitRaw(tree, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '-M', previousSha, headSha, '--']);
      return result.code === 0 && !result.stopped ? result.stdout : undefined;
    },

    async fixReference(taskId, baseSha, headSha) {
      assertSegment('task id', taskId);
      assertSha(baseSha);
      assertSha(headSha);
      const tree = await load(taskId);
      if (!tree || !existsSync(tree.path) || !existsSync(join(tree.gitDir, 'HEAD'))) {
        throw named('InvalidInputError', 'The source task has no local workspace to read.');
      }
      // Even a damaged source stays as found. Preparing or repairing it here could discard the operator's edits.
      if (!(await matchesFile(join(tree.path, '.git'), tree.dotGit)) || !(await matchesFile(join(tree.bare, 'config'), await readFile(`${tree.bare}.config`, 'utf8')))) {
        throw named('WorktreeTamperedError', 'The source workspace has unexpected Git metadata. Check the source task first.');
      }
      const checkHead = async () => {
        if ((await head(tree)) !== headSha) throw named('InvalidInputError', 'The source task moved to a different commit. Refresh it before transferring fixes.');
      };
      await checkHead();
      if (await git(tree, ['ls-files', '--others', '--exclude-standard', '-z'])) {
        throw named('InvalidInputError', 'The source task has untracked files that would be left out. Resolve them before transferring fixes.');
      }
      // One endpoint compares the base to the working files, including both staged and unstaged edits.
      const patch = await git(tree, ['--no-optional-locks', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--no-renames', baseSha, '--']);
      await checkHead();
      return patch;
    },

    async setupChanges(path, baseSha) {
      assertSha(baseSha);
      const tree = await open(path);
      const [changed, untracked] = await Promise.all([
        // against the commit the checkout left the base branch at: an older setup of the base branch is still the base branch's
        git(tree, ['diff', '--name-only', '-z', '--no-renames', '--merge-base', baseSha, '--', ...AGENT_SETUP]),
        // without the ignore rules: a settings file git ignores is loaded all the same
        git(tree, ['ls-files', '--others', '-z', '--', ...AGENT_SETUP]),
      ]);
      return [...new Set(`${changed}${untracked}`.split('\0').filter(Boolean))];
    },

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

    async mergeBase(path, baseRef, repair) {
      assertRef('base ref', baseRef);
      const tree = await open(path);
      if (repair) {
        const tip = await baseTip(tree, baseRef);
        if (merging(tree)) return { ...await resumeMerge(tree, tip, { ...repair, baseRef }), resumed: true };
        if (await head(tree) !== repair.headSha || !(await movable(tree, repair.branch))) {
          throw named('GitError', 'The branch or its working files changed before repair. The workspace was left unchanged.');
        }
        return mergeInto(tree, tip, repair.approved);
      }
      // Detached contributor checkouts are rebuilt from the inspected commit.
      await gitRaw(tree, ['merge', '--abort']);
      await git(tree, ['reset', '--quiet', '--hard', 'HEAD']);
      return mergeInto(tree, await baseTip(tree, baseRef));
    },

    async refreshForCi(path, input, approved) {
      const candidate = await advancedBase(path, input);
      if (!candidate) return null;
      const { tree, tip } = candidate;
      const { branch, headSha } = input;
      // Only the published head on this branch can receive an opportunistic update. Never reset pending work.
      const remote = await gitRaw(tree, ['show-ref', '--verify', '--hash', `refs/remotes/origin/${branch}`]);
      if (remote.code !== 0 || remote.stdout.trim() !== headSha) return null;
      if (merging(tree)) return resumeMerge(tree, tip, input);
      if (!(await movable(tree, branch))) return null;
      return mergeInto(tree, tip, approved);
    },

    async mergeConflictingBase(path, input, approved) {
      const candidate = await advancedBase(path, input);
      if (!candidate) return null;
      const { tree, tip } = candidate;
      const { branch, headSha, baseRef } = input;
      // Git previews the pinned commits without changing the worktree, index or refs. Older Git
      // versions reject --write-tree with a usage error. Leave those to the normal PR checks.
      const interrupted = merging(tree);
      if (!interrupted && !(await preview(tree, headSha, tip))?.length) return null;
      return locked(tree.bare, async () => {
        // The local correction may be ahead of its published branch or still unpublished.
        const remote = await gitRaw(tree, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`]);
        if (remote.code === 0) {
          const published = remote.stdout.trim();
          if (published !== headSha && !(await succeeds(tree, ['merge-base', '--is-ancestor', published, headSha]))) return null;
        } else if (remote.code !== 1) return null;
        if (interrupted) return resumeMerge(tree, await baseTip(tree, baseRef), input);
        if (!(await movable(tree, branch)) || (await head(tree)) !== headSha || (await baseTip(tree, baseRef)) !== tip) return null;
        return mergeInto(tree, tip, approved);
      });
    },

    async remove(taskId) {
      assertSegment('task id', taskId);
      const tree = await load(taskId);
      await discard(taskId);
      if (tree && existsSync(join(tree.bare, 'HEAD'))) await git(tree.bare, ['worktree', 'prune']);
    },

    capabilities,

    freeDiskBytes: async (locations) => (await places(locations)).reduce<number | null>((most, place) => (place.free !== null && place.free > (most ?? -1) ? place.free : most), null),

    async worktreeFreeBytes(taskId) {
      assertSegment('task id', taskId);
      const tree = await load(taskId);
      return tree ? freeBytes(tree.path) : null;
    },

    async reclaim(taskId) {
      assertSegment('task id', taskId);
      // -X: only what git ignores. Untracked work that is not ignored stays, and so does everything committed.
      const tree = await load(taskId);
      if (tree) await git(await open(tree.path), ['clean', '-ffdqX']);
    },
  };
}
