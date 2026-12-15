import type {
  AccountsPort,
  ActionResult,
  ActivityEvent,
  Actor,
  AgentAdapter,
  Change,
  ChatAttachment,
  EventQuery,
  GitHubEvent,
  GitHubPort,
  NewTaskBody,
  PolicyDocument,
  PolicyUpdate,
  PolicyValidation,
  PolicyVersion,
  Provider,
  Repo,
  RepoPatch,
  ReferenceApp,
  ScreenPort,
  SendMessageBody,
  ServerStatus,
  SetupHealth,
  Snapshot,
  Task,
  TaskAction,
  SendFixes,
  TaskDetail,
  UsageReport,
  WorkspacePort,
} from '@craftops/contracts';
import type { DemoSeed } from '@craftops/test-fixtures';
import type { Db } from '../db';

/** Everything outside the trusted control plane. Demo mode and tests pass fakes from @craftops/test-fixtures. */
export interface Ports {
  writerCapacity?: (limit: number) => { buildCapacity: number; extraWriters: number };
  github: GitHubPort;
  adapters: Partial<Record<Provider, AgentAdapter>>;
  workspace: WorkspacePort;
  /** the screen of this computer, where there is one to lend to runs; the same object the adapters were given */
  screen?: ScreenPort;
  /** the subscription sign-ins Claude runs on, where it runs on sign-ins; the same object its adapter was given */
  accounts?: AccountsPort;
  /** set by `createDemoPorts`: the data its fakes serve, loaded into an empty database in demo mode */
  demoSeed?: DemoSeed;
}

export interface CoreOptions {
  /** file path, or ':memory:' in tests */
  dbPath: string;
  mode: 'demo' | 'live';
  ports: Ports;
  version: string;
  /** scheduler/reconcile tick; tests pass a small value or drive `tick()` manually with 0 */
  tickMs?: number;
  /** GitHub reconciliation interval */
  reconcileMs?: number;
  /** injectable clock for tests */
  now?: () => number;
  /** paused or not on the very first start (default: not paused; nothing starts by itself anyway until a task is started or a repository is set to automatic). Afterwards the user's last choice is kept across restarts. */
  startPaused?: boolean;
  /** literal credentials of this process (provider keys, webhook secret): masked in everything stored, streamed or published */
  secrets?: string[];
  /** where files attached to chat messages are kept; default: `attachments` next to the database (a temporary folder for ':memory:') */
  attachmentsDir?: string;
}

export interface ChangeBatch {
  seq: number;
  changes: Change[];
}

/**
 * The control-plane core: durable state, scheduler loop, pipeline, reconciliation, policy.
 * Implemented in ./index.ts (`createCore`). The HTTP layer (../http) is the only caller and holds no state of its own
 * beyond devices/sessions, so desktop and mobile always see the same thing.
 *
 * Methods taking an `actor` write an audit event. Methods are synchronous where they only touch SQLite.
 */
export interface Core {
  /** shared handle so the HTTP layer can keep its own tables (namespace "http") in the same file and backup */
  readonly db: Db;

  snapshot(): Snapshot;
  mergedPullRequests(): Task[];
  taskDetail(id: string): TaskDetail | null;
  /** Never throws for an illegal action: returns ok=false with a plain-language error. */
  taskAction(id: string, action: TaskAction, actor: Actor): ActionResult;
  sendFixes(id: string, input: SendFixes, actor: Actor): Promise<ActionResult>;
  /**
   * Adds an operator's message to a task's chat. The implementer reads it when the run in progress has ended, or at once
   * with `now`, which stops that run. A refused message returns ok=false with the reason in plain words.
   */
  sendMessage(id: string, input: SendMessageBody, actor: Actor, author: string): Promise<ActionResult>;
  /** Work a person asks for themselves: a feature or a fix in their own words, or an open issue sent to work. `taskId` is the task. `author` is the name of the device it comes from. */
  createTask(input: NewTaskBody, actor: Actor, author: string): Promise<ActionResult>;
  /** Stops the run in progress so the messages that wait are read at once. */
  sendQueuedNow(id: string, actor: Actor): ActionResult;
  /** Takes back a message no agent has started to read. */
  removeMessage(id: string, messageId: string): ActionResult;
  /** A file attached to a message, with its place on disk; null when there is none. */
  attachment(id: string, messageId: string, index: number): (ChatAttachment & { path: string }) | null;
  /** What a run of the task logged, kept after it ended; null when nothing was kept. */
  runLog(id: string, runId: string): string[] | null;
  /** Global pause/kill switch: stops new dispatch and cancels running runs, keeping their tasks in place. */
  setPaused(paused: boolean, reason: string | null, actor: Actor): ServerStatus;

  events(query: EventQuery): ActivityEvent[];
  usage(days: number): UsageReport;

  policy(repoId: string | null): PolicyDocument;
  validatePolicy(repoId: string | null, yaml: string): PolicyValidation;
  /** Throws PolicyError (see ./index.ts) when invalid. */
  updatePolicy(input: PolicyUpdate & { repoId: string | null }, actor: Actor): PolicyDocument;
  policyHistory(repoId: string | null): PolicyVersion[];

  repos(): Repo[];
  patchRepo(id: string, patch: RepoPatch, actor: Actor): Repo | null;
  syncRepos(actor: Actor): Promise<Repo[]>;
  /** Starts a roadmap task for the repository: its planning documents are read and what is still to build is listed as feature tasks. `taskId` is that task. */
  readRoadmap(repoId: string, actor: Actor, reference?: ReferenceApp): ActionResult;

  setupHealth(): Promise<SetupHealth>;
  /** The sign-ins work runs on, for the HTTP layer to add to and remove from; null where there are none to manage. */
  readonly accounts: AccountsPort | null;
  /** Already signature-verified and normalized. Deduplicates by delivery id; returns false for a duplicate. */
  ingestWebhook(event: GitHubEvent): boolean;
  /** Record an audit event from the HTTP layer (pairing, revocation, …). */
  audit(event: Pick<ActivityEvent, 'type' | 'level' | 'message' | 'actor'> & { data?: Record<string, unknown> }): void;
  backup(destDir: string): Promise<{ path: string; bytes: number }>;

  /** Called with every committed batch, in seq order. */
  onChange(listener: (batch: ChangeBatch) => void): () => void;
  /** Batches after `seq`, or null when they are no longer retained or `seq` is from before this process started (client must refetch the snapshot). */
  changesSince(seq: number): ChangeBatch[] | null;
  /** Sanitized live log lines for running runs. */
  onLog(listener: (taskId: string, runId: string, lines: string[]) => void): () => void;
  /** What the run working on a task has logged so far; null when none is working. */
  liveLog(taskId: string): { runId: string; lines: string[] } | null;

  /** Run one scheduler + pipeline pass now. Resolves when the decisions are claimed (not when runs finish). */
  tick(): Promise<void>;
  /** Resolves when no run is in flight; for tests. */
  idle(): Promise<void>;
  start(): void;
  /** Graceful shutdown: cancel runs, release nothing durable, close the database. */
  stop(): Promise<void>;
}
