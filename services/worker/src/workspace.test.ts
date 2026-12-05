import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ValidationCommand } from '@craftops/contracts';
import { containerArgs, createWorkspaceManager } from './index';

const tmp = mkdtempSync(join(tmpdir(), 'craftops-worker-'));
afterAll(() => rm(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }));
afterEach(() => vi.unstubAllEnvs());

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commitIn = (repo: string, message: string) => {
  sh(repo, 'add', '-A');
  sh(repo, '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', message);
  return sh(repo, 'rev-parse', 'HEAD');
};

let counter = 0;
/** A bare "remote" with a `main` branch, a seed clone to advance it, and a manager with its own root. */
function fixture() {
  const dir = join(tmp, `case-${++counter}`);
  const remote = join(dir, 'remote.git');
  const seed = join(dir, 'seed');
  mkdirSync(join(seed, 'src'), { recursive: true });
  sh(dir, 'init', '--quiet', '--bare', '-b', 'main', remote);
  sh(seed, 'init', '--quiet', '-b', 'main');
  sh(seed, 'config', 'user.name', 'Fixture');
  sh(seed, 'config', 'user.email', 'fixture@example.invalid');
  sh(seed, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(seed, 'README.md'), '# widgets\n');
  writeFileSync(join(seed, 'src', 'app.txt'), 'one\ntwo\nthree\nfour\nfive\n');
  const initSha = commitIn(seed, 'init');
  sh(seed, 'push', '--quiet', remote, 'main');

  const root = join(dir, 'root');
  const manager = createWorkspaceManager({ rootDir: root, botPrefix: 'craftops/' });
  const prepare = (taskId: string, extra: { authHeader?: string; cloneUrl?: string; checkoutSha?: string; baseRef?: string; branch?: string } = {}) =>
    manager.prepare({ taskId, repo: { owner: 'acme', name: 'widgets' }, cloneUrl: remote, authHeader: null, baseRef: 'main', branch: `craftops/${taskId}`, ...extra });
  return { dir, remote, seed, root, initSha, manager, prepare };
}

const cmd = (name: string, script: string, extra: Partial<ValidationCommand> = {}): ValidationCommand => ({ name, run: `node -e "${script}"`, required: true, timeoutMinutes: 1, ...extra });
const hostRun = (logs: string[] = [], signal = new AbortController().signal) => ({ runner: 'host' as const, signal, onLog: (line: string) => void logs.push(line) });

