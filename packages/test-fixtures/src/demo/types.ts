import type { ActivityEvent, ChangedFile, Check, CiCheck, Finding, Repo, Run, ScopeLock, Task, WorkItem } from '@craftops/contracts';

/** A GitHub-side item plus what the fake workspace/GitHub should serve for it. */
export interface DemoWorkItem {
  repoId: string;
  item: WorkItem;
  /** diff the fake implementer "produces" (issues) or the PR's diff (pull requests) */
  diff: string | null;
  changedFiles: ChangedFile[];
  /** CI checks GitHub reports for the item's head sha */
  ci: CiCheck[];
}

/** Something that happens on the fake GitHub after the demo starts, so the queue keeps moving. */
export type DemoIncoming = { afterSeconds: number; note: string } & (
  | { kind: 'new_item'; work: DemoWorkItem }
  | { kind: 'push'; repoId: string; number: number; headSha: string; diff: string; changedFiles: ChangedFile[] }
  | { kind: 'ci'; repoId: string; number: number; ci: CiCheck[] }
  | { kind: 'merge' | 'close'; repoId: string; number: number }
  | { kind: 'rate_limit'; provider: 'claude' | 'codex'; forSeconds: number }
);

/**
 * Everything demo mode starts from. All rows use the contract shapes and must be mutually consistent
 * (a running run has a task in the matching active state, locks belong to tasks still in the pipeline, …).
 * The core inserts it verbatim into an empty database; the same scheduler and pipeline then run on top.
 */
export interface DemoSeed {
  repos: Repo[];
  tasks: Task[];
  /** finished runs for history/usage, plus at most 2 running AI runs (the slot limit) */
  runs: Run[];
  checks: Check[];
  findings: Finding[];
  /** chronological; the core assigns seq */
  events: Array<Omit<ActivityEvent, 'seq'>>;
  artifacts: Record<string, { diff: string | null; changedFiles: ChangedFile[]; logTail: string[] }>;
  locks: ScopeLock[];
  /** the GitHub-side view of every seeded task, for the fake GitHub port */
  workItems: DemoWorkItem[];
  incoming: DemoIncoming[];
}
