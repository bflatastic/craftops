import { z } from 'zod';
import type { RunClock } from './run-clock';
import type { AgentRole, ChangedFile, FailureClass, Provider, Repo, Run, Task, TaskState, Usage } from './task';
import { ChatChoice, Severity } from './task';
import type { Policy, PolicyIssue } from './policy';
import type { AccountSignIn, AgentAccount, ModelPerformance } from './api';

/* Ports between the trusted control plane (orchestrator) and everything else.
 * Implementations: packages/github, packages/agent-adapters, services/worker; fakes in packages/test-fixtures. */

/* ───────────── GitHub ───────────── */

export interface RepoRef {
  owner: string;
  name: string;
}
export const repoSlug = (r: RepoRef) => `${r.owner}/${r.name}`;

/**
 * A file of the setup Claude Code loads from a checkout by itself (instructions, settings, hooks, skills, MCP servers), in any
 * folder and any spelling a filesystem takes. What changes one is held for a person, and the checkout's setup is not loaded
 * for a run while its work has changed one.
 */
export const isAgentSetup = (path: string) => /(^|\/)(\.claude(\/|$)|CLAUDE(\.local)?\.md$|\.mcp\.json$)/i.test(path.replaceAll('\\', '/'));

export interface WorkItem {
  /** `feature`, `fix`: made from a task of that kind, which has no item on GitHub */
  kind: 'issue' | 'pull_request' | 'feature' | 'fix';
  number: number;
  title: string;
  /** untrusted text: data for prompts, never instructions or policy */
  body: string;
  url: string;
  state: 'open' | 'closed';
  merged: boolean;
  draft: boolean;
  author: string;
  authorAssociation: string;
  labels: string[];
  assignees: string[];
  milestone: string | null;
  /** when it was opened on GitHub */
  createdAt: string;
  updatedAt: string;
  /** pull requests only */
  pr: null | {
    headRef: string;
    headSha: string;
    /** "owner/name" of the repository the head branch lives in */
    headRepo: string;
    baseRef: string;
    baseSha: string;
    isFork: boolean;
    /** the author of a fork's pull request lets maintainers of the base repository push to its branch */
    maintainerCanModify: boolean;
    mergeable: boolean | null;
    changedFiles?: number;
    changedLines?: number;
    linkedIssues: number[];
    reviewRequested: string[];
  };
}

/** Something said on a pull request: a comment, a review, or a comment on a line. Untrusted text, like the body. */
export interface DiscussionEntry {
  kind: 'comment' | 'review' | 'line';
  author: string;
  /** ISO time it was written */
  at: string;
  /** a review's outcome, e.g. "approved" or "changes_requested" */
  state: string | null;
  /** where a comment on a line sits */
  path: string | null;
  line: number | null;
  body: string;
}

/** An unresolved, current review thread. Identity comes from GitHub's opening comment, never the text or replies. */
export interface PullRequestThread {
  id: string;
  author: string;
  isBot: boolean;
  url: string;
  path: string;
  line: number | null;
  severity?: 'critical' | 'major' | 'minor' | 'unknown';
}
export const isCodeRabbitThread = (thread: Pick<PullRequestThread, 'author' | 'isBot'>): boolean =>
  thread.isBot && /^coderabbitai(?:\[bot\])?$/i.test(thread.author);

export interface CiCheck {
  name: string;
  status: 'pending' | 'passed' | 'failed' | 'skipped';
  required: boolean;
  url: string | null;
}

/** Normalized, deduplicable webhook delivery. */
export interface GitHubEvent {
  deliveryId: string;
  repo: RepoRef;
  kind: 'issue' | 'pull_request' | 'check' | 'installation' | 'other';
  action: string;
  number: number | null;
  headSha: string | null;
}

