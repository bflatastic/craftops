import { isAgentSetup } from '@craftops/contracts';
import type { ChangedFile, ValidationCommand, ValidationResult, WorkspacePort } from '@craftops/contracts';
import { fakeSha } from './github';

export type FakeFile = string | (Partial<ChangedFile> & { path: string; patch?: string });

export interface FakeWorkspaceTask {
  taskId: string;
  /** "owner/name" */
  repo: string;
  branch: string;
  baseSha: string;
  headSha: string;
  /** commits made through `commitAll` */
  commits: number;
  /** the worktree holds edits that are not committed yet */
  dirty: boolean;
  files: ChangedFile[];
  patch: string;
}

/** `onto`: the commit a push to someone else's branch had to build on */
export interface FakePush {
  taskId: string;
  branch: string;
  sha: string;
  remoteUrl: string;
  onto?: string;
}

export interface FakeWorkspace extends WorkspacePort {
  /** what the next commit of an edited worktree contains; null or nothing = the edits cancel out. Default: one new file per commit. */
  changes: (ctx: { taskId: string; repo: string; branch: string; commit: number }) => FakeFile[] | { files: ChangedFile[]; patch: string } | null;
  /** canned validation results; undefined = every command passes */
  validation: (ctx: { taskId: string; sha: string; runner: 'host' | 'container'; commands: ValidationCommand[] }) => ValidationResult[] | undefined;
  container: boolean;
  /** how long a validation takes (demo) */
  validationDelayMs: number;
  onPush: ((push: FakePush) => void) | null;
  readonly pushes: FakePush[];
  /** files the next `mergeBase` leaves with conflict markers; the merge is part of the next commit */
  conflicts: string[];
  readonly merges: Array<{ taskId: string; baseRef: string }>;
  readonly validations: Array<{ taskId: string; sha: string; runner: 'host' | 'container'; commands: string[] }>;
  readonly commitMessages: Array<{ taskId: string; sha: string; message: string }>;
  readonly removed: string[];
  /** what `freeDiskBytes` answers; null: unknown */
  diskFree: number | null;
  /** what it answers after a reclaim, when set */
  diskFreeAfterReclaim: number | null;
  readonly reclaimed: string[];
  /** current worktree of a task, mutable (move `headSha` to simulate an out-of-band commit) */
  task(taskId: string): FakeWorkspaceTask | undefined;
  /** start a task with existing work, as after a restart */
  seedTask(task: Omit<FakeWorkspaceTask, 'files' | 'patch' | 'commits' | 'dirty'> & { files: FakeFile[] | { files: ChangedFile[]; patch: string }; commits?: number }): void;
  /** something wrote files in the worktree at `path` (the fake adapters call this for runs that may write) */
  edit(path: string): void;
}

