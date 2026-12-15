import { DEFAULT_POLICY, ZERO_USAGE, addUsage, canTransition, isParked, isTerminal } from '@craftops/contracts';
import type { ActivityEvent, Actor, AgentRole, ChangedFile, Check, CiCheck, FailureClass, Finding, Repo, Run, Task, TaskKind, TaskState, Usage } from '@craftops/contracts';
import { fakeSha } from '../github';
import type { DemoSeed, DemoWorkItem } from './types';

export const MIN = 60_000;
export const DAY = 24 * 60 * MIN;
export const ORG = 'artcraft-demo';
/** Author of the draft PRs the service opened. Their head branches carry the bot prefix, which is what the rules key on. */
export const DEMO_BOT_LOGIN = 'craftops[bot]';

const SYSTEM: Actor = { kind: 'system', id: 'craftops' };
export const GITHUB: Actor = { kind: 'github', id: 'github' };
export const YOU: Actor = { kind: 'user', id: 'you' };

export const short = (sha: string) => sha.slice(0, 7);
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40).replace(/-$/, '');
/** same rule as the policy package: the most urgent priority label wins, unlabelled work is Medium */
const priorityOf = (labels: string[]) => {
  const matched = labels.flatMap((label) => DEFAULT_POLICY.eligibility.priorityLabels[label] ?? []);
  return matched.length ? Math.min(...matched) : 2;
};

/* ───────────── diffs ───────────── */

export interface Code {
  diff: string;
  changedFiles: ChangedFile[];
}

/** One-hunk patch of one file. Body lines start with ' ', '+' or '-'; `start` 0 = a new file. */
export function patch(path: string, start: number, body: string, context = ''): Code {
  const lines = body.replace(/^\n|\n\s*$/g, '').split('\n').map((line) => line || ' ');
  const count = (not: string) => lines.filter((line) => !line.startsWith(not)).length;
  const additions = lines.length - count('+');
  const deletions = lines.length - count('-');
  const head = start === 0
    ? ['new file mode 100644', `index 0000000..${short(fakeSha(body))}`, '--- /dev/null', `+++ b/${path}`, `@@ -0,0 +1,${additions} @@`]
    : [`index ${short(fakeSha(path))}..${short(fakeSha(body))} 100644`, `--- a/${path}`, `+++ b/${path}`, `@@ -${start},${count('+')} +${start},${count('-')} @@${context && ` ${context}`}`];
  return { diff: [`diff --git a/${path} b/${path}`, ...head, ...lines, ''].join('\n'), changedFiles: [{ path, status: start === 0 ? 'added' : 'modified', additions, deletions }] };
}
export const changes = (...files: Code[]): Code => ({ diff: files.map((f) => f.diff).join(''), changedFiles: files.flatMap((f) => f.changedFiles) });

/* ───────────── usage ───────────── */

// $ per million tokens [input, output, cache read, cache write], and the share of a run's cost each one carries
type Quad = readonly [number, number, number, number];
const MODELS = {
  'claude-haiku-5-5': { provider: 'claude', rates: [1, 5, 0.1, 1.25], split: [0.55, 0.45, 0, 0] },
  'claude-sonnet-5-5': { provider: 'claude', rates: [3, 15, 0.3, 3.75], split: [0.12, 0.38, 0.3, 0.2] },
  'claude-opus-5-5': { provider: 'claude', rates: [5, 25, 0.5, 6.25], split: [0.12, 0.38, 0.3, 0.2] },
  default: { provider: 'codex', rates: [1.25, 10, 0.125, 1], split: [0.5, 0.35, 0.15, 0] },
} as const satisfies Record<string, { provider: 'claude' | 'codex'; rates: Quad; split: Quad }>;
export type Model = keyof typeof MODELS;