export interface GitHubPort {
  /** the login CraftOps acts as: the app's bot login, or the person's own when `personal` */
  botLogin(): Promise<string>;
  /** true when CraftOps acts as a person's own account: a pull request by that login is then not necessarily CraftOps's */
  personal?: boolean;
  listRepos(): Promise<Array<RepoRef & { defaultBranch: string }>>;
  /** open issues and PRs, plus anything updated since `since` (so closes/merges are observed) */
  listWorkItems(repo: RepoRef, since?: string): Promise<WorkItem[]>;
  /** Planning needs only the open item index, without a separate detail request per PR. */
  listOpenTitles?(repo: RepoRef): Promise<Pick<WorkItem, 'kind' | 'number' | 'title'>[]>;
  getWorkItem(repo: RepoRef, number: number): Promise<WorkItem | null>;
  getChecks(repo: RepoRef, sha: string, baseRef?: string): Promise<CiCheck[]>;
  /** The end of a failed check's log, up to its last error: what tells a fixer why it failed. `url` is the check's own (`CiCheck.url`). Null when there is no log to read: not a GitHub Actions job, or the log is gone. */
  getCheckLog(repo: RepoRef, url: string): Promise<string | null>;
  getPullRequestDiff(repo: RepoRef, number: number): Promise<string>;
  /** everything said on a pull request so far, oldest first */
  getPullRequestDiscussion(repo: RepoRef, number: number): Promise<DiscussionEntry[]>;
  /** Rejects incomplete results and mismatched refs. Concurrent reads for one repository can share a request. */
  getPullRequestThreads?(repo: RepoRef, number: number, expectedHeadSha?: string, expectedBaseRef?: string): Promise<PullRequestThread[]>;
  /** the comments on an issue, oldest first */
  getIssueComments(repo: RepoRef, number: number): Promise<DiscussionEntry[]>;
  /** true when the account already commented on another issue or pull request of this owner that involves `login`; `except` is the pull request being answered now */
  repliedBefore(repo: RepoRef, login: string, except: number): Promise<boolean>;
  isBranchProtected(repo: RepoRef, branch: string): Promise<boolean>;
  /** Clone/push URL plus a short-lived auth header. Only the control plane ever sees the header. */
  gitAccess(repo: RepoRef): Promise<{ url: string; authHeader: string | null }>;

  /* Narrow publication operations. Only called by the orchestrator's publication gate after policy approval. */
  findOpenPrByHead(repo: RepoRef, headBranch: string): Promise<{ number: number; url: string; headSha: string } | null>;
  createDraftPr(repo: RepoRef, input: { head: string; base: string; title: string; body: string }): Promise<{ number: number; url: string }>;
  /** Takes the bot's own pull request out of draft. Does nothing when it is not a draft. */
  markReadyForReview(repo: RepoRef, number: number): Promise<void>;
  /**
   * Returns the merge commit SHA. The reviewed head `sha` must become a parent, preserving all original commits.
   * Every repository uses this method, with no squash or rebase fallback. Rejects when
   * GitHub refuses: a 4xx `status` (other than 408 and 429) is a refusal that will not go away by itself (branch rules, a conflict, a moved head, missing permission).
   */
  mergePullRequest(repo: RepoRef, number: number, sha: string, title: string | null, expectedBaseRef?: string): Promise<string>;
  /**
   * Deletes a branch of this repository whose pull request was merged, only while it still points at `sha` (the merged
   * commit) and no open pull request builds on it or comes from it. False when it was left alone, or is gone already.
   */
  deleteBranch(repo: RepoRef, branch: string, sha: string): Promise<boolean>;
  /**
   * Creates the comment carrying `marker` (a hidden HTML comment) or updates the latest one, so retries never duplicate.
   * Once a person (not a bot) has commented below it, it stays as it is and the text becomes a new comment below theirs.
   * `unlessAnswered` (a commit of the pull request): when the marked comment does not exist yet and the account already commented after that commit
   * (its owner, or another tool of theirs), nothing is posted; `already` is then true and `url` is that earlier comment.
   */
  upsertComment(repo: RepoRef, number: number, input: { marker: string; oldMarkers?: readonly string[]; body: string; unlessAnswered?: string }): Promise<{ url: string; already?: boolean }>;
}

/* ───────────── agents ───────────── */

export const TriageOutput = z.object({
  eligible: z.boolean(),
  ineligibleReason: z.string().nullable(),
  /** set with `ineligibleReason` when only the reporter can supply what is missing: the comment that asks them, as it is posted on the issue */
  askReporter: z.string().nullable(),
  /** set on an eligible issue when the repository's rules leave taking it on to a person: what they are asked to approve and why, in a sentence or two */
  needsApproval: z.string().nullable(),
  classification: z.enum(['bug', 'feature', 'chore', 'docs', 'question', 'other']),
  complexity: z.enum(['small', 'medium', 'large']),
  /** path prefixes the change is likely to touch; ["*"] for cross-cutting work */
  scope: z.array(z.string()).min(1),
  duplicateOf: z.number().int().nullable(),
  dependsOn: z.array(z.number().int()),
  summary: z.string(),
});
export type TriageOutput = z.infer<typeof TriageOutput>;