const patchFor = (path: string, note: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,1 +1,2 @@\n export {};\n+// ${note}\n`;

function toChanged(file: FakeFile, note: string): { file: ChangedFile; patch: string } {
  const { patch, ...rest } = typeof file === 'string' ? { path: file, patch: undefined } : file;
  const text = patch ?? patchFor(rest.path, note);
  const count = (sign: string) => text.split('\n').filter((l) => l.startsWith(sign) && !l.startsWith(sign.repeat(3))).length;
  return { file: { status: 'modified', additions: count('+'), deletions: count('-'), ...rest }, patch: text };
}

const PREFIX = 'fake-workspace/';

/** In-memory `WorkspacePort`: no git, no filesystem. Paths are opaque handles. */
export function createFakeWorkspace(): FakeWorkspace {
  const tasks = new Map<string, FakeWorkspaceTask>();
  const at = (path: string): FakeWorkspaceTask => {
    const task = tasks.get(path.slice(PREFIX.length));
    if (!task) throw new Error(`No workspace at ${path}`);
    return task;
  };
  const apply = (task: FakeWorkspaceTask, change: FakeFile[] | { files: ChangedFile[]; patch: string }, note: string) => {
    const changed = Array.isArray(change) ? change.map((f) => toChanged(f, note)) : change.files.map((file, i) => ({ file, patch: i ? '' : change.patch }));
    for (const { file, patch } of changed) {
      task.files = [...task.files.filter((f) => f.path !== file.path), file];
      task.patch += patch;
    }
  };

  const ws: FakeWorkspace = {
    // matches the fake triage scope ("src/issue-<n>/", "src/feature-<n>/") for bot branches named after their task
    changes: ({ branch, commit }) => [`src/${/(?:issue|feature)-\d+/.exec(branch)?.[0] ?? branch.replace(/[^a-z0-9]+/gi, '-')}/change-${commit + 1}.ts`],
    validation: () => undefined,
    container: false,
    validationDelayMs: 0,
    onPush: null,
    pushes: [],
    conflicts: [],
    merges: [],
    reclaimed: [],
    diskFree: null,
    diskFreeAfterReclaim: null,
    validations: [],
    commitMessages: [],
    removed: [],
    task: (taskId) => tasks.get(taskId),
    seedTask({ files, commits = 1, ...rest }) {
      const task: FakeWorkspaceTask = { ...rest, commits, dirty: false, files: [], patch: '' };
      apply(task, files, `seeded at ${rest.headSha.slice(0, 7)}`);
      tasks.set(rest.taskId, task);
    },
    edit: (path) => void (at(path).dirty = true),

    async prepare({ taskId, repo, baseRef, branch, checkoutSha, startSha }) {
      let task = tasks.get(taskId);
      if (!task) {
        const baseSha = fakeSha(`${repo.owner}/${repo.name}:${baseRef}`);
        // a branch that continues someone's pull request starts at their commit, with their change in it
        task = { taskId, repo: `${repo.owner}/${repo.name}`, branch, baseSha, headSha: startSha ?? baseSha, commits: 0, dirty: false, files: [], patch: '' };
        if (startSha) apply(task, [`src/${branch.replace(/[^a-z0-9]+/gi, '-')}/theirs.ts`], `theirs at ${startSha.slice(0, 7)}`);
        tasks.set(taskId, task);
      }
      // a forced checkout: whatever was lying in the worktree is gone
      if (checkoutSha) Object.assign(task, { headSha: checkoutSha, dirty: false });
      return { path: PREFIX + taskId, baseSha: task.baseSha, headSha: task.headSha };
    },
    async commitAll(path, message) {
      const task = at(path);
      // like git: a clean tree has nothing to commit
      if (!task.dirty) return null;
      task.dirty = false;
      const files = ws.changes({ taskId: task.taskId, repo: task.repo, branch: task.branch, commit: task.commits });
      if (!files || (Array.isArray(files) ? files : files.files).length === 0) return null;
      task.commits++;
      task.headSha = fakeSha(`${task.taskId}:${task.headSha}:${task.commits}`);
      apply(task, files, `commit ${task.commits}`);
      ws.commitMessages.push({ taskId: task.taskId, sha: task.headSha, message });
      return { sha: task.headSha };
    },
    async diff(path) {
      const task = at(path);
      return { patch: task.patch, files: structuredClone(task.files) };
    },
    headSha: async (path) => at(path).headSha,
    setupChanges: async (path) => at(path).files.map((file) => file.path).filter(isAgentSetup),
    authors: async (_path, baseSha, headSha) => (baseSha === headSha ? [] : ['Mika Example <mika@example.com>']),
    async validate(path, commands, { runner, signal, onLog }) {
      const task = at(path);
      if (runner === 'container' && !ws.container) throw new Error('No container runtime available');
      ws.validations.push({ taskId: task.taskId, sha: task.headSha, runner, commands: commands.map((c) => c.run) });
      const results = ws.validation({ taskId: task.taskId, sha: task.headSha, runner, commands }) ??
        commands.map((c) => ({ name: c.name, command: c.run, required: c.required, status: 'passed' as const, durationMs: 1200, outputTail: `${c.name}: ok` }));
      for (const result of results) {
        onLog(`$ ${result.command}`);
        if (ws.validationDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, ws.validationDelayMs / results.length).unref());
        if (signal.aborted) throw new Error('Validation was cancelled');
        onLog(`${result.name}: ${result.status}`);
      }
      return results;
    },
    async push(path, { branch, remoteUrl, onto }) {
      const task = at(path);
      const push = { taskId: task.taskId, branch, sha: task.headSha, remoteUrl, ...(onto !== undefined && { onto }) };
      ws.pushes.push(push);
      ws.onPush?.(push);
      return { sha: task.headSha };
    },
    async mergeBase(path, baseRef) {
      const task = at(path);
      ws.merges.push({ taskId: task.taskId, baseRef });
      task.dirty = true;
      return { baseSha: task.baseSha, conflicts: [...ws.conflicts] };
    },
    async remove(taskId) {
      ws.removed.push(taskId);
      tasks.delete(taskId);
    },
    freeDiskBytes: async () => ws.diskFree,
    async reclaim(taskId) {
      ws.reclaimed.push(taskId);
      ws.diskFree = ws.diskFreeAfterReclaim ?? ws.diskFree;
    },
    capabilities: async () => ({ container: ws.container, detail: ws.container ? 'Simulated container runtime' : 'No container runtime (simulated)' }),
  };
  return ws;
}
