import { repoSlug } from '@craftops/contracts';
import type { AgentRunRequest, ImplementOutput, Provider, ReviewOutput, TriageOutput } from '@craftops/contracts';
import { createFakeAccounts, demoAccounts } from '../accounts';
import type { FakeAccounts } from '../accounts';
import { createFakeAdapter, isFeature, operatorWrote, workItemRefOf } from '../adapter';
import type { FakeAdapter, FakeStep } from '../adapter';
import { createFakeGitHub } from '../github';
import type { FakeGitHub } from '../github';
import { createFakeWorkspace } from '../workspace';
import type { FakeWorkspace } from '../workspace';
import { buildDemoSeed } from './seed';
import type { DemoSeed, DemoWorkItem } from './types';

/** First policy version in demo mode, so the validation stage has something to "run". Everything else is the default. */
export const DEMO_POLICY_YAML = `# CraftOps demo policy. Every setting that is not listed here uses its default.
# Nothing in demo mode touches GitHub, a model provider or your disk: execution is simulated.
validation:
  commands:
    - { name: lint, run: pnpm lint }
    - { name: typecheck, run: pnpm typecheck }
    - { name: test, run: pnpm test }
`;

export interface DemoPortsOptions {
  /** 1 = human-watchable (a stage takes a few seconds); tests pass a large number */
  speed?: number;
  seed?: DemoSeed;
  now?: () => number;
}
export interface DemoPorts {
  github: FakeGitHub;
  adapters: { claude: FakeAdapter; codex: FakeAdapter };
  workspace: FakeWorkspace;
  accounts: FakeAccounts;
  /** the data these fakes were built from; the core loads the same object into an empty database */
  demoSeed: DemoSeed;
}

const dirOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : path);
const numbersAfter = (text: string, phrase: string) => [...text.matchAll(new RegExp(`${phrase} #(\\d+)`, 'gi'))].map((m) => Number(m[1]));