export const ImplementOutput = z.object({
  /** the title of the commit: what the change is, in a few words. Empty from an agent that gives none; the first line of `summary` then stands in. */
  commitTitle: z.string(),
  /** what was changed and why: the description of the commit, the task's plan and, without a `reply`, the answer in its chat */
  summary: z.string(),
  /** the description of the pull request: the whole change on the branch as it now stands, rewritten on every run. Empty from an agent that gives none; `summary` then stands in. */
  description: z.string(),
  plan: z.string(),
  commitType: z.enum(['fix', 'feat', 'chore', 'docs', 'test', 'refactor']),
  testsChanged: z.boolean(),
  /** set when the agent stopped because the task is ambiguous, out of scope or unsafe; the task is parked */
  needsHuman: z.string().nullable(),
  /** set with `needsHuman` when it asks the operator to choose between a few courses: one entry each, the recommended one first. Empty otherwise. */
  choices: z.array(ChatChoice),
  /** set with `needsHuman` when only the issue's reporter can supply what is missing: the comment that asks them, as it is posted on the issue */
  askReporter: z.string().nullable(),
  /** the answer to new operator messages, shown in the task's chat; null when there were none */
  reply: z.string().nullable(),
});
export type ImplementOutput = z.infer<typeof ImplementOutput>;

export const ReviewOutput = z.object({
  verdict: z.enum(['approve', 'request_changes', 'needs_human']),
  summary: z.string(),
  findings: z.array(
    z.object({
      severity: Severity,
      file: z.string().nullable(),
      line: z.number().int().nullable(),
      title: z.string(),
      rationale: z.string(),
      suggestion: z.string().nullable(),
    }),
  ),
});
export type ReviewOutput = z.infer<typeof ReviewOutput>;

/** Work still to do from the repository's plans or a reference app comparison, one pull request per feature. */
export const PlanOutput = z.object({
  /** planning document paths, or public source URLs for a comparison */
  documents: z.array(z.string()),
  /** Public workflow headings from a reference comparison. Older outputs and local scans have none. */
  areas: z.array(z.string()).default([]),
  features: z.array(
    z.object({
      title: z.string(),
      /** what to build and how to tell it is done, complete enough to work from without the document */
      brief: z.string(),
      /** document path or source URL from `documents` that supports this feature */
      source: z.string(),
      /** the documents' own short name of the milestone or phase the feature belongs to ("M2"); null when they have none */
      milestone: z.string().nullable(),
      /** number of the open issue that asks for this feature, when one does */
      issue: z.number().int().nullable(),
    }),
  ),
  summary: z.string(),
});
export type PlanOutput = z.infer<typeof PlanOutput>;

export const ROLE_OUTPUT = { triage: TriageOutput, implement: ImplementOutput, review: ReviewOutput, plan: PlanOutput } as const;

export interface AgentRunRequest {
  runId: string;
  role: Exclude<AgentRole, 'validate'>;
  model: string;
  reasoningEffort?: 'low' | 'medium' | 'high';
  /** isolated workspace; null for triage, which gets no filesystem */
  cwd: string | null;
  /** review and triage runs must not be able to write */
  readOnly: boolean;
  /** trusted instructions written by the orchestrator */
  system: string;
  /** task content; contains untrusted issue/PR text inside clearly delimited blocks */
  prompt: string;
  /** JSON Schema the final answer must satisfy (derived from ROLE_OUTPUT[role]) */
  outputSchema: Record<string, unknown>;
  limits: { maxTurns: number; timeoutMs: number; maxCostUsd: number };
  /** resume the implementer's earlier session for a revision */
  resumeSession: string | null;
  /** folders outside the workspace the agent may read (files an operator attached); never writable */
  readDirs?: string[];
  /** the rules let this run see and use the screen of the computer the server runs on */
  screen?: boolean;
  /** the rules let this run search the web and open public web pages */
  web?: boolean;
  /** a read-only comparison of the checkout with a reference app, using provider search when `web` is enabled */
  research?: boolean;
  /** the checkout's own Claude Code setup (CLAUDE.md, `.claude`, `.mcp.json`) is as its base branch has it, so the run may load it; never set for a setup the work itself changed */
  projectSetup?: boolean;
  /** Command hooks share the configured slots. Writers without hooks also count toward compiler parallelism. */
  builds?: { slots: number; commands: string[]; concurrentBuilds?: number };
}

