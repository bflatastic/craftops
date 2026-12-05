import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_POLICY } from '@craftops/contracts';
import { createFakeAdapter, createFakeGitHub } from '@craftops/test-fixtures';
import { createWorkspaceManager } from '@craftops/worker';
import { createCore } from './index';
import { USER } from './testing';

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();

describe('end to end with real git', () => {
  it('pushes the reviewed commit to a bot branch on the remote, opens one draft PR and leaves the default branch alone', async () => {
    const root = mkdtempSync(join(tmpdir(), 'craftops-e2e-'));
    const posix = (path: string) => path.replaceAll('\\', '/');
    try {
      // the "remote": a bare repository with one commit on main
      const source = join(root, 'source');
      mkdirSync(source);
      git(source, 'init', '--quiet', '--initial-branch=main');
      writeFileSync(join(source, 'README.md'), '# app\n');
      git(source, 'add', '-A');
      git(source, 'commit', '--quiet', '-m', 'initial');
      const remote = posix(join(root, 'remote.git'));
      git(root, 'clone', '--quiet', '--bare', source, remote);
      const mainBefore = git(remote, 'rev-parse', 'refs/heads/main');

      const github = createFakeGitHub({ repos: [{ owner: 'acme', name: 'app', gitUrl: remote }] });
      const claude = createFakeAdapter('claude', {
        implement: {
          effect(req) {
            // what an agent does: edit files in its workspace, nothing else
            mkdirSync(join(req.cwd!, 'src', 'issue-1'), { recursive: true });
            writeFileSync(join(req.cwd!, 'src', 'issue-1', 'hello.txt'), 'hello from the agent\n');
          },
        },
      });
      const codex = createFakeAdapter('codex');
      const workspace = createWorkspaceManager({ rootDir: join(root, 'workspaces'), botPrefix: DEFAULT_POLICY.branches.botPrefix });
      const core = createCore({ dbPath: ':memory:', mode: 'live', version: '0.0.0-test', tickMs: 0, reconcileMs: 0, startPaused: false, ports: { github, adapters: { claude, codex }, workspace } });

      const [repo] = await core.syncRepos(USER);
      core.patchRepo(repo!.id, { enabled: true, mode: 'draft_pr' }, USER);
      // enabling pauses automation; a person starts it
      core.setPaused(false, null, USER);
      core.updatePolicy({ repoId: null, yaml: 'validation:\n  commands:\n    - { name: smoke, run: \'node -e "process.exit(0)"\' }\n' }, USER);
      github.addIssue('acme/app', { title: 'Say hello', labels: ['agent'] });
      for (let i = 0; i < 20 && core.snapshot().tasks[0]?.state !== 'waiting_ci'; i++) {
        await core.tick();
        await core.idle();
      }

      const detail = core.taskDetail(core.snapshot().tasks[0]!.id)!;
      const { task } = detail;
      const head = task.headSha!;
      expect(task).toMatchObject({ state: 'waiting_ci', branch: 'agent/issue-1-say-hello', reviewedSha: head, validatedSha: head, reviewVerdict: 'approve' });
      expect(detail.changedFiles).toEqual([{ path: 'src/issue-1/hello.txt', status: 'added', additions: 1, deletions: 0 }]);
      expect(detail.diff).toContain('+hello from the agent');
      expect(detail.checks).toEqual([expect.objectContaining({ name: 'smoke', status: 'passed', sha: head, source: 'local' })]);

      // on the remote: the bot branch is at the reviewed commit, main has not moved
      expect(git(remote, 'rev-parse', `refs/heads/${task.branch}`)).toBe(head);
      expect(git(remote, 'rev-parse', 'refs/heads/main')).toBe(mainBefore);
      expect(git(remote, 'show', `${head}:src/issue-1/hello.txt`)).toBe('hello from the agent');
      expect(git(remote, 'merge-base', head, 'refs/heads/main')).toBe(mainBefore);
      expect(git(remote, 'for-each-ref', '--format=%(refname)').split('\n').sort()).toEqual([`refs/heads/${task.branch}`, 'refs/heads/main']);
      expect(git(remote, 'log', '-1', '--format=%s', head)).toBe('feat: Implement the requested change (#1)');

      const publications = github.publications();
      expect(publications).toHaveLength(1);
      expect(publications[0]).toMatchObject({ method: 'createDraftPr', args: [expect.anything(), { head: task.branch, base: 'main' }] });
      // the reviewer was pointed at the real worktree, read-only
      expect(codex.calls[0]).toMatchObject({ role: 'review', readOnly: true });
      expect(codex.calls[0]!.prompt).toContain('+hello from the agent');
      await core.stop();
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }, 120_000);
});
