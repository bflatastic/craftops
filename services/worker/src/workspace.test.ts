import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ValidationCommand } from '@craftops/contracts';
import { containerArgs, createWorkspaceManager } from './index';

const tmp = mkdtempSync(join(tmpdir(), 'craftops-worker-'));
afterAll(() => rm(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }));
afterEach(() => vi.unstubAllEnvs());

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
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
  return { remote, seed, root, initSha, manager, prepare };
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
});