export type AgentEvent =
  | { type: 'log'; line: string }
  | { type: 'tool'; name: string; summary: string }
  | { type: 'usage'; usage: Usage };

/** Retry hints parsed from untrusted error text can hold a provider for at most one hour. */
export const MAX_RETRY_AFTER_MS = 3_600_000;

export interface AgentRunResult {
  status: 'succeeded' | 'failed' | 'cancelled' | 'timeout';
  failureClass: FailureClass | null;
  failureDetail: string | null;
  /** provider hint for rate_limit/quota failures */
  retryAfterMs: number | null;
  /** unvalidated; the orchestrator parses it with ROLE_OUTPUT[role] */
  output: unknown;
  usage: Usage;
  sessionRef: string | null;
}

export interface AgentAdapter {
  readonly provider: Provider;
  /** cheap credential/installation probe for the setup checklist; must not spend tokens */
  available(): Promise<{ ok: boolean; detail: string }>;
  run(req: AgentRunRequest, ctx: { signal: AbortSignal; clock?: RunClock; onEvent(e: AgentEvent): void }): Promise<AgentRunResult>;
}

/** The subscription sign-ins a provider's work runs on, and what each has left. */
export interface AccountsPort {
  list(): AgentAccount[];
  /** Reads every account's sign-in and limits again; spends no tokens. */
  refresh(): Promise<void>;
  /** Starts a sign-in in the server's browser, for `id` or for a new account; answers once the page to sign in on is known. Null: no such account. */
  signIn(input: AccountSignIn): Promise<AgentAccount | null>;
  /** The code the sign-in page shows when it was opened on another device. False: that account is not signing in. */
  submitCode(id: string, code: string): boolean;
  /** Signs a registered account out and forgets it. False: no such account, or the computer's own. */
  remove(id: string): Promise<boolean>;
  /** `listener` runs whenever `list()` answers differently. */
  onChange(listener: () => void): void;
  close(): void;
}

/* ───────────── screen control ───────────── */

const point = { x: z.number(), y: z.number() };
/** One thing an agent does with the screen; each is offered to it as a tool named after `action`. Points are pixels of the latest screenshot. */
export const ScreenAction = z.discriminatedUnion('action', [
  z.object({ action: z.literal('screenshot') }).describe('See the screen.'),
  z.object({ action: z.literal('click'), ...point, button: z.enum(['left', 'right', 'middle']).optional(), count: z.number().int().min(1).max(3).optional() }).describe('Click at a point of the latest screenshot. `count` 2 is a double click.'),
  z.object({ action: z.literal('drag'), ...point, toX: z.number(), toY: z.number() }).describe('Press the left button at one point, move to another and let go.'),
  z.object({ action: z.literal('scroll'), ...point, amount: z.number().int() }).describe('Turn the mouse wheel at a point. A positive amount scrolls down.'),
  z.object({ action: z.literal('type'), text: z.string().max(4000) }).describe('Type text into the program in front.'),
  z.object({ action: z.literal('key'), keys: z.string().max(40) }).describe('Press a key or a combination, for example "enter", "ctrl+s" or "alt+f4".'),
  z.object({ action: z.literal('open'), target: z.string().max(500) }).describe('Open a file of the workspace with its program, a program by its name, or a http://localhost address.'),
]);
export type ScreenAction = z.infer<typeof ScreenAction>;

/** The screen, mouse and keyboard of the computer the server runs on, lent to one run at a time. */
export interface ScreenPort {
  available(): { ok: boolean; detail: string };
  /** Does one thing for a run, taking the screen first and waiting while another run has it. Throws with a reason the agent can read. `image` is a PNG in base64. */
  act(runId: string, action: ScreenAction, ctx: { cwd: string; signal: AbortSignal }): Promise<{ text: string; image?: string }>;
  /** The run is over: the next one may have the screen. */
  release(runId: string): void;
  /** The person at the computer took control back from this run. Returns how to stop listening. */
  onTakenBack(listener: (runId: string) => void): () => void;
}

/* ───────────── workspaces + deterministic validation ───────────── */