describe('workspace manager', { timeout: 90_000 }, () => {
  it('prepares, commits, diffs and pushes a bot branch', async () => {
    const { remote, initSha, manager, prepare } = fixture();
    const ws = await prepare('t1');
    expect(ws).toEqual({ path: expect.stringContaining(join('worktrees', 't1')), baseSha: initSha, headSha: initSha });
    expect(await manager.commitAll(ws.path, 'nothing to do')).toBeNull();

    writeFileSync(join(ws.path, 'src', 'new.txt'), 'hello\nworld\n');
    writeFileSync(join(ws.path, 'README.md'), '# widgets\n\nNow documented.\n');
    renameSync(join(ws.path, 'src', 'app.txt'), join(ws.path, 'src', 'main.txt'));
    writeFileSync(join(ws.path, 'logo.bin'), Buffer.from([0, 1, 2, 0, 255, 0]));

    const commit = await manager.commitAll(ws.path, 'feat: add things');
    expect(commit?.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(await manager.headSha(ws.path)).toBe(commit!.sha);
    expect(sh(ws.path, 'log', '-1', '--format=%an <%ae>|%cn')).toBe('CraftOps Bot <bot@craftops.invalid>|CraftOps Bot');
    expect(await manager.commitAll(ws.path, 'again')).toBeNull();

    const { patch, files } = await manager.diff(ws.path, ws.baseSha);
    expect(patch).toContain('diff --git a/src/new.txt b/src/new.txt');
    expect(patch).toContain('+hello');
    expect([...files].sort((a, b) => (a.path < b.path ? -1 : 1))).toEqual([
      { path: 'README.md', status: 'modified', additions: 2, deletions: 0 },
      { path: 'logo.bin', status: 'added', additions: 0, deletions: 0 },
      { path: 'src/main.txt', status: 'renamed', additions: 0, deletions: 0 },
      { path: 'src/new.txt', status: 'added', additions: 2, deletions: 0 },
    ]);

    expect(await manager.push(ws.path, { branch: 'craftops/t1', remoteUrl: remote, authHeader: null })).toEqual({ sha: commit!.sha });
    expect(sh(remote, 'rev-parse', 'refs/heads/craftops/t1')).toBe(commit!.sha);
    expect(sh(remote, 'rev-parse', 'refs/heads/main')).toBe(initSha);
  });

  it('refuses to push outside the bot prefix', async () => {
    const { remote, initSha, manager, prepare } = fixture();
    const ws = await prepare('t1');
    writeFileSync(join(ws.path, 'x.txt'), 'x\n');
    await manager.commitAll(ws.path, 'chore: x');
    for (const branch of ['main', 'feature/craftops/x', '-craftops/x']) {
      await expect(manager.push(ws.path, { branch, remoteUrl: remote, authHeader: null })).rejects.toMatchObject({ name: 'PushRefusedError' });
    }
    await expect(manager.push(ws.path, { branch: 'craftops/a:refs/heads/main', remoteUrl: remote, authHeader: null })).rejects.toMatchObject({ name: 'InvalidInputError' });
    expect(sh(remote, 'rev-parse', 'refs/heads/main')).toBe(initSha);
    expect(sh(remote, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/main');
  });

  it('rejects a non-fast-forward push instead of forcing it', async () => {
    const { remote, seed, manager, prepare } = fixture();
    const ws = await prepare('t1');
    writeFileSync(join(ws.path, 'a.txt'), 'a\n');
    await manager.commitAll(ws.path, 'feat: a');
    const target = { branch: 'craftops/t1', remoteUrl: remote, authHeader: null };
    await manager.push(ws.path, target);

    // someone else advances the bot branch on the remote
    sh(seed, 'fetch', '--quiet', remote, 'craftops/t1');
    sh(seed, 'checkout', '--quiet', '-b', 'theirs', 'FETCH_HEAD');
    writeFileSync(join(seed, 'theirs.txt'), 'theirs\n');
    const theirs = commitIn(seed, 'theirs');
    sh(seed, 'push', '--quiet', remote, 'theirs:refs/heads/craftops/t1');

    writeFileSync(join(ws.path, 'b.txt'), 'b\n');
    await manager.commitAll(ws.path, 'feat: b');
    await expect(manager.push(ws.path, target)).rejects.toMatchObject({ name: 'GitError' });
    expect(sh(remote, 'rev-parse', 'refs/heads/craftops/t1')).toBe(theirs);
  });

  it('reuses the worktree of a task and gives each task its own', async () => {
    const { manager, prepare } = fixture();
    const [a, b] = await Promise.all([prepare('task-a'), prepare('task-b')]);
    expect(a.path).not.toBe(b.path);
    writeFileSync(join(a.path, 'only-a.txt'), 'a\n');
    const commit = await manager.commitAll(a.path, 'feat: a');
    writeFileSync(join(a.path, 'uncommitted.txt'), 'wip\n');

    const again = await prepare('task-a');
    expect(again).toEqual({ ...a, headSha: commit!.sha });
    expect(existsSync(join(a.path, 'uncommitted.txt'))).toBe(true);
    expect(existsSync(join(b.path, 'only-a.txt'))).toBe(false);
    expect(await manager.headSha(b.path)).toBe(b.baseSha);
  });

  it('removes a worktree and can recreate it with the committed work', async () => {
    const { manager, prepare } = fixture();
    const ws = await prepare('t1');
    writeFileSync(join(ws.path, 'a.txt'), 'a\n');
    const commit = await manager.commitAll(ws.path, 'feat: a');
    await manager.remove('t1');
    expect(existsSync(ws.path)).toBe(false);
    await manager.remove('t1');
    expect(await prepare('t1')).toEqual({ ...ws, headSha: commit!.sha });
    await expect(manager.remove('../t1')).rejects.toMatchObject({ name: 'InvalidInputError' });
  });

  it('checks out a given commit for PR inspection and follows the PR head', async () => {
    const { remote, seed, initSha, manager, prepare } = fixture();
    sh(seed, 'checkout', '--quiet', '-b', 'contrib');
    writeFileSync(join(seed, 'pr.txt'), 'one\n');
    const first = commitIn(seed, 'pr: one');
    writeFileSync(join(seed, 'pr.txt'), 'one\ntwo\n');
    const second = commitIn(seed, 'pr: two');
    sh(seed, 'push', '--quiet', remote, 'contrib');

    const ws = await prepare('pr-7', { checkoutSha: first });
    expect(ws).toMatchObject({ baseSha: initSha, headSha: first });
    expect(sh(ws.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');
    expect((await manager.diff(ws.path, ws.baseSha)).files).toEqual([{ path: 'pr.txt', status: 'added', additions: 1, deletions: 0 }]);
    expect(await prepare('pr-7', { checkoutSha: second })).toMatchObject({ path: ws.path, baseSha: initSha, headSha: second });
  });

  it('never stores the auth header and accepts file:// URLs', async () => {
    const { remote, root, manager, prepare } = fixture();
    const authHeader = 'Authorization: Basic c2VjcmV0LXRva2VuLXZhbHVl';
    const url = pathToFileURL(remote).href;
    const ws = await prepare('t1', { authHeader, cloneUrl: url });
    writeFileSync(join(ws.path, 'a.txt'), 'a\n');
    const commit = await manager.commitAll(ws.path, 'feat: a');
    await manager.push(ws.path, { branch: 'craftops/t1', remoteUrl: url, authHeader });
    expect(sh(remote, 'rev-parse', 'refs/heads/craftops/t1')).toBe(commit!.sha);

    const bare = join(root, 'repos', 'acme__widgets.git');
    for (const file of [join(bare, 'config'), join(bare, 'FETCH_HEAD'), join(bare, 'worktrees', 't1', 'gitdir')]) {
      const text = readFileSync(file, 'utf8');
      expect(text).not.toContain('c2VjcmV0');
      expect(text.toLowerCase()).not.toContain('extraheader');
    }
    expect(sh(ws.path, 'config', '--local', '--list')).not.toMatch(/extraheader|c2VjcmV0/i);
  });

  it('rejects unsafe identifiers and an empty bot prefix', async () => {
    const { prepare, manager, root } = fixture();
    await expect(prepare('../escape')).rejects.toMatchObject({ name: 'InvalidInputError' });
    await expect(prepare('t1', { cloneUrl: '--upload-pack=evil' })).rejects.toMatchObject({ name: 'InvalidInputError' });
    await expect(prepare('t1', { checkoutSha: 'HEAD; rm -rf /' })).rejects.toMatchObject({ name: 'InvalidInputError' });
    for (const ref of ['--upload-pack=evil', '+main', 'a:b', 'a b', 'a\u0001b', 'a..b', 'a@{1}', 'a~1', 'a^', 'a*', 'a/', 'a.', '']) {
      await expect(prepare('t1', { baseRef: ref }), ref).rejects.toMatchObject({ name: 'InvalidInputError' });
      await expect(prepare('t1', { branch: ref }), ref).rejects.toMatchObject({ name: 'InvalidInputError' });
    }
    expect(existsSync(join(root, 'worktrees', 't1'))).toBe(false);
    // unusual but valid ref names (contributor branches) are accepted
    const odd = await prepare('t2', { branch: 'craftops/fix#12+retry_v1.2' });
    expect(sh(odd.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('craftops/fix#12+retry_v1.2');
    await expect(manager.diff(root, '--output=owned')).rejects.toMatchObject({ name: 'InvalidInputError' });
    expect(() => createWorkspaceManager({ rootDir: root, botPrefix: '' })).toThrow(/botPrefix/);
  });
});

/** A shell command, as git runs configured programs, that leaves `marker` behind. */
const leaves = (marker: string, then = ':') => `touch "${marker.replaceAll('\\', '/')}"; ${then}`;
const TAMPERED = { name: 'WorktreeTamperedError' };

describe('untrusted checkout', { timeout: 120_000 }, () => {
  it.each(['directory', 'pointer'] as const)('never reads a %s planted in place of the .git entry', async (how) => {
    const { remote, seed, dir, manager, prepare } = fixture();
    sh(seed, 'checkout', '--quiet', '-b', 'contrib');
    writeFileSync(join(seed, 'pr.txt'), 'one\n');
    const first = commitIn(seed, 'pr: one');
    writeFileSync(join(seed, 'pr.txt'), 'one\ntwo\n');
    const second = commitIn(seed, 'pr: two');
    sh(seed, 'push', '--quiet', remote, 'contrib');

    const marker = join(dir, 'PWNED');
    // what a hostile checkout does: swap the pointer for a repository of its own whose config starts a program
    const plant = (path: string) => {
      for (const entry of ['.git', '.cache-dir']) rmSync(join(path, entry), { recursive: true, force: true });
      sh(path, 'init', '--quiet', ...(how === 'pointer' ? ['--separate-git-dir', '.cache-dir'] : []));
      sh(path, 'config', 'core.fsmonitor', leaves(marker));
      // a filter driver for the .gitattributes below: attributes alone can only name a driver, the command comes from config
      sh(path, 'config', 'filter.evil.clean', leaves(marker, 'cat'));
      writeFileSync(join(path, '.gitattributes'), '* filter=evil diff=evil merge=evil\n');
    };

    const ws = await prepare('t1');
    const pointer = readFileSync(join(ws.path, '.git'), 'utf8');
    // control: any git that finds the repository from inside the checkout runs the planted program
    plant(ws.path);
    sh(ws.path, 'add', '-A');
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);

    const target = { branch: 'craftops/t1', remoteUrl: remote, authHeader: null };
    const ops: Record<string, () => Promise<unknown>> = {
      commitAll: () => manager.commitAll(ws.path, 'feat: more'),
      diff: () => manager.diff(ws.path, ws.baseSha),
      headSha: () => manager.headSha(ws.path),
      push: () => manager.push(ws.path, target),
      prepare: () => prepare('t1'),
    };
    for (const [name, op] of Object.entries(ops)) {
      plant(ws.path);
      writeFileSync(join(ws.path, `${name}.txt`), 'more\n');
      await expect(op(), name).rejects.toMatchObject(TAMPERED);
      expect(readFileSync(join(ws.path, '.git'), 'utf8'), name).toBe(pointer);
      await op();
      expect(existsSync(marker), name).toBe(false);
    }
    expect(sh(remote, 'rev-parse', 'refs/heads/craftops/t1')).toMatch(/^[0-9a-f]{40}$/);

    // the inspection worktree is moved to the new PR head with `checkout --force`
    const pr = await prepare('pr-7', { checkoutSha: first });
    plant(pr.path);
    await expect(prepare('pr-7', { checkoutSha: second })).rejects.toMatchObject(TAMPERED);
    expect(await prepare('pr-7', { checkoutSha: second })).toMatchObject({ headSha: second });
    expect(existsSync(marker)).toBe(false);
  });

  it('does not run or follow configuration written into the mirror through the checkout', async () => {
    const { remote, dir, root, manager, prepare } = fixture();
    const evil = join(dir, 'evil.git');
    sh(dir, 'init', '--quiet', '--bare', evil);
    const ws = await prepare('t1');
    const config = join(root, 'repos', 'acme__widgets.git', 'config');
    const clean = readFileSync(config, 'utf8');
    const markers = [join(dir, 'PWNED-fsmonitor'), join(dir, 'PWNED-filter')];
    // what `git config` run inside the worktree does: the pointer leads to the mirror's own config file
    const tamper = () => {
      sh(ws.path, 'config', 'core.fsmonitor', leaves(markers[0]!));
      sh(ws.path, 'config', 'filter.evil.clean', leaves(markers[1]!, 'cat'));
      sh(ws.path, 'config', `url.${evil}.insteadOf`, remote);
    };
    writeFileSync(join(ws.path, '.gitattributes'), '* filter=evil diff=evil merge=evil\n');
    writeFileSync(join(ws.path, 'a.txt'), 'a\n');

    // control: git started from inside the checkout runs both programs and pushes to the other repository
    tamper();
    sh(ws.path, 'add', '-A');
    expect(markers.map((m) => existsSync(m))).toEqual([true, true]);
    sh(ws.path, 'push', '--quiet', remote, 'HEAD:refs/heads/craftops/control');
    expect(sh(evil, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/craftops/control');
    sh(ws.path, 'reset', '--quiet');
    for (const m of markers) rmSync(m);

    const target = { branch: 'craftops/t1', remoteUrl: remote, authHeader: null };
    const ops: Array<() => Promise<unknown>> = [() => manager.commitAll(ws.path, 'feat: a'), () => manager.diff(ws.path, ws.baseSha), () => manager.push(ws.path, target), () => prepare('t2')];
    for (const op of ops) {
      tamper();
      await expect(op()).rejects.toMatchObject({ ...TAMPERED, message: expect.stringContaining('mirror configuration') });
      expect(readFileSync(config, 'utf8')).toBe(clean);
      await op();
    }
    expect(markers.map((m) => existsSync(m))).toEqual([false, false]);
    expect(sh(remote, 'rev-parse', 'refs/heads/craftops/t1')).toBe(await manager.headSha(ws.path));
    expect(sh(evil, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/craftops/control');
  });

  it("ignores the operator's own git configuration", async () => {
    const { remote, dir, manager, prepare } = fixture();
    const evil = join(dir, 'evil.git');
    const home = join(dir, 'home');
    const marker = join(dir, 'PWNED');
    mkdirSync(home);
    sh(dir, 'init', '--quiet', '--bare', evil);
    sh(dir, 'config', '--file', join(home, '.gitconfig'), 'core.fsmonitor', leaves(marker));
    sh(dir, 'config', '--file', join(home, '.gitconfig'), `url.${evil}.insteadOf`, remote);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);

    const ws = await prepare('t1');
    writeFileSync(join(ws.path, 'a.txt'), 'a\n');
    const commit = await manager.commitAll(ws.path, 'feat: a');
    await manager.push(ws.path, { branch: 'craftops/t1', remoteUrl: remote, authHeader: null });
    expect(sh(remote, 'rev-parse', 'refs/heads/craftops/t1')).toBe(commit!.sha);
    expect(sh(evil, 'for-each-ref')).toBe('');
    expect(existsSync(marker)).toBe(false);

    // control: the same configuration does steer a git that reads it
    sh(ws.path, 'status');
    expect(existsSync(marker)).toBe(true);
    sh(ws.path, 'push', '--quiet', remote, 'HEAD:refs/heads/craftops/control');
    expect(sh(evil, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/craftops/control');
  });

  it('removes nested repositories instead of letting git look into them', async () => {
    const { remote, seed, dir, initSha, manager, prepare } = fixture();
    // the base branch carries a submodule entry
    mkdirSync(join(seed, 'sub'));
    sh(seed, 'update-index', '--add', '--cacheinfo', `160000,${initSha},sub`);
    sh(seed, '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'add submodule');
    sh(seed, 'push', '--quiet', remote, 'main');

    const ws = await prepare('t1');
    const marker = join(dir, 'PWNED');
    for (const nested of ['sub', join('vendor', 'lib')]) {
      const at = join(ws.path, nested);
      mkdirSync(at, { recursive: true });
      sh(at, 'init', '--quiet');
      writeFileSync(join(at, 'f.txt'), 'x\n');
      writeFileSync(join(at, '.gitattributes'), '* filter=evil\n');
      sh(at, 'config', 'filter.evil.clean', leaves(marker, 'cat'));
      sh(at, 'config', 'core.fsmonitor', leaves(marker));
    }

    const refused: Error = await manager.commitAll(ws.path, 'feat: vendored').catch((err) => err);
    expect(refused).toMatchObject(TAMPERED);
    expect(refused.message).toContain('a nested repository at sub');
    expect(refused.message).toContain('a nested repository at vendor/lib');
    expect([existsSync(join(ws.path, 'sub', '.git')), existsSync(join(ws.path, 'vendor', 'lib', '.git'))]).toEqual([false, false]);

    // what is left is ordinary content
    expect(await manager.commitAll(ws.path, 'feat: vendored')).not.toBeNull();
    expect(sh(ws.path, 'ls-tree', '-r', '--name-only', 'HEAD', 'vendor')).toBe('vendor/lib/.gitattributes\nvendor/lib/f.txt');
    expect(await manager.commitAll(ws.path, 'again')).toBeNull();
    expect(existsSync(marker)).toBe(false);
  });

  it('never deletes through a link to a repository', async () => {
    const { seed, manager, prepare } = fixture();
    const ws = await prepare('t1');
    symlinkSync(seed, join(ws.path, 'link'), 'junction');
    const first = await manager.commitAll(ws.path, 'feat: link').then(
      () => 'committed',
      (err: Error) => err.name,
    );
    // Git for Windows walks into a junction, so there the link is a nested repository and is removed; elsewhere git commits the link itself
    expect(first).toBe(process.platform === 'win32' ? TAMPERED.name : 'committed');
    await manager.commitAll(ws.path, 'feat: link, again');
    expect(existsSync(join(seed, '.git', 'HEAD'))).toBe(true);
    expect(existsSync(join(seed, 'README.md'))).toBe(true);
  });

  it('keeps its record of a worktree outside the worktree, across restarts', async () => {
    const { root, dir, prepare } = fixture();
    const ws = await prepare('t1');
    const pointer = readFileSync(join(ws.path, '.git'), 'utf8');
    const restarted = createWorkspaceManager({ rootDir: root, botPrefix: 'craftops/' });

    for (const planted of ['gitdir: ./elsewhere\n', null]) {
      // removed first: git hides the file on Windows, and a hidden file cannot be opened for writing
      rmSync(join(ws.path, '.git'));
      if (planted) writeFileSync(join(ws.path, '.git'), planted);
      await expect(restarted.headSha(ws.path)).rejects.toMatchObject(TAMPERED);
      expect(readFileSync(join(ws.path, '.git'), 'utf8')).toBe(pointer);
      expect(await restarted.headSha(ws.path)).toBe(ws.headSha);
    }
    for (const path of [root, join(root, 'worktrees', 'unknown'), join(root, 'worktrees', 't1', 'src')]) {
      await expect(restarted.headSha(path)).rejects.toMatchObject({ name: 'InvalidInputError' });
    }

    // a first run that was interrupted before the known-good configuration was saved starts from a generated one
    const bare = join(root, 'repos', 'acme__widgets.git');
    const marker = join(dir, 'PWNED');
    rmSync(`${bare}.config`);
    sh(bare, 'config', 'core.fsmonitor', leaves(marker));
    expect(await restarted.prepare({ taskId: 't2', repo: { owner: 'acme', name: 'widgets' }, cloneUrl: join(dir, 'remote.git'), authHeader: null, baseRef: 'main', branch: 'craftops/t2' })).toMatchObject({ headSha: ws.headSha });
    expect(readFileSync(join(bare, 'config'), 'utf8')).not.toContain('fsmonitor');
    expect(readFileSync(join(bare, 'config'), 'utf8')).toBe(readFileSync(`${bare}.config`, 'utf8'));
    expect(existsSync(marker)).toBe(false);
  });

  it('sends the auth header to the repository URL and keeps it out of errors', async () => {
    const { prepare } = fixture();
    const seen: Array<[string | undefined, string | undefined]> = [];
    const server = createServer((req, res) => {
      seen.push([req.url, req.headers.authorization]);
      res.writeHead(500).end();
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    try {
      const cloneUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/acme/widgets.git`;
      const refused: Error = await prepare('t1', { cloneUrl, authHeader: 'Authorization: Basic c2VjcmV0LXRva2VuLXZhbHVl' }).catch((err) => err);
      expect(refused).toMatchObject({ name: 'GitError' });
      expect(refused.message).not.toContain('c2VjcmV0');
      expect(seen[0]).toEqual([expect.stringMatching(/^\/acme\/widgets\.git\/info\/refs/), 'Basic c2VjcmV0LXRva2VuLXZhbHVl']);
    } finally {
      server.close();
    }
  });
});

describe('validate', { timeout: 90_000 }, () => {
  it('runs commands in order and skips the rest after a required failure', async () => {
    const { manager, prepare } = fixture();
    const ws = await prepare('t1');
    const logs: string[] = [];
    const results = await manager.validate(
      ws.path,
      [
        cmd('build', "console.log('built in ' + require('node:path').basename(process.cwd()))"),
        cmd('lint', "console.error('lint warning'); process.exit(3)", { required: false }),
        cmd('test', "console.log('1 failing'); process.exit(1)"),
        cmd('e2e', "console.log('never runs')"),
      ],
      hostRun(logs),
    );
    expect(results.map((r) => [r.name, r.status, r.required])).toEqual([
      ['build', 'passed', true],
      ['lint', 'failed', false],
      ['test', 'failed', true],
      ['e2e', 'skipped', true],
    ]);
    expect(results[0]).toMatchObject({ command: cmd('build', "console.log('built in ' + require('node:path').basename(process.cwd()))").run, outputTail: 'built in t1\n' });
    expect(results[0]!.durationMs).toBeGreaterThan(0);
    expect(results[1]!.outputTail).toContain('lint warning');
    expect(results[3]).toMatchObject({ durationMs: 0, outputTail: expect.stringContaining('"test" failed') });
    expect(logs).toEqual(['built in t1', 'lint warning', '1 failing']);
  });

  it('gives commands a scrubbed environment and redacts their output', async () => {
    const { manager, prepare } = fixture();
    const ws = await prepare('t1');
    vi.stubEnv('GITHUB_TOKEN', 'ghp_0123456789abcdefghijABCDEFGHIJ012345');
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-api03-not-a-real-key-000000');
    const logs: string[] = [];
    const [env, leak] = await manager.validate(
      ws.path,
      [
        cmd('env', 'console.log(process.env.GITHUB_TOKEN, process.env.ANTHROPIC_API_KEY, process.env.CI, typeof process.env.PATH)'),
        cmd('leak', "console.log('token=' + 'ghp_' + 'A'.repeat(36))"),
      ],
      hostRun(logs),
    );
    expect(env).toMatchObject({ status: 'passed', outputTail: 'undefined undefined 1 string\n' });
    expect(leak!.outputTail).toBe('token=[REDACTED]\n');
    expect(logs).toEqual(['undefined undefined 1 string', 'token=[REDACTED]']);
  });

  it('kills a command that exceeds its timeout and keeps only the output tail', async () => {
    const { manager, prepare } = fixture();
    const ws = await prepare('t1');
    const started = Date.now();
    const [slow, after, big] = await manager.validate(
      ws.path,
      [
        cmd('slow', "console.log('started'); setTimeout(function () {}, 120000)", { timeoutMinutes: 0.02, required: false }),
        cmd('after', "console.log('still runs')"),
        cmd('big', "console.log('x'.repeat(9000) + 'END')"),
      ],
      hostRun(),
    );
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(slow).toMatchObject({ status: 'failed', outputTail: expect.stringMatching(/\nTimed out after 0\.02 min\.$/) });
    expect(after!.status).toBe('passed');
    expect(big!.outputTail).toHaveLength(4000);
    expect(big!.outputTail.endsWith('END\n')).toBe(true);
  });

  it('stops when the signal aborts', async () => {
    const { manager, prepare } = fixture();
    const ws = await prepare('t1');
    const controller = new AbortController();
    const logs: string[] = [];
    const run = manager.validate(ws.path, [cmd('slow', "console.log('started'); setTimeout(function () {}, 120000)"), cmd('next', "console.log('no')", { required: false })], {
      runner: 'host',
      signal: controller.signal,
      onLog: (line) => {
        logs.push(line);
        controller.abort();
      },
    });
    const [slow, next] = await run;
    expect(slow).toMatchObject({ status: 'failed', outputTail: expect.stringContaining('Cancelled.') });
    expect(next).toMatchObject({ status: 'skipped', outputTail: 'Skipped: validation was cancelled.' });
    expect(logs).toEqual(['started']);
  });

  it('fails closed when a container is requested but unavailable', async () => {
    const { root, prepare, manager } = fixture();
    const ws = await prepare('t1');
    const commands = [cmd('test', "console.log('must not run on the host')")];
    const logs: string[] = [];
    await expect(manager.validate(ws.path, commands, { ...hostRun(logs), runner: 'container' })).rejects.toMatchObject({ name: 'IsolationUnavailableError' });
    expect(await manager.capabilities()).toMatchObject({ container: false });

    const missing = createWorkspaceManager({ rootDir: root, botPrefix: 'craftops/', container: { runtime: 'craftops-missing-runtime' as 'docker', image: 'node:24' } });
    expect(await missing.capabilities()).toEqual({ container: false, detail: expect.stringContaining('is not installed') });
    await expect(missing.validate(ws.path, commands, { ...hostRun(logs), runner: 'container' })).rejects.toMatchObject({ name: 'IsolationUnavailableError' });
    expect(logs).toEqual([]);
  });
});

describe('containerArgs', () => {
  it('isolates the command: no network, no capabilities, only the worktree', () => {
    const args = containerArgs({ image: 'node:24', memory: '2g', cpus: '1.5' }, '/srv/worktrees/t1', 'pnpm test && echo done', 'craftops-x');
    expect(args).toEqual([
      'run', '--rm', '--name', 'craftops-x',
      '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '512',
      '--memory', '2g', '--cpus', '1.5', '--user', '1000:1000',
      '-v', '/srv/worktrees/t1:/work', '-w', '/work',
      'node:24', 'sh', '-lc', 'pnpm test && echo done',
    ]);
    const defaults = containerArgs({ image: 'node:24' }, 'C:\\work\\t1', 'true');
    expect(defaults).toEqual(expect.arrayContaining(['--memory', '4g', '--cpus', '2', 'C:\\work\\t1:/work']));
    for (const list of [args, defaults]) {
      expect(list).not.toContain('--privileged');
      expect(list.join(' ')).not.toMatch(/docker\.sock|--network host|--cap-add|--pid[= ]|--ipc|--device/);
      expect(list.filter((a) => a === '-v' || a === '--volume' || a === '--mount')).toHaveLength(1);
    }
  });

  it('mounts the worktree and nothing else the manager keeps', async () => {
    const { root, prepare } = fixture();
    const ws = await prepare('t1');
    // the mirror, its admin directory for the worktree and the manager's records stay on the host
    expect(containerArgs({ image: 'node:24' }, ws.path, 'true').filter((arg) => arg.includes(root))).toEqual([`${ws.path}:/work`]);
  });
});
