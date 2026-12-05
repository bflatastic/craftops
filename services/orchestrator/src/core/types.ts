import type {
  ActionResult,
  ActivityEvent,
  Actor,
  AgentAdapter,
  Change,
  EventQuery,
  GitHubEvent,
  GitHubPort,
  PolicyDocument,
  PolicyValidation,
  PolicyVersion,
  Provider,
  Repo,
  RepoPatch,
  ServerStatus,
  SetupHealth,
  Snapshot,
  TaskAction,
  TaskDetail,
  UsageReport,
  WorkspacePort,
} from '@craftops/contracts';
import type { DemoSeed } from '@craftops/test-fixtures';
import type { Db } from '../db';

/** Everything outside the trusted control plane. Demo mode and tests pass fakes from @craftops/test-fixtures. */
export interface Ports {
  github: GitHubPort;
  adapters: Partial<Record<Provider, AgentAdapter>>;
  workspace: WorkspacePort;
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
  /** paused or not on the very first start (default: paused in live mode). Afterwards the user's last choice is kept across restarts. */
  startPaused?: boolean;
  /** literal credentials of this process (provider keys, webhook secret): masked in everything stored, streamed or published */
  secrets?: string[];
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
  taskDetail(id: string): TaskDetail | null;
  /** Never throws for an illegal action: returns ok=false with a plain-language error. */
  taskAction(id: string, action: TaskAction, actor: Actor): ActionResult;
  /** Global pause/kill switch: stops new dispatch and cancels running runs, keeping their tasks in place. */
  setPaused(paused: boolean, reason: string | null, actor: Actor): ServerStatus;

  events(query: EventQuery): ActivityEvent[];
  usage(days: number): UsageReport;

  policy(repoId: string | null): PolicyDocument;
  validatePolicy(repoId: string | null, yaml: string): PolicyValidation;
  /** Throws PolicyError (see ./index.ts) when invalid. */
  updatePolicy(input: { repoId: string | null; yaml: string; workflowMd?: string; note?: string }, actor: Actor): PolicyDocument;
  policyHistory(repoId: string | null): PolicyVersion[];

  repos(): Repo[];
  patchRepo(id: string, patch: RepoPatch, actor: Actor): Repo | null;
  syncRepos(actor: Actor): Promise<Repo[]>;

  setupHealth(): Promise<SetupHealth>;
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

  /** Run one scheduler + pipeline pass now. Resolves when the decisions are claimed (not when runs finish). */
  tick(): Promise<void>;
  /** Resolves when no run is in flight; for tests. */
  idle(): Promise<void>;
  start(): void;
  /** Graceful shutdown: cancel runs, release nothing durable, close the database. */
  stop(): Promise<void>;
}