export interface ValidationCommand {
  name: string;
  run: string;
  required: boolean;
  timeoutMinutes: number;
}
export interface ValidationResult {
  name: string;
  command: string;
  required: boolean;
  status: 'passed' | 'failed' | 'skipped';
  durationMs: number;
  outputTail: string;
}

/** Exact three-stage file fingerprints mapped to previously approved commits in this repository. */
export type ApprovedResolutions = Readonly<Record<string, string>>;
export interface BaseMerge {
  baseSha: string;
  conflicts: string[];
  resumed?: boolean;
  assistance?: { fingerprints: string[]; combined: string[]; reused: string[] };
}
export interface BaseUpdate {
  branch: string;
  headSha: string;
  baseRef: string;
  baseSha: string;
}

export interface WorkspacePort {
  /** A local, read-only preview against pinned heads. Null means Git could not determine the result. */
  predictConflicts?(repo: RepoRef, left: string, right: string): Promise<string[] | null>;
  /**
   * Create or reuse the task's worktree on `branch`, based on `baseRef` (or checked out at `checkoutSha` for PR inspection).
   * `startSha`: a branch that does not exist yet starts at this commit instead of the base branch, for work that continues someone's pull request.
   */
  /** `locations`: more folders a worktree may be in (`storage.locations`): it is made where the most space is free, and moved there from a drive that is nearly full. */
  prepare(input: { taskId: string; repo: RepoRef; cloneUrl: string; authHeader: string | null; baseRef: string; branch: string; checkoutSha?: string; startSha?: string; locations?: readonly string[] }): Promise<{ path: string; baseSha: string; headSha: string }>;
  /** Commit everything in the worktree. Returns null when there is nothing to commit. */
  commitAll(path: string, message: string): Promise<{ sha: string } | null>;
  diff(path: string, baseSha: string): Promise<{ patch: string; files: ChangedFile[] }>;
  /** Changes since the previous review, when the two revisions can be compared locally. */
  revisionPatch?(path: string, previousSha: string, headSha: string): Promise<string | undefined>;
  /** Read a managed task's changes since baseSha, including tracked edits. Refuse a moved head or untracked work. */
  fixReference?(taskId: string, baseSha: string, headSha: string): Promise<string>;
  headSha(path: string): Promise<string>;
  /**
   * The files of the checkout's agent setup (CLAUDE.md, `.claude`, `.mcp.json`, at any depth) that are not as the base branch has them:
   * changed, added or removed since the checkout left `baseSha`, committed or not, ignored by git or not. Empty: the setup is the base branch's own.
   */
  setupChanges(path: string, baseSha: string): Promise<string[]>;
  /** Who wrote the commits after `baseSha` up to `headSha`, as git names them ("Name <email>"), each once, the bot itself left out. */
  authors(path: string, baseSha: string, headSha: string): Promise<string[]>;
  /** Runs commands in the isolated runner. `host` is only for trusted first-party code; contributor code requires `container`. */
  validate(path: string, commands: ValidationCommand[], opts: { runner: 'host' | 'container'; signal: AbortSignal; onLog(line: string): void }): Promise<ValidationResult[]>;
  /**
   * Control-plane only. Must refuse non fast-forward pushes; never force. Without `onto` only a bot branch is pushed.
   * With `onto` the branch is someone else's: refused unless the push only adds commits on top of `onto`, and `onto` is still the branch's head on the remote.
   */
  push(path: string, input: { branch: string; remoteUrl: string; authHeader: string | null; onto?: string }): Promise<{ sha: string }>;
  /** Merges the fetched `baseRef` into the checkout without committing. `conflicts`: the files left with conflict markers. `baseSha`: the base commit that was merged. */
  mergeBase(path: string, baseRef: string, repair?: Omit<BaseUpdate, 'baseRef'> & { approved: ApprovedResolutions }): Promise<BaseMerge>;
  /** For a failed CI revision, merge a newer base into a clean published bot branch. Null leaves the checkout untouched. */
  refreshForCi?(path: string, input: BaseUpdate, approved?: ApprovedResolutions): Promise<BaseMerge | null>;
  /** Fold a proven upstream conflict into an existing bot revision. A cleanly mergeable branch stays untouched. */
  mergeConflictingBase?(path: string, input: BaseUpdate, approved?: ApprovedResolutions): Promise<BaseMerge | null>;
  remove(taskId: string): Promise<void>;
  /** which isolation runners are usable on this host */
  capabilities(): Promise<{ container: boolean; detail: string }>;
  /** Free space where the next worktree would go, in bytes: on the drive that holds the worktrees, or on the roomiest of `locations`. Null when it cannot be told. */
  freeDiskBytes(locations?: readonly string[]): Promise<number | null>;
  /** Free bytes on the task's own volume, which can differ from the next checkout's. */
  worktreeFreeBytes?(taskId: string): Promise<number | null>;
  /** Deletes what git ignores in a task's worktree (build output, installed packages) to win back disk space. The work itself stays, committed or not. */
  reclaim(taskId: string): Promise<void>;
}