function usageFor(model: Model, costUsd: number): Usage {
  const { provider, rates, split } = MODELS[model];
  const tokens = (i: 0 | 1 | 2 | 3) => Math.round((costUsd * split[i] * 1e6) / rates[i]);
  // Codex reports tokens only, so its cost comes from the price table
  return { inputTokens: tokens(0), outputTokens: tokens(1), cacheReadTokens: tokens(2), cacheWriteTokens: tokens(3), costUsd, estimated: provider === 'codex' };
}

/* ───────────── GitHub-side items ───────────── */

export interface ItemInit {
  author: string;
  body: string;
  labels?: string[];
  association?: string;
  code?: Code;
  ci?: CiCheck[];
  /** pull requests only */
  pr?: { headRef: string; fork?: boolean; linkedIssues?: number[]; draft?: boolean };
}

export const repoSlugOf = (repo: Repo) => `${repo.owner}/${repo.name}`;
export const itemUrl = (repo: Repo, kind: TaskKind | 'pull_request', number: number) => `https://github.invalid/${repoSlugOf(repo)}/${kind === 'issue' ? 'issues' : 'pull'}/${number}`;
export const baseShaOf = (repo: Repo) => fakeSha(`${repoSlugOf(repo)}:${repo.defaultBranch}`);
export const ci = (status: CiCheck['status'], ...names: string[]): CiCheck[] => names.map((name) => ({ name, status, required: !name.includes('visual'), url: null }));

export function workItem(repo: Repo, number: number, title: string, init: ItemInit, updatedAt: string): DemoWorkItem {
  const { pr } = init;
  const repoSlug = repoSlugOf(repo);
  return {
    repoId: repo.id,
    diff: init.code?.diff ?? null,
    changedFiles: init.code?.changedFiles ?? [],
    ci: init.ci ?? [],
    item: {
      kind: pr ? 'pull_request' : 'issue', number, title, body: init.body, url: itemUrl(repo, pr ? 'pull_request' : 'issue', number), state: 'open', merged: false, draft: pr?.draft ?? false,
      author: init.author, authorAssociation: init.association ?? (pr ? 'CONTRIBUTOR' : 'MEMBER'), labels: init.labels ?? [], assignees: [], milestone: null, createdAt: updatedAt, updatedAt,
      pr: pr
        ? {
            headRef: pr.headRef, headSha: fakeSha(`${repoSlug}#${number}:head`), headRepo: pr.fork ? `${init.author}/${repo.name}` : repoSlug, baseRef: repo.defaultBranch, baseSha: baseShaOf(repo),
            isFork: pr.fork ?? false, maintainerCanModify: false, mergeable: true, linkedIssues: pr.linkedIssues ?? [], reviewRequested: [],
          }
        : null,
    },
  };
}

/* ───────────── the seed builder ───────────── */

export interface StoryInit extends ItemInit {
  /** epoch ms the item appeared on GitHub */
  at: number;
  complexity?: Task['complexity'];
  scope?: string[];
  dependsOn?: string[];
  plan?: string;
  /** review rounds the task had been through before the history shown here begins */
  revision?: number;
  /** files the agent opened and what it noted while working: the flavour of the run log */
  reads?: string[];
  notes?: string[];
  /** e.g. "src/canvas — 38 passed" */
  tests?: string;
}
export type FindingInput = [severity: Finding['severity'], location: `${string}:${number}`, title: string, rationale: string, suggestion: string | null];
interface RunEnd {
  fail?: [FailureClass, string];
  /** leave the run running, with this as its last activity */
  running?: string;
}
type EventExtra = Partial<Pick<ActivityEvent, 'level' | 'repoId' | 'taskId' | 'runId' | 'actor' | 'data'>>;

const LOCAL_CHECKS = [['typecheck', 'pnpm typecheck', 21_400, 'tsc --noEmit: no errors'], ['lint', 'pnpm lint', 6_300, 'oxlint: 0 warnings, 0 errors'], ['test', 'pnpm test', 48_900, 'Test Files  41 passed (41)\n     Tests  212 passed (212)']] as const;
const releasesLocks = (state: TaskState) => isTerminal(state) || isParked(state);