/** The three fakes wired together for demo mode. In memory only: no network, no filesystem, no credentials. */
export function createDemoPorts({ speed = 1, seed = buildDemoSeed(Date.now()), now = Date.now }: DemoPortsOptions = {}): DemoPorts {
  const ms = (seconds: number) => (seconds * 1000) / speed;
  const slugOf = new Map(seed.repos.map((r) => [r.id, repoSlug(r)]));
  const slug = (repoId: string) => slugOf.get(repoId) ?? repoId;
  const works = new Map<string, DemoWorkItem>();
  const key = (repo: string, number: number | string) => `${repo}#${number}`;
  const ownPr = seed.workItems.find((w) => w.item.pr && seed.tasks.some((t) => t.kind === 'issue' && t.repoId === w.repoId && t.prNumber === w.item.number));

  const github = createFakeGitHub({
    botLogin: ownPr?.item.author ?? 'craftops-demo[bot]',
    now,
    repos: seed.repos.map(({ owner, name, defaultBranch }) => ({ owner, name, defaultBranch })),
    autoCi: { names: ['build', 'test'], passAfterMs: ms(20) },
    timeline: seed.incoming.map((incoming) => ({
      atMs: ms(incoming.afterSeconds),
      run() {
        try {
          return happen(incoming);
        } catch {
          // refers to something that does not exist (yet): keep it for later rather than break a port call
          return false;
        }
      },
    })),
  });

  function register(work: DemoWorkItem): void {
    const repo = slug(work.repoId);
    works.set(key(repo, work.item.number), work);
    github.addItem(repo, work.item, work.diff);
    const task = seed.tasks.find((t) => t.repoId === work.repoId && t.number === work.item.number && (t.kind === 'issue') === (work.item.kind === 'issue'));
    const sha = work.item.pr?.headSha ?? task?.headSha;
    if (sha && work.ci.length) github.setChecks(repo, sha, work.ci);
  }
  /** the open PR an event about `number` refers to: the PR itself, or the bot PR that closes that issue */
  const prFor = (repo: string, number: number) => {
    const item = github.item(repo, number);
    return item.pr ? item : github.items(repo).find((i) => i.state === 'open' && i.pr?.linkedIssues.includes(number));
  };

  const limitedUntil: Partial<Record<Provider, number>> = {};
  function happen(incoming: DemoSeed['incoming'][number]): boolean | void {
    if (incoming.kind === 'new_item') return register(incoming.work);
    if (incoming.kind === 'rate_limit') return void (limitedUntil[incoming.provider] = now() + ms(incoming.forSeconds));
    const repo = slug(incoming.repoId);
    if (incoming.kind === 'close') return github.close(repo, incoming.number);
    const pr = prFor(repo, incoming.number);
    // nothing to act on yet (the draft PR is not open): try again later
    if (!pr?.pr) return false;
    if (incoming.kind === 'merge') return github.merge(repo, pr.number);
    if (incoming.kind === 'ci') return github.setChecks(repo, pr.pr.headSha, incoming.ci);
    if (incoming.kind !== 'push') return;
    github.movePrHead(repo, pr.number, incoming.headSha);
    github.setDiff(repo, pr.number, incoming.diff);
    const work = works.get(key(repo, pr.number));
    if (work) Object.assign(work, { diff: incoming.diff, changedFiles: incoming.changedFiles });
  }

  /* ───── simulated agents ───── */
  const reviews = new Map<string, number>();
  const workOf = (req: AgentRunRequest) => {
    const ref = workItemRefOf(req);
    // a feature counts for itself: the GitHub item with its number is something else
    return ref ? { ref, dir: `${isFeature(req) ? 'feature-' : ''}${ref.number}`, work: isFeature(req) ? undefined : works.get(key(ref.repo, ref.number)) } : null;
  };

  function step(provider: Provider, req: AgentRunRequest): FakeStep {
    const remaining = (limitedUntil[provider] ?? 0) - now();
    if (remaining > 0) return { delayMs: ms(0.5), fail: { failureClass: 'rate_limit', detail: `Simulated ${provider} rate limit`, retryAfterMs: remaining }, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } };
    const found = workOf(req);
    const item = found?.work?.item;
    const files = found?.work?.changedFiles ?? [];
    const label = !found ? 'the task' : isFeature(req) ? `feature ${found.ref.number}` : `#${found.ref.number}`;
    const estimated = provider !== 'claude';

    if (req.role === 'triage') {
      const size = files.reduce((n, f) => n + f.additions + f.deletions, 0);
      const duplicate = numbersAfter(item?.body ?? '', 'duplicate of')[0] ?? null;
      const output: TriageOutput = {
        eligible: true, askReporter: null, needsApproval: null, ineligibleReason: null, classification: item?.labels.includes('bug') ? 'bug' : 'feature', complexity: size > 200 ? 'large' : size > 40 ? 'medium' : 'small',
        scope: files.length ? [...new Set(files.map((f) => dirOf(f.path)))] : [`src/${found?.dir ?? 'task'}/`], duplicateOf: duplicate, dependsOn: numbersAfter(item?.body ?? '', 'depends on'),
        summary: `Self-contained change in ${files.length ? dirOf(files[0]!.path) : 'one module'}.`,
      };
      return { delayMs: ms(3), output, usage: { inputTokens: 2400, outputTokens: 220, costUsd: 0.01, estimated }, logs: [`Reading ${isFeature(req) ? label : `issue ${label}`}`, 'Checking tracked issues for duplicates and dependencies', `Likely scope: ${output.scope.join(', ')}`] };
    }

    if (req.role === 'implement') {
      const revision = req.prompt.includes('This is a revision.');
      const output: ImplementOutput = {
        summary: item?.title ?? 'Implement the requested change', plan: files.length ? `Change ${files.map((f) => f.path).join(', ')} and cover it with a test.` : 'Change the module and cover it with a test.',
        commitTitle: '', description: '', commitType: item?.labels.includes('bug') ? 'fix' : 'feat', choices: [], testsChanged: true, askReporter: null, needsHuman: null,
        reply: operatorWrote(req) ? 'Understood. I made the change you asked for and added a test for it.' : null,
      };
      // a new message that leaves a choice open ("this or that?") is put back to the operator with courses to pick from, as a real agent does
      if (/\[new\] [^\n]*\bor\b[^\n]*\?/.test(req.prompt)) {
        output.needsHuman = `Your message leaves a choice open, and I would rather ask than guess.\n\n1. **The small change**: only what ${label} needs, in one pull request. See \`${files[0]?.path ?? 'src/'}\`.\n2. **The whole feature**: everything the request is a case of, in two or three pull requests.\n\nI recommend the small change: it is useful by itself and the rest can follow.`;
        output.choices = [
          { label: 'The small change (Recommended)', description: 'One pull request with only what was asked for.' },
          { label: 'The whole feature', description: 'Two or three pull requests that cover every case.' },
        ];
        return { delayMs: ms(4), output, usage: { inputTokens: 42_000, outputTokens: 900, costUsd: 0.08, estimated }, logs: [`Reading the request for ${label}`, 'The request can be read two ways. Asking before changing code'] };
      }
      return {
        delayMs: ms(revision ? 7 : 10), output, usage: { inputTokens: 184_000, outputTokens: 9_200, cacheReadTokens: 120_000, costUsd: revision ? 0.21 : 0.42, estimated },
        tools: files.slice(0, 2).map((f) => ({ name: 'Read', summary: f.path })),
        logs: [
          revision ? `Resuming the session for ${label} with the open findings` : `Planning the change for ${label}`,
          ...files.slice(0, 4).map((f) => `Editing ${f.path} (+${f.additions} -${f.deletions})`),
          'Running the affected tests locally',
          'Tests pass. Writing the summary',
        ],
      };
    }

    // every fourth item gets a first review that asks for a change, then passes
    const ref = found ? key(found.ref.repo, found.ref.number) : 'unknown';
    const round = reviews.get(ref) ?? 0;
    reviews.set(ref, round + 1);
    const pushBack = round === 0 && found !== null && found.ref.number % 4 === 0;
    const output: ReviewOutput = pushBack
      ? {
          verdict: 'request_changes', summary: 'The change works for the common case, but one edge case is not handled and not tested.',
          findings: [{ severity: 'major', file: files[0]?.path ?? null, line: files[0] ? 12 : null, title: 'Empty input is not handled', rationale: 'The new code assumes at least one element; an empty selection throws.', suggestion: 'Return early for an empty selection and add a test for it.' }],
        }
      : { verdict: 'approve', summary: 'The diff does what was asked, stays in scope and is covered by tests.', findings: [] };
    return {
      delayMs: ms(6), output, usage: { inputTokens: 42_000, outputTokens: 1_800, costUsd: 0.09, estimated },
      logs: [`Reading the diff for ${label} (${files.length} file${files.length === 1 ? '' : 's'})`, 'Checking the validation evidence for this commit', 'Looking for missing tests and unrelated edits', `Verdict: ${output.verdict.replace('_', ' ')}`],
    };
  }
  const adapter = (provider: 'claude' | 'codex') => {
    const run = (req: AgentRunRequest) => step(provider, req);
    return createFakeAdapter(provider, { triage: run, implement: run, review: run }, workspace);
  };

  /* ───── simulated workspaces ───── */
  const workspace = createFakeWorkspace();
  const byBranch = new Map(seed.tasks.filter((t) => t.kind === 'issue' && t.branch).map((t) => [key(slug(t.repoId), t.branch!), t.number]));
  workspace.validationDelayMs = ms(4);
  workspace.onPush = (push) => github.recordPush(push.remoteUrl, push.branch, push.sha);
  workspace.changes = ({ repo, branch, commit }) => {
    const feature = /feature-\d+/.exec(branch)?.[0];
    if (feature) return [`src/${feature}/change-${commit + 1}.ts`];
    const number = byBranch.get(key(repo, branch)) ?? /issue-(\d+)/.exec(branch)?.[1] ?? '0';
    const work = works.get(key(repo, number));
    if (!work?.changedFiles.length) return [`src/issue-${number}/change-${commit + 1}.ts`];
    // a revision touches the first file again
    return commit === 0 ? { files: work.changedFiles, patch: work.diff ?? '' } : [work.changedFiles[0]!.path];
  };

  for (const work of seed.workItems) register(work);
  for (const task of seed.tasks) {
    if (task.kind !== 'issue' || !task.headSha || !task.baseSha || !task.branch) continue;
    const artifact = seed.artifacts[task.id];
    const work = works.get(key(slug(task.repoId), task.number));
    workspace.seedTask({
      taskId: task.id, repo: slug(task.repoId), branch: task.branch, baseSha: task.baseSha, headSha: task.headSha, commits: task.revision + 1,
      files: { files: artifact?.changedFiles ?? work?.changedFiles ?? [], patch: artifact?.diff ?? work?.diff ?? '' },
    });
  }

  return { github, adapters: { claude: adapter('claude'), codex: adapter('codex') }, workspace, accounts: createFakeAccounts(demoAccounts(now()), { signInMs: ms(8) }), demoSeed: seed };
}