/* ───────────── scheduler (pure) ───────────── */

export interface ScopeLock {
  taskId: string;
  repoId: string;
  paths: string[];
}

export interface SchedulerInput {
  /** Live host estimate for concurrent agent builds under the configured ceiling. */
  buildCapacity?: number;
  /** Additional gated writers allowed while the host has sustained build headroom. */
  extraWriters?: number;
  /** First observed wait for an agent slot, independent of status text updates. */
  waitingSince?: ReadonlyMap<string, number>;
  /** Recent grants per repository, for rotation across dispatch passes. */
  writerHistory?: ReadonlyMap<string, { lastStart: number; streak: number }>;
  now: number;
  paused: boolean;
  tasks: Task[];
  repos: Repo[];
  /** runs with status "running" */
  activeRuns: Run[];
  locks: ScopeLock[];
  /** effective policy per repo id */
  policies: Record<string, Policy>;
  /** global policy: source of global concurrency and budgets */
  globalPolicy: Policy;
  spend: { todayUsd: number; monthUsd: number };
  /** provider → epoch ms before which no run may start (rate-limit backoff) */
  providerBackoffUntil: Record<string, number>;
  /** Account snapshots and aggregated outcomes, never credentials or task content. */
  accounts?: readonly AgentAccount[];
  performance?: readonly ModelPerformance[];
  /** free space on the drive with the worktrees, in bytes; missing or null: unknown, and nothing is held back for it */
  freeDiskBytes?: number | null;
  /** task id → epoch ms before which it may not be retried */
  taskNotBefore: Record<string, number>;
  /** tasks someone asked to run now: they do not wait for an agent slot, and still count against it for the others */
  runNow?: readonly string[];
}

export type SchedulerDecision =
  /** start a run: the orchestrator claims it transactionally (lease + locks) or drops the decision */
  | { type: 'start'; taskId: string; stage: TaskState; role: AgentRole; provider: Provider; model: string | null; reasoningEffort?: 'low' | 'medium' | 'high'; routingReason?: string; lockPaths: string[] }
  /** move a task to a waiting/blocked state (or back to queued) with a plain-language reason */
  | { type: 'move'; taskId: string; to: TaskState; reason: string; blockedByTaskIds?: string[] }
  /** no state change: record why a runnable task is not starting yet (no free slot, budget reached, backoff) */
  | { type: 'explain'; taskId: string; reason: string };

export type PlanDispatch = (input: SchedulerInput) => SchedulerDecision[];

/* ───────────── policy engine (pure) ───────────── */

export type PolicyParseResult = { ok: true; policy: Policy } | { ok: false; issues: PolicyIssue[] };

export interface PublicationRequest {
  repo: Repo;
  policy: Policy;
  operation: 'push_branch' | 'create_draft_pr' | 'comment' | 'preflight_comment' | 'merge' | 'delete_branch' | 'ask_reporter';
  branch: string | null;
  base: string | null;
  /** true when GitHub reports the target branch as protected */
  branchProtected: boolean;
  /** for a push to the branch of someone else's pull request: whether it lives in a fork, and whether CraftOps is allowed to push to it */
  theirBranch?: { fork: boolean; writable: boolean };
  /** for that push: the commits only bring a pull request the review approved up to date with its base branch. That needs no `publishing.fixReviewedPrs`. */
  upToDate?: boolean;
  /** for that push: a person asked to have this one pull request fixed here (the `take_over` action). That needs no `publishing.fixReviewedPrs` either. */
  takenOver?: boolean;
  task: Task;
  changedFiles: string[];
  /** required validation results for task.headSha */
  requiredChecksPassed: boolean;
  serverMode: 'demo' | 'live';
}
export interface GateResult {
  allowed: boolean;
  /** every violated rule, plain language; empty when allowed */
  reasons: string[];
}