export function createKit(now: number) {
  const midnight = Math.floor(now / DAY) * DAY;
  const iso = (ms: number) => new Date(ms).toISOString();
  const seed: DemoSeed = { repos: [], tasks: [], runs: [], checks: [], findings: [], events: [], artifacts: {}, locks: [], workItems: [], incoming: [] };
  const closers: Array<() => void> = [];

  const event = (at: number, type: string, message: string, extra: EventExtra = {}) =>
    void seed.events.push({ id: '', ts: iso(at), type, level: 'info', repoId: null, taskId: null, runId: null, actor: SYSTEM, data: {}, correlationId: null, ...extra, message });

  function repo(name: string, patch: Partial<Repo> = {}): Repo {
    const row: Repo = { id: `repo_${name}`, owner: ORG, name, defaultBranch: 'main', enabled: false, mode: 'read_only', autoStart: false, parity: null, parityStatus: null, priority: 2, policyOverride: null, health: 'unknown', healthDetail: null, lastSyncedAt: null, ...patch };
    seed.repos.push(row);
    return row;
  }

  /** One task and everything that happened to it, written as the steps the pipeline took. Every step emits its own audit events. */
  function story(repo: Repo, kind: TaskKind, number: number, title: string, init: StoryInit) {
    const isPr = kind === 'pr_review';
    const key = `${repo.name}_${number}`;
    const id = `task_${key}`;
    const labels = init.labels ?? [];
    const work = workItem(repo, number, title, init, iso(init.at));
    const head0 = work.item.pr?.headSha ?? null;
    const code = init.code ?? { diff: null, changedFiles: [] };
    const artifact: DemoSeed['artifacts'][string] = { diff: isPr ? code.diff : null, changedFiles: isPr ? code.changedFiles : [], logTail: [] };
    const task: Task = {
      id, repoId: repo.id, kind, number, title, brief: null, planRequest: null, closesIssue: null, url: work.item.url, author: init.author, contributorOwned: isPr, labels, state: 'discovered', stateReason: null, pausedFrom: null, startedAt: null,
      priority: priorityOf(labels), complexity: init.complexity ?? null, scope: init.scope ?? [], dependsOn: init.dependsOn ?? [], plan: init.plan ?? null,
      baseRef: isPr ? repo.defaultBranch : null, baseSha: isPr ? baseShaOf(repo) : null, branch: init.pr?.headRef ?? null, headSha: head0, validatedSha: null, reviewedSha: null, reviewVerdict: null,
      prNumber: null, prUrl: null, revision: init.revision ?? 0, attempts: 0, usage: ZERO_USAGE, policyVersion: 1, createdAt: iso(init.at), updatedAt: iso(init.at), openedAt: iso(init.at), finishedAt: null, version: 1,
    };
    let cursor = init.at;
    let runs = 0;
    let commits = 0;
    let claimed = false;
    let botPr: DemoWorkItem | null = null;
    const head = () => task.headSha ?? '';
    const stat = () => `${plural(code.changedFiles.length, 'file')}, +${code.changedFiles.reduce((n, f) => n + f.additions, 0)} −${code.changedFiles.reduce((n, f) => n + f.deletions, 0)}`;

    /** every record of a task gets its own, later timestamp */
    const say = (type: string, message: string, extra: EventExtra = {}) => {
      event(cursor, type, message, { repoId: repo.id, taskId: id, ...extra });
      cursor += 2_000;
      task.version++;
    };
    say('github.webhook', `${isPr ? 'pull_request' : 'issues'}.opened #${number} in ${repoSlugOf(repo)}`, { actor: GITHUB, data: { action: 'opened', number, deliveryId: fakeSha(`delivery:${id}`).slice(0, 12) } });

    const start = (role: AgentRole, model: Model | null, stage: TaskState): Run => {
      const run: Run = {
        id: `run_${key}_${++runs}`, taskId: id, repoId: repo.id, role, stage, provider: model ? MODELS[model].provider : 'none', model, status: 'running', failureClass: null, failureDetail: null,
        sha: task.headSha, fencingToken: 0, sessionRef: role === 'implement' ? `claude-session-${key}` : null, lastActivity: null, usage: ZERO_USAGE, startedAt: iso(cursor), heartbeatAt: iso(cursor), endedAt: null,
      };
      seed.runs.push(run);
      // as the engine does: the first work run is the start of the task
      if (role !== 'triage') task.startedAt ??= run.startedAt;
      if (task.state !== stage) api.to(stage, null, { runId: run.id });
      say('run.started', `${capital(role)} run started${model ? ` on ${run.provider} (${model})` : ''}`, { runId: run.id, data: { stage } });
      return run;
    };
    /** false when the run did not succeed (or is still running), so the step stops there */
    const end = (run: Run, minutes: number, costUsd: number, { fail, running }: RunEnd): boolean => {
      if (running) {
        Object.assign(run, { lastActivity: running, heartbeatAt: iso(now - 4_000) });
        return false;
      }
      cursor += minutes * MIN;
      Object.assign(run, { endedAt: iso(cursor), heartbeatAt: iso(cursor), usage: run.model ? usageFor(run.model as Model, costUsd) : ZERO_USAGE });
      if (fail) {
        const [failureClass, failureDetail] = fail;
        Object.assign(run, { status: failureClass === 'timeout' ? 'timeout' : failureClass === 'cancelled' ? 'cancelled' : 'failed', failureClass, failureDetail });
        say('run.failed', `${capital(run.role)} run failed (${failureClass}): ${failureDetail}`, { level: 'warn', runId: run.id, data: { failureClass } });
        return false;
      }
      Object.assign(run, { status: 'succeeded', sha: task.headSha });
      say('run.finished', `${capital(run.role)} run finished`, { runId: run.id, actor: run.model ? { kind: 'agent', id: run.provider } : SYSTEM, data: { sha: run.sha, costUsd } });
      return true;
    };
    const check = (source: Check['source'], row: Pick<Check, 'name' | 'required' | 'status'> & Partial<Check>) =>
      void seed.checks.push({ id: `chk_${key}_${short(head())}_${source}_${slug(row.name)}`, taskId: id, sha: head(), source, command: null, durationMs: null, outputTail: null, url: null, finishedAt: row.status === 'pending' ? null : iso(cursor), ...row });
    /** replaces the CI evidence of the current commit, like the store does */
    const setCi = (checks: CiCheck[]) => {
      seed.checks = seed.checks.filter((c) => !(c.taskId === id && c.sha === head() && c.source === 'ci'));
      for (const c of checks) check('ci', { ...c, url: `${task.prUrl ?? task.url}/checks` });
      (botPr ?? work).ci = checks;
    };

    const api = {
      task,
      work,
      wait(minutes: number) {
        cursor += minutes * MIN;
        return api;
      },
      /** jump forward to an absolute time */
      at(ms: number) {
        if (ms < cursor) throw new Error(`${id}: time runs backwards`);
        cursor = ms;
        return api;
      },
      to(to: TaskState, reason: string | null = null, extra: Pick<EventExtra, 'actor' | 'runId' | 'data'> = {}) {
        const from = task.state;
        if (!canTransition(from, to)) throw new Error(`${id}: illegal transition ${from} → ${to}`);
        Object.assign(task, { state: to, stateReason: reason, pausedFrom: to === 'paused' ? from : null });
        claimed = to === 'planning' || (claimed && !releasesLocks(to));
        say('task.transition', `#${number} ${from} → ${to}${reason ? `: ${reason}` : ''}`, { level: to === 'failed' ? 'error' : to === 'blocked' ? 'warn' : 'info', ...extra, data: { from, to, reason, ...extra.data } });
        return api;
      },
      /** what the scheduler notes on a task it cannot start yet: no transition, no audit record */
      explain(reason: string) {
        task.stateReason = reason;
        return api;
      },
      /** issue: a triage run scopes it; `blocked` is one that then waits for the user's approval. PR: nothing to scope, it is inspected read-only. */
      triage(then: 'queued' | 'waiting_dependency' | 'set_aside' | 'blocked' | null = 'queued', reason = 'Ready to start', costUsd = 0.02) {
        if (isPr) api.to('triaged', 'Community pull request — read-only review, no files reserved');
        else {
          const run = start('triage', 'claude-haiku-5-5', 'discovered');
          if (!end(run, 1, costUsd, {})) return api;
          // turned down: it gets no scope, and no decision of the user's is open
          if (then === 'set_aside') return api.to(then, reason, { runId: run.id });
          api.to('triaged', 'Triage complete', { runId: run.id, data: { classification: labels.includes('bug') ? 'bug' : 'feature' } });
        }
        return then ? api.to(then, reason) : api;
      },
      /**
       * Plans and makes the change (or revises it). Ends in `validating` unless the run fails, is still running, or `stop`
       * parks the task: with a commit (the change itself is the problem) or without (the agent gave up, or `asks` the reporter).
       */
      implement(minutes: number, costUsd: number, o: RunEnd & { model?: Model; stop?: { reason: string; commit: boolean; asks?: true } } = {}) {
        const revising = task.state === 'revising';
        const run = start('implement', o.model ?? 'claude-sonnet-5-5', task.state === 'queued' ? 'planning' : task.state);
        if (task.state === 'planning') {
          cursor += MIN;
          Object.assign(task, { branch: `${DEFAULT_POLICY.branches.botPrefix}issue-${number}-${slug(title)}`, baseRef: repo.defaultBranch, baseSha: baseShaOf(repo) });
          api.to('implementing', null, { runId: run.id });
        }
        const finished = o.running === undefined && !o.fail && o.stop?.commit !== false;
        artifact.logTail = [
          `Issue #${number}: ${title}`,
          `Scope reserved for this task: ${task.scope.join(', ')}`,
          ...(revising ? [`Revision ${task.revision}: the earlier change is in the workspace`, ...seed.findings.filter((f) => f.taskId === id && f.status === 'open').map((f) => `To fix [${f.severity}] ${f.file}:${f.line} — ${f.title}`)] : []),
          ...(init.reads ?? []).map((path) => `[Read] ${path}`),
          ...code.changedFiles.filter((f) => f.status !== 'added').map((f) => `[Read] ${f.path}`),
          ...(init.notes ?? []),
          ...(finished
            ? [
                ...code.changedFiles.map((f) => `[${f.status === 'added' ? 'Write' : 'Edit'}] ${f.path} (+${f.additions} −${f.deletions})`),
                `[Bash] $ pnpm vitest run ${init.tests ?? 'src — 212 passed'}`,
                '[Bash] $ pnpm typecheck — no errors',
                '[Bash] $ pnpm lint — 0 warnings',
                '[Bash] $ git status --short',
                `Done: ${stat()}. Tests ${code.changedFiles.some((f) => f.path.includes('.test.')) ? 'added for the changed behaviour' : 'already cover the changed lines'}.`,
              ]
            : []),
        ];
        if (!end(run, minutes, costUsd, o)) {
          if (o.fail && o.fail[0] !== 'rate_limit' && o.fail[0] !== 'cancelled') task.attempts++;
          // a run that died within seconds wrote nothing worth showing
          artifact.logTail = o.fail && minutes < 2 ? [] : [...artifact.logTail, ...(o.fail ? [`Run ended early: ${o.fail[1]}`] : [])];
          return api;
        }
        if (o.stop?.commit === false) return api.to(o.stop.asks ? 'waiting_reporter' : 'blocked', o.stop.reason, { runId: run.id });
        task.headSha = run.sha = fakeSha(`${id}:commit:${++commits}`);
        Object.assign(artifact, code);
        if (o.stop) return api.to('blocked', o.stop.reason, { runId: run.id });
        return api.to('validating', null, { runId: run.id, data: { sha: head(), files: code.changedFiles.length } });
      },
      /** Deterministic checks on the current commit. Contributor code is never executed: for a PR, CI is the evidence. */
      validate(minutes = isPr ? 1 : 3) {
        const run = start('validate', null, 'validating');
        end(run, minutes, 0, {});
        run.sha = head();
        if (isPr) setCi(work.ci);
        else for (const [name, command, durationMs, outputTail] of LOCAL_CHECKS) check('local', { name, command, durationMs, outputTail, required: true, status: 'passed' });
        task.validatedSha = head();
        return api.to('reviewing', null, { runId: run.id, data: { sha: head() } });
      },
      /** Independent review of the current commit. Records the verdict and findings, then moves the task where the pipeline would. */
      review(minutes: number, costUsd: number, summary: string, findings: FindingInput[] = [], o: RunEnd & { notes?: string[] } = {}) {
        const run = start('review', 'default', 'reviewing');
        const verdict = findings.some(([severity]) => severity === 'blocking' || severity === 'major') ? 'request_changes' : 'approve';
        const found = `${plural(findings.length, 'finding')}`;
        artifact.logTail = [
          `${isPr ? 'Pull request' : 'Issue'} #${number}: ${title}`,
          `Reviewing ${short(head())}: ${stat()}`,
          `Check evidence for this commit: ${seed.checks.filter((c) => c.taskId === id && c.sha === head()).map((c) => `${c.name} ${c.status}`).join(', ')}`,
          '[Bash] $ git diff main...HEAD --stat',
          ...code.changedFiles.map((f) => `[Read] ${f.path}`),
          ...(init.reads ?? []).map((path) => `[Read] ${path}`),
          ...(o.notes ?? []),
          ...(o.running === undefined
            ? [
                'Checked: the diff stays inside the files the description names',
                'Checked: no restricted paths, lockfiles or generated files are touched',
                'Checked: changed branches against the tests in the diff',
                'Checked: callers of the changed exports still type-check',
                ...findings.map(([severity, location, text]) => `[${severity}] ${location} — ${text}`),
                `Verdict: ${verdict.replace('_', ' ')} (${found})`,
                summary,
              ]
            : []),
        ];
        if (!end(run, minutes, costUsd, o)) return api;
        for (const f of seed.findings) if (f.taskId === id && f.status === 'open') f.status = 'addressed';
        findings.forEach(([severity, location, text, rationale, suggestion], i) => {
          const at = location.lastIndexOf(':');
          seed.findings.push({ id: `fnd_${key}_${run.id.split('_').pop()}_${i + 1}`, taskId: id, runId: run.id, sha: head(), severity, file: location.slice(0, at), line: Number(location.slice(at + 1)), title: text, rationale, suggestion, status: 'open' });
        });
        Object.assign(task, { reviewedSha: head(), reviewVerdict: verdict });
        const extra = { runId: run.id, data: { sha: head() } };
        say('review.recorded', `Review of ${short(head())}: ${verdict.replace('_', ' ')}`, { runId: run.id, actor: { kind: 'agent', id: run.provider }, data: { sha: head(), verdict, summary, findings: findings.length } });
        if (isPr) return verdict === 'approve' ? api.to('ready_for_merge', `Review passed on ${short(head())} — ready for a maintainer`, extra) : api.to('changes_requested', `Review found ${plural(findings.length, 'issue')} on ${short(head())} — waiting for the author`, extra);
        if (verdict === 'approve') return api;
        if (task.revision >= DEFAULT_POLICY.review.maxRevisions) return api.to('blocked', `Revision limit reached: the review still requests changes after ${plural(task.revision, 'revision')}`, extra);
        task.revision++;
        return api.to('revising', `Review requested changes (${found})`, extra);
      },
      /** The control plane pushes the bot branch and opens the draft PR, then waits for the repository's CI. */
      publish(prNumber: number, checks: CiCheck[]) {
        const prUrl = itemUrl(repo, 'pull_request', prNumber);
        Object.assign(task, { prNumber, prUrl });
        botPr = workItem(repo, prNumber, `${title} (#${number})`, {
          author: DEMO_BOT_LOGIN, association: 'NONE', code: init.code, pr: { headRef: task.branch ?? '', linkedIssues: [number], draft: true },
          body: `Closes #${number}\n\n${task.plan ?? title}`,
        }, iso(cursor));
        botPr.item.pr!.headSha = head();
        seed.workItems.push(botPr);
        say('publication.created', `Opened draft PR #${prNumber} for #${number} at ${short(head())}`, { data: { prNumber, url: prUrl, sha: head(), branch: task.branch } });
        api.to('draft_pr', `Draft PR #${prNumber} is open`, { data: { sha: head() } });
        setCi(checks);
        const pending = checks.filter((c) => c.required && c.status === 'pending').map((c) => `"${c.name}"`);
        return api.wait(0.1).to('waiting_ci', `Waiting for required check ${pending.join(', ')} on ${short(head())}`);
      },
      ciPassed(minutes: number) {
        cursor += minutes * MIN;
        setCi((botPr ?? work).ci.map((c) => ({ ...c, status: 'passed' })));
        return api.to('ready_for_merge', `All required checks passed on ${short(head())} — ready for your review and merge`, { actor: GITHUB, data: { sha: head() } });
      },
      /** what a human did on GitHub */
      merged() {
        for (const w of [work, botPr]) if (w) Object.assign(w.item, { state: 'closed', merged: w.item.pr !== null, draft: false });
        return api.to('completed', `Merged into ${repo.defaultBranch} by a maintainer`, { actor: GITHUB, data: { sha: head() } });
      },
      closed(reason: string) {
        work.item.state = 'closed';
        return api.to('closed', reason, { actor: GITHUB });
      },
      /** the contributor pushed: the head moves and the stored review no longer applies */
      pushed(next: Code) {
        const sha = fakeSha(`${head()}:next`);
        task.headSha = work.item.pr!.headSha = sha;
        Object.assign(work, next);
        Object.assign(artifact, next);
        say('github.webhook', `pull_request.synchronize #${number} in ${repoSlugOf(repo)}`, { actor: GITHUB, data: { action: 'synchronize', number, headSha: sha } });
        return api.to('queued', 'New commits pushed — re-reviewing', { actor: GITHUB, data: { headSha: sha } });
      },
    };

    closers.push(() => {
      task.updatedAt = work.item.updatedAt = iso(cursor - 2_000);
      if (isTerminal(task.state)) task.finishedAt = task.updatedAt;
      task.usage = seed.runs.filter((r) => r.taskId === id).reduce((sum, r) => addUsage(sum, r.usage), ZERO_USAGE);
      seed.tasks.push(task);
      seed.workItems.push(work);
      if (artifact.diff !== null || artifact.logTail.length) seed.artifacts[id] = artifact;
      if (claimed) seed.locks.push({ taskId: id, repoId: repo.id, paths: task.scope });
    });
    return api;
  }

  return {
    seed,
    repo,
    story,
    event,
    iso,
    /** minutes before now */
    ago: (minutes: number) => now - minutes * MIN,
    /** `hour` o'clock UTC, `days` whole days before today, so a day's runs stay in one usage bucket */
    day: (days: number, hour: number) => midnight - days * DAY + hour * 60 * MIN,
    /** Closes every story and puts the rows in the order the service would have written them. */
    finish(): DemoSeed {
      for (const close of closers) close();
      seed.events.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
      seed.events.forEach((e, i) => (e.id = `evt_${String(i + 1).padStart(4, '0')}`));
      seed.runs.sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0));
      seed.runs.forEach((run, i) => (run.fencingToken = i + 1));
      return seed;
    },
  };
}
export type Kit = ReturnType<typeof createKit>;
