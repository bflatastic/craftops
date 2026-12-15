import { randomUUID } from 'node:crypto';
import type { SQLInputValue, SQLOutputValue, StatementSync } from 'node:sqlite';
import { NOTICE_STATES, RuleFiles, ZERO_USAGE, canTransition, isMergedPullRequest, isParked, isTerminal, taskRef } from '@craftops/contracts';
import type { ActivityEvent, Actor, Change, ChangedFile, ChatMessage, Check, EventQuery, Finding, PolicyVersion, Repo, RuleFile, Run, ScopeLock, Task, TaskState } from '@craftops/contracts';
import { tx } from '../db';
import type { Db } from '../db';
import type { ChangeBatch } from './types';

export const SYSTEM: Actor = { kind: 'system', id: 'craftops' };
/** A task nothing has happened to yet: what a new one is made from, with what it is and where it comes from. */
export const FRESH_TASK = {
  brief: null, closesIssue: null, contributorOwned: false, labels: [], state: 'discovered', stateReason: null, pausedFrom: null, startedAt: null, complexity: null, scope: [], dependsOn: [], plan: null,
  baseRef: null, baseSha: null, branch: null, headSha: null, validatedSha: null, reviewedSha: null, reviewVerdict: null, prNumber: null, prUrl: null, revision: 0, attempts: 0, usage: ZERO_USAGE, openedAt: null, finishedAt: null,
} satisfies Partial<Task>;
const RETAINED_BATCHES = 500;
/** a task that left the pipeline no longer reserves files */
const releasesLocks = (state: TaskState) => isTerminal(state) || isParked(state);

type Row = Record<string, SQLOutputValue>;
type Kind = 'v' | 'bool' | 'json';
const snake = (name: string) => name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

/** Maps a contract object to a table whose columns are the snake_case field names. */
function table<T extends object>(name: string, fields: { [K in keyof T]-?: Kind }, key = 'id') {
  const entries = Object.entries(fields) as Array<[keyof T & string, Kind]>;
  const cols = entries.map(([field]) => `"${snake(field)}"`);
  return {
    name,
    withNulls: (...keys: (keyof T)[]) => entries.map(([field], i) => keys.includes(field) ? `NULL AS ${cols[i]}` : cols[i]).join(', '),
    upsert: `INSERT INTO ${name} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) ON CONFLICT("${key}") DO UPDATE SET ${cols.map((c) => `${c} = excluded.${c}`).join(', ')}`,
    toRow: (obj: T): SQLInputValue[] =>
      entries.map(([field, kind]) => {
        const value = obj[field] as unknown;
        if (kind === 'json') return value == null ? null : JSON.stringify(value);
        if (kind === 'bool') return value ? 1 : 0;
        return (value ?? null) as SQLInputValue;
      }),
    fromRow: (row: Row): T =>
      Object.fromEntries(
        entries.map(([field, kind]) => {
          const value = row[snake(field)];
          return [field, kind === 'json' && value !== null ? JSON.parse(value as string) : kind === 'bool' ? value === 1 : value];
        }),
      ) as T,
  };
}
type Table<T extends object> = ReturnType<typeof table<T>>;

const T = {
  repos: table<Repo>('repos', { id: 'v', owner: 'v', name: 'v', defaultBranch: 'v', enabled: 'bool', mode: 'v', autoStart: 'bool', priority: 'v', policyOverride: 'v', health: 'v', healthDetail: 'v', lastSyncedAt: 'v', parity: 'json', parityStatus: 'json' }),
  tasks: table<Task>('tasks', {
    id: 'v', repoId: 'v', kind: 'v', number: 'v', title: 'v', brief: 'v', planRequest: 'v', closesIssue: 'v', url: 'v', author: 'v', contributorOwned: 'bool', labels: 'json', state: 'v', stateReason: 'v', pausedFrom: 'v', startedAt: 'v',
    priority: 'v', complexity: 'v', scope: 'json', dependsOn: 'json', plan: 'v', baseRef: 'v', baseSha: 'v', branch: 'v', headSha: 'v', validatedSha: 'v', reviewedSha: 'v',
    reviewVerdict: 'v', prNumber: 'v', prUrl: 'v', revision: 'v', attempts: 'v', usage: 'json', policyVersion: 'v', createdAt: 'v', updatedAt: 'v', openedAt: 'v', finishedAt: 'v', version: 'v',
  }),
  runs: table<Run>('runs', {
    id: 'v', taskId: 'v', repoId: 'v', role: 'v', stage: 'v', provider: 'v', model: 'v', status: 'v', failureClass: 'v', failureDetail: 'v', sha: 'v', fencingToken: 'v',
    sessionRef: 'v', lastActivity: 'v', usage: 'json', startedAt: 'v', heartbeatAt: 'v', endedAt: 'v',
  }),
  checks: table<Check>('checks', { id: 'v', taskId: 'v', sha: 'v', name: 'v', source: 'v', required: 'bool', status: 'v', command: 'v', durationMs: 'v', outputTail: 'v', url: 'v', finishedAt: 'v' }),
  findings: table<Finding>('findings', { id: 'v', taskId: 'v', runId: 'v', sha: 'v', severity: 'v', file: 'v', line: 'v', title: 'v', rationale: 'v', suggestion: 'v', status: 'v' }),
  // seq is NULL on insert, so SQLite assigns the next one
  messages: table<ChatMessage>('messages', { id: 'v', taskId: 'v', role: 'v', agent: 'v', author: 'v', text: 'v', attachments: 'json', choices: 'json', status: 'v', runId: 'v', createdAt: 'v' }),
  events: table<Omit<ActivityEvent, 'seq'> & { seq: number | null }>('events', { seq: 'v', id: 'v', ts: 'v', type: 'v', level: 'v', repoId: 'v', taskId: 'v', runId: 'v', actor: 'json', message: 'v', data: 'json', correlationId: 'v' }, 'seq'),
};

export interface Artifact {
  diff: string | null;
  changedFiles: ChangedFile[];
  logTail: string[];
}
export interface Publication {
  taskId: string;
  operation: string;
  headSha: string;
  status: 'pending' | 'done';
  prNumber: number | null;
  prUrl: string | null;
}
export interface PolicyRow extends PolicyVersion {
  workflowMd: string | null;
  ruleFiles: RuleFile[];
}
export type EventInput = Pick<ActivityEvent, 'type' | 'message'> & Partial<Pick<ActivityEvent, 'level' | 'repoId' | 'taskId' | 'runId' | 'actor' | 'data' | 'correlationId'>>;
export type TaskPatch = Partial<Omit<Task, 'id' | 'state' | 'pausedFrom' | 'version' | 'updatedAt'>>;
export interface TransitionInput {
  reason?: string | null;
  actor?: Actor;
  patch?: TaskPatch;
  runId?: string | null;
  /** evidence ids and other structured context for the audit record */
  data?: Record<string, unknown>;
}

/**
 * item_closed: the tracked issue or PR was seen closed (so seeing it open again is a reopen).
 * covered_by: number of the maintainer PR this task was set aside for.
 * duplicate_of: id of the task that triage set this one aside for as its duplicate.
 * foreign_head: a commit on the bot's branch that CraftOps did not make; it is inspected read-only, never built on.
 * chat_taken: id of the newest operator message the task was already sent back to the implementer for.
 * fix_base: someone else's pull request carries commits of ours that are not pushed yet; this is the commit on GitHub they sit on.
 * fix_commits: JSON list of our commits on someone else's pull request since its author last pushed.
 * fix_gave_up: the commit of someone else's pull request that CraftOps stopped trying to fix; it is left to its author.
 * fix_up_to_date: set while our commits on someone else's pull request only bring it up to date with its base branch (the review approved it).
 * conflict: the commit of a waiting pull request that GitHub said conflicts with its base branch; each commit is acted on once.
 * ci_failed: the commit of a reviewed pull request whose failed CI checks were acted on (a fix started, or the comment names them), followed by their names; each set is acted on once.
 * up_to_date_rounds: how often the task's pull request was brought up to date with its base branch; that costs no revision and has its own limit.
 * question: the comment that asks the reporter of the task's issue for what is missing, as the agent wrote it.
 * questions: how often that reporter was asked; there is a limit to it.
 * continues: the commit of someone's pull request that this task's own branch starts from; its pull request replaces theirs and credits them.
 * taken_over: when a person asked to have this pull request of someone else fixed here; it stands in for `publishing.fixReviewedPrs` for this task.
 * parity_auto: this comparison was scheduled with permission to start its findings. Revoked on opt-out.
 * reviewed_paths: file names from a contributor PR's reviewed diff. Used only for scheduling.
 */
export type TaskNote = 'item_closed' | 'covered_by' | 'duplicate_of' | 'foreign_head' | 'marked_ready' | 'merge_refused' | 'chat_taken' | 'first_contact' | 'fix_base' | 'fix_commits' | 'fix_gave_up' | 'fix_up_to_date' | 'fix_transfer' | 'conflict' | 'repair_window' | 'resolution_candidates' | 'up_to_date_rounds' | 'ci_skipped' | 'ci_failed' | 'question' | 'questions' | 'commit_title' | 'description' | 'run_now' | 'taken_over' | 'continues' | 'follow_up' | 'followed_from' | 'parity_auto' | 'reviewed_paths' | 'preflight' | 'merge_probe';

export type Store = ReturnType<typeof createStore>;

export function createStore(db: Db, now: () => number) {
  const statements = new Map<string, StatementSync>();
  const sql = (text: string): StatementSync => {
    let statement = statements.get(text);
    if (!statement) statements.set(text, (statement = db.prepare(text)));
    return statement;
  };
  const iso = () => new Date(now()).toISOString();
  const select = <R extends object>(t: Table<R>, rest = '', ...params: SQLInputValue[]): R[] => (sql(`SELECT * FROM ${t.name} ${rest}`).all(...params) as Row[]).map(t.fromRow);
  const first = <R extends object>(t: Table<R>, rest: string, ...params: SQLInputValue[]): R | null => select(t, `${rest} LIMIT 1`, ...params)[0] ?? null;
  const put = <R extends object>(t: Table<R>, obj: R) => sql(t.upsert).run(...t.toRow(obj));

  const meta = {
    get: (key: string): string | null => ((sql('SELECT "value" FROM meta WHERE "key" = ?').get(key) as { value: string } | undefined)?.value ?? null),
    set: (key: string, value: string) => void sql('INSERT INTO meta ("key", "value") VALUES (?, ?) ON CONFLICT("key") DO UPDATE SET "value" = excluded."value"').run(key, value),
    delete: (key: string) => void sql('DELETE FROM meta WHERE "key" = ?').run(key),
  };
  /** Facts about one task that the task contract has no field for. */
  const note = {
    get: (kind: TaskNote, taskId: string): string | null => meta.get(`${kind}:${taskId}`),
    set: (kind: TaskNote, taskId: string, value: string | null) => (value === null ? meta.delete(`${kind}:${taskId}`) : meta.set(`${kind}:${taskId}`, value)),
    /** the ids of the tasks that carry the note */
    tasks: (kind: TaskNote): string[] => (sql('SELECT "key" FROM meta WHERE "key" >= ? AND "key" < ?').all(`${kind}:`, `${kind};`) as Array<{ key: string }>).map((row) => row.key.slice(kind.length + 1)),
  };

  /* ───── change feed ───── */
  // a new process starts a new feed: every client that was connected to the previous one refetches the snapshot
  const bootSeq = Number(meta.get('seq') ?? 0) + 1;
  let seq = bootSeq;
  meta.set('seq', String(seq));
  let pending: Change[] = [];
  let depth = 0;
  let batching = 0;
  const batches: ChangeBatch[] = [];
  const listeners = new Set<(batch: ChangeBatch) => void>();
  const changed = (change: Change) => void pending.push(change);
  const changeKey = (c: Change) => `${c.entity}:${'id' in c.data ? c.data.id : ''}`;

  function flush(): void {
    if (depth || batching || !pending.length) return;
    // one copy per entity: the latest
    const latest = new Map<string, Change>();
    for (const change of [...pending, ...feed.derived(pending)]) latest.set(changeKey(change), change);
    pending = [];
    const batch: ChangeBatch = { seq: ++seq, changes: [...latest.values()] };
    meta.set('seq', String(seq));
    batches.push(batch);
    if (batches.length > RETAINED_BATCHES) batches.shift();
    for (const listener of listeners) {
      try {
        listener(batch);
      } catch {
        // a broken subscriber must not break the control plane
      }
    }
  }

  /** One IMMEDIATE transaction; re-entrant. Changes are published after commit and dropped on rollback. */
  function write<R>(fn: () => R): R {
    if (depth) return fn();
    const mark = pending.length;
    depth++;
    try {
      return tx(db, fn);
    } catch (error) {
      pending.length = mark;
      throw error;
    } finally {
      depth--;
      flush();
    }
  }
  /** Publishes everything written inside `fn` as a single change batch. */
  function batch<R>(fn: () => R): R {
    batching++;
    try {
      return fn();
    } finally {
      batching--;
      flush();
    }
  }

  const feed = {
    /** extra changes implied by a batch (server status, usage); set by the core */
    derived: (_changes: Change[]): Change[] => [],
    seq: () => seq,
    since(after: number): ChangeBatch[] | null {
      if (after < bootSeq || after > seq) return null;
      if (after === seq) return [];
      const oldest = batches[0];
      if (!oldest || after < oldest.seq - 1) return null;
      return batches.filter((b) => b.seq > after);
    },
    subscribe(listener: (batch: ChangeBatch) => void): () => void {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };

  /* ───── events ───── */
  function addEvent(input: EventInput): ActivityEvent {
    const row = { seq: null, id: randomUUID(), ts: iso(), level: 'info' as const, repoId: null, taskId: null, runId: null, actor: SYSTEM, data: {}, correlationId: null, ...input };
    const stored: ActivityEvent = { ...row, seq: Number(put(T.events, row).lastInsertRowid) };
    changed({ entity: 'event', data: stored });
    return stored;
  }
  function events(query: Partial<EventQuery> & { limit: number }): ActivityEvent[] {
    const filters: Array<[string, SQLInputValue | undefined]> = [
      ['seq < ?', query.before], ['task_id = ?', query.taskId], ['repo_id = ?', query.repoId], ['type = ?', query.type], ['level = ?', query.level],
      ['correlation_id = ?', query.correlationId], ['instr(type, ?) = 1', query.typePrefix],
    ];
    const active = filters.filter(([, value]) => value !== undefined);
    const clauses = [...(query.notices ? [`type = 'task.transition' AND json_extract(data, '$.to') IN (${NOTICE_STATES.map((state) => `'${state}'`).join(', ')})`] : []), ...active.map(([clause]) => clause)];
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return select(T.events, `${where} ORDER BY seq DESC LIMIT ?`, ...active.map(([, value]) => value!), query.limit) as ActivityEvent[];
  }

  /* ───── tasks ───── */
  /** Read full history on demand without loading long plans and briefs into the list. */
  const mergeQuery = `SELECT ${T.tasks.withNulls('plan', 'brief')} FROM tasks
    WHERE state IN ('completed', 'closed') AND (kind = 'pr_review' OR pr_number IS NOT NULL)`;
  function mergedPullRequests(): Task[] {
    const latest = (a: Task, b: Task) => (b.finishedAt ?? '').localeCompare(a.finishedAt ?? '') || a.id.localeCompare(b.id);
    const unique = new Map<string, Task>();
    for (const row of sql(mergeQuery).iterate()) {
      const task = T.tasks.fromRow(row);
      if (!isMergedPullRequest(task)) continue;
      // A review and its originating task may both track the same PR. Prefer the completed task.
      const key = `${task.repoId}#${task.prNumber ?? task.number}`;
      const prior = unique.get(key);
      if (!prior || (prior.state === task.state ? latest(task, prior) < 0 : task.state === 'completed')) unique.set(key, task);
    }
    return [...unique.values()].sort(latest);
  }
  const task = (id: string) => first(T.tasks, 'WHERE id = ?', id);
  function saveTask(next: Task): Task {
    const stored = { ...next, planRequest: next.planRequest ?? null, version: next.version + 1, updatedAt: iso() };
    put(T.tasks, stored);
    changed({ entity: 'task', data: stored });
    return stored;
  }
  const mustTask = (id: string): Task => {
    const found = task(id);
    if (!found) throw new Error(`Unknown task ${id}`);
    return found;
  };
  const updateTask = (id: string, patch: TaskPatch): Task => write(() => saveTask({ ...mustTask(id), ...patch }));

  /**
   * The only way a task changes state. Checks the state machine, then writes the task and its audit record together.
   * An illegal transition throws before anything is written.
   */
  function transition(id: string, to: TaskState, input: TransitionInput = {}): Task {
    return write(() => {
      const current = mustTask(id);
      if (!canTransition(current.state, to)) throw new Error(`Illegal transition ${current.state} → ${to} for task ${id}`);
      const reason = input.reason ?? null;
      const next = saveTask({ ...current, ...input.patch, state: to, stateReason: reason, pausedFrom: to === 'paused' ? current.state : null, ...(isTerminal(to) && { finishedAt: iso() }) });
      if (current.kind === 'pr_review' && (isTerminal(to) || to === 'changes_requested')) note.set('fix_transfer', id, null);
      if (current.kind === 'pr_review' && (isTerminal(to) || to === 'queued')) note.set('preflight', id, null);
      if (releasesLocks(to)) unlock(id);
      addEvent({
        type: 'task.transition', level: to === 'failed' ? 'error' : to === 'blocked' ? 'warn' : 'info', repoId: next.repoId, taskId: id, runId: input.runId ?? null, actor: input.actor ?? SYSTEM,
        message: `${taskRef(next)} ${current.state} → ${to}${reason ? `: ${reason}` : ''}`, data: { from: current.state, to, reason, ...input.data },
      });
      return next;
    });
  }

  /* ───── chat ───── */
  /** Clients refetch a task's detail when its version moves, so every chat write moves it. */
  const touch = (taskId: string) => void saveTask(mustTask(taskId));
  const chat = {
    of: (taskId: string): ChatMessage[] => select(T.messages, 'WHERE task_id = ? ORDER BY rowid', taskId),
    /** operator messages no run has answered yet, oldest first */
    queued: (taskId: string): ChatMessage[] => select(T.messages, "WHERE task_id = ? AND status = 'queued' ORDER BY rowid", taskId),
    /** ids of the tasks that have one */
    waiting: (): string[] => (sql("SELECT DISTINCT task_id FROM messages WHERE status = 'queued'").all() as Array<{ task_id: string }>).map((row) => row.task_id),
    add: (input: Omit<ChatMessage, 'id' | 'createdAt' | 'choices'> & { id?: string; choices?: ChatMessage['choices'] }): ChatMessage =>
      write(() => {
        const message: ChatMessage = { id: randomUUID(), createdAt: iso(), choices: [], ...input };
        put(T.messages, message);
        touch(message.taskId);
        return message;
      }),
    /** `runId` reads everything queued now. The messages stay queued until it answers: a run that fails leaves them for the next. */
    take: (taskId: string, runId: string) =>
      write(() => {
        if (sql("UPDATE messages SET run_id = ? WHERE task_id = ? AND status = 'queued'").run(runId, taskId).changes) touch(taskId);
      }),
    answered: (taskId: string, runId: string) =>
      write(() => {
        if (sql("UPDATE messages SET status = 'delivered' WHERE task_id = ? AND run_id = ? AND status = 'queued'").run(taskId, runId).changes) touch(taskId);
      }),
    /** Takes a queued message back. Null when there is no such message. */
    remove: (taskId: string, id: string): ChatMessage | null =>
      write(() => {
        const message = first(T.messages, "WHERE id = ? AND task_id = ? AND status = 'queued'", id, taskId);
        if (!message) return null;
        sql('DELETE FROM messages WHERE id = ?').run(id);
        touch(taskId);
        return message;
      }),
  };

  /* ───── runs ───── */
  function saveRun(run: Run): Run {
    put(T.runs, run);
    changed({ entity: 'run', data: run });
    return run;
  }
  /** Compare-and-set on the lease: applies `patch` only while the run is still running under the same fencing token. */
  function casRun(run: Pick<Run, 'id' | 'fencingToken'>, patch: Partial<Run>): Run | null {
    return write(() => {
      const current = first(T.runs, 'WHERE id = ?', run.id);
      if (!current || current.status !== 'running' || current.fencingToken !== run.fencingToken) return null;
      return saveRun({ ...current, ...patch });
    });
  }
  const nextFencingToken = (): number => {
    const token = Number(meta.get('fencing') ?? 0) + 1;
    meta.set('fencing', String(token));
    return token;
  };

  /* ───── locks ───── */
  function locks(): ScopeLock[] {
    const byTask = new Map<string, ScopeLock>();
    for (const row of sql('SELECT task_id, repo_id, path FROM locks').all() as Array<{ task_id: string; repo_id: string; path: string }>) {
      const lock = byTask.get(row.task_id) ?? { taskId: row.task_id, repoId: row.repo_id, paths: [] };
      lock.paths.push(row.path);
      byTask.set(row.task_id, lock);
    }
    return [...byTask.values()];
  }
  const lock = (owner: Pick<Task, 'id' | 'repoId'>, paths: string[]) => {
    for (const path of paths) sql('INSERT OR IGNORE INTO locks (task_id, repo_id, path) VALUES (?, ?, ?)').run(owner.id, owner.repoId, path);
  };
  const unlock = (id: string) => void sql('DELETE FROM locks WHERE task_id = ?').run(id);

  /* ───── evidence + artifacts ───── */
  /** For scheduling only. Avoid loading the entire patch and log for a path comparison. */
  const changedPaths = (task: Task): string[] => {
    if (task.kind === 'pr_review') return JSON.parse(note.get('reviewed_paths', task.id) ?? '[]');
    const row = sql('SELECT changed_files FROM artifacts WHERE task_id = ?').get(task.id);
    return row ? (JSON.parse(String(row.changed_files)) as ChangedFile[]).map((file) => file.path) : [];
  };
  const artifact = (taskId: string): Artifact => {
    const row = sql('SELECT diff, changed_files, log_tail FROM artifacts WHERE task_id = ?').get(taskId) as { diff: string | null; changed_files: string; log_tail: string } | undefined;
    return row ? { diff: row.diff, changedFiles: JSON.parse(row.changed_files), logTail: JSON.parse(row.log_tail) } : { diff: null, changedFiles: [], logTail: [] };
  };
  const setArtifact = (taskId: string, patch: Partial<Artifact>) => {
    const next = { ...artifact(taskId), ...patch };
    sql('INSERT INTO artifacts (task_id, diff, changed_files, log_tail) VALUES (?, ?, ?, ?) ON CONFLICT(task_id) DO UPDATE SET diff = excluded.diff, changed_files = excluded.changed_files, log_tail = excluded.log_tail')
      .run(taskId, next.diff, JSON.stringify(next.changedFiles), JSON.stringify(next.logTail));
  };
  /** What a run logged (its tail): the task's latest for the Logs tab, and every run's own for its steps in the chat. */
  const runLog = {
    keep: (taskId: string, runId: string, lines: readonly string[]) => {
      setArtifact(taskId, { logTail: [...lines] });
      sql('INSERT INTO run_logs (run_id, task_id, lines) VALUES (?, ?, ?) ON CONFLICT(run_id) DO UPDATE SET lines = excluded.lines').run(runId, taskId, JSON.stringify(lines));
    },
    of: (taskId: string, runId: string): string[] | null => {
      const row = sql('SELECT lines FROM run_logs WHERE run_id = ? AND task_id = ?').get(runId, taskId) as { lines: string } | undefined;
      return row ? JSON.parse(row.lines) : null;
    },
    /** ids of the task's runs whose log was kept */
    kept: (taskId: string): string[] => (sql('SELECT run_id FROM run_logs WHERE task_id = ?').all(taskId) as Array<{ run_id: string }>).map((row) => row.run_id),
  };
  /** Replaces the checks of one source for one commit, so evidence is never duplicated. */
  const setChecks = (taskId: string, sha: string, source: Check['source'], checks: Array<Omit<Check, 'id' | 'taskId' | 'sha' | 'source'>>): Check[] =>
    write(() => {
      sql('DELETE FROM checks WHERE task_id = ? AND sha = ? AND source = ?').run(taskId, sha, source);
      return checks.map((check) => {
        const stored: Check = { ...check, id: randomUUID(), taskId, sha, source };
        put(T.checks, stored);
        return stored;
      });
    });
  /** Closes what is open on a task: the next review reports again what it still sees, and a follow-up task takes the rest on. */
  const closeFindings = (taskId: string): void => void sql("UPDATE findings SET status = 'addressed' WHERE task_id = ? AND status = 'open'").run(taskId);
  /** Findings of an earlier review are closed by the next one. */
  const setFindings = (taskId: string, runId: string, sha: string, findings: Array<Omit<Finding, 'id' | 'taskId' | 'runId' | 'sha' | 'status'>>): Finding[] =>
    write(() => {
      closeFindings(taskId);
      return findings.map((finding) => {
        const stored: Finding = { ...finding, id: randomUUID(), taskId, runId, sha, status: 'open' };
        put(T.findings, stored);
        return stored;
      });
    });

  /* ───── publications ───── */
  const publicationOf = (row: Row | undefined): Publication | null =>
    row ? { taskId: row.task_id as string, operation: row.operation as string, headSha: row.head_sha as string, status: row.status as Publication['status'], prNumber: row.pr_number as number | null, prUrl: row.pr_url as string | null } : null;
  const publications = {
    get: (taskId: string, operation: string, headSha: string) => publicationOf(sql('SELECT * FROM publications WHERE task_id = ? AND operation = ? AND head_sha = ?').get(taskId, operation, headSha) as Row | undefined),
    /** Idempotent: the unique key makes a second intent for the same commit a no-op. */
    begin: (taskId: string, operation: string, headSha: string) =>
      void sql("INSERT OR IGNORE INTO publications (task_id, operation, head_sha, status, created_at) VALUES (?, ?, ?, 'pending', ?)").run(taskId, operation, headSha, iso()),
    done: (taskId: string, operation: string, headSha: string, pr: { number: number; url: string } | null) =>
      void sql("UPDATE publications SET status = 'done', pr_number = ?, pr_url = ? WHERE task_id = ? AND operation = ? AND head_sha = ?").run(pr?.number ?? null, pr?.url ?? null, taskId, operation, headSha),
    drop: (taskId: string, operation: string, headSha: string) => void sql('DELETE FROM publications WHERE task_id = ? AND operation = ? AND head_sha = ?').run(taskId, operation, headSha),
    pending: (operation: string) => (sql("SELECT * FROM publications WHERE status = 'pending' AND operation = ?").all(operation) as Row[]).map((row) => publicationOf(row)!),
  };

  /* ───── backoffs ───── */
  const backoffs = {
    all(kind: 'provider' | 'task'): Record<string, number> {
      return Object.fromEntries((sql('SELECT "key", until FROM backoffs WHERE kind = ?').all(kind) as Array<{ key: string; until: number }>).map((row) => [row.key, row.until]));
    },
    set: (kind: 'provider' | 'task', key: string, until: number) =>
      void sql('INSERT INTO backoffs (kind, "key", until) VALUES (?, ?, ?) ON CONFLICT(kind, "key") DO UPDATE SET until = excluded.until').run(kind, key, until),
    clear: (kind: 'provider' | 'task', key: string) => void sql('DELETE FROM backoffs WHERE kind = ? AND "key" = ?').run(kind, key),
    prune: () => void sql('DELETE FROM backoffs WHERE until <= ?').run(now()),
  };

  /* ───── policy versions ───── */
  const policyRow = (row: Row): PolicyRow => ({ repoId: row.repo_id as string | null, version: row.version as number, yaml: row.yaml as string, workflowMd: row.workflow_md as string | null, ruleFiles: RuleFiles.parse(JSON.parse(row.rule_files as string)), author: row.author as string, note: row.note as string | null, createdAt: row.created_at as string });
  const policies = {
    latest: (repoId: string | null): PolicyRow | null => {
      const row = sql('SELECT * FROM policy_versions WHERE repo_id IS ? ORDER BY version DESC LIMIT 1').get(repoId) as Row | undefined;
      return row ? policyRow(row) : null;
    },
    history: (repoId: string | null): PolicyRow[] => (sql('SELECT * FROM policy_versions WHERE repo_id IS ? ORDER BY version DESC').all(repoId) as Row[]).map(policyRow),
    add(input: Omit<PolicyRow, 'version' | 'createdAt'>): PolicyRow {
      const row: PolicyRow = { ...input, version: (policies.latest(input.repoId)?.version ?? 0) + 1, createdAt: iso() };
      sql('INSERT INTO policy_versions (repo_id, version, yaml, workflow_md, rule_files, author, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(row.repoId, row.version, row.yaml, row.workflowMd, JSON.stringify(row.ruleFiles), row.author, row.note, row.createdAt);
      return row;
    },
  };

  return {
    db, sql, iso, meta, note, write, batch, feed, changed,
    event: (input: EventInput): ActivityEvent => write(() => addEvent(input)),
    events,
    task, mustTask, updateTask, transition,
    insertTask: (input: Omit<Task, 'version' | 'updatedAt'>): Task => write(() => saveTask({ ...input, version: 0, updatedAt: '' })),
    /** The task and everything that points at it: runs (so its cost too), evidence, chat, events and notes. */
    deleteTask: (id: string): void =>
      write(() => {
        for (const name of ['findings', 'checks', 'artifacts', 'run_logs', 'publications', 'messages', 'locks', 'events', 'runs']) sql(`DELETE FROM ${name} WHERE task_id = ?`).run(id);
        sql(`DELETE FROM backoffs WHERE kind = 'task' AND "key" = ?`).run(id);
        // task notes are meta rows keyed "<note>:<task id>"
        sql(`DELETE FROM meta WHERE "key" LIKE '%:' || ?`).run(id);
        sql('DELETE FROM tasks WHERE id = ?').run(id);
        changed({ entity: 'task_deleted', data: { id } });
      }),
    tasks: (): Task[] => select(T.tasks, 'ORDER BY created_at, id'),
    mergedPullRequests,
    recentlyFinishedTasks: (limit: number): Task[] => select(T.tasks, "WHERE state IN ('completed', 'cancelled', 'superseded', 'closed') ORDER BY finished_at DESC LIMIT ?", limit),
    openTasks: (filter?: Pick<Task, 'repoId' | 'kind'>): Task[] =>
      select(T.tasks, `WHERE state NOT IN ('completed', 'cancelled', 'superseded', 'closed') ${filter ? 'AND repo_id = ? AND kind = ?' : ''} ORDER BY created_at, id`, ...(filter ? [filter.repoId, filter.kind] : [])),
    /** One task per issue or PR: the newest row (a reopened item leaves its finished task behind). */
    tasksIn: (repoId: string): Task[] =>
      select(T.tasks, 'AS t WHERE repo_id = ? AND rowid = (SELECT MAX(rowid) FROM tasks WHERE repo_id = t.repo_id AND kind = t.kind AND number = t.number) ORDER BY created_at, id', repoId),
    tasksOfItem: (repoId: string, kind: Task['kind'], number: number): number => (sql('SELECT COUNT(*) AS n FROM tasks WHERE repo_id = ? AND kind = ? AND number = ?').get(repoId, kind, number) as { n: number }).n,
    tasksInState: (state: TaskState): Task[] => select(T.tasks, 'WHERE state = ?', state),
    taskCount: (): number => (sql('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n,

    repo: (id: string) => first(T.repos, 'WHERE id = ?', id),
    repos: (): Repo[] => select(T.repos, 'ORDER BY owner, name'),
    parityRepos: (): Repo[] => select(T.repos, 'WHERE enabled = 1 AND parity IS NOT NULL'),
    saveRepo: (repo: Repo): Repo => write(() => {
      put(T.repos, repo);
      changed({ entity: 'repo', data: repo });
      return repo;
    }),

    insertRun: (run: Run): Run => write(() => saveRun(run)),
    saveRun: (run: Run): Run => write(() => saveRun(run)),
    casRun, nextFencingToken,
    run: (id: string) => first(T.runs, 'WHERE id = ?', id),
    runningRuns: (): Run[] => select(T.runs, "WHERE status = 'running' ORDER BY started_at"),
    runsOf: (taskId: string): Run[] => select(T.runs, 'WHERE task_id = ? ORDER BY started_at DESC, fencing_token DESC', taskId),
    recentRuns: (limit: number): Run[] => select(T.runs, "WHERE status != 'running' ORDER BY started_at DESC LIMIT ?", limit),
    heartbeat: (run: Pick<Run, 'id' | 'fencingToken'>) => void sql("UPDATE runs SET heartbeat_at = ? WHERE id = ? AND status = 'running' AND fencing_token = ?").run(iso(), run.id, run.fencingToken),

    locks, lock, unlock,
    checksOf: (taskId: string): Check[] => select(T.checks, 'WHERE task_id = ? ORDER BY rowid', taskId),
    findingsOf: (taskId: string): Finding[] => select(T.findings, 'WHERE task_id = ? ORDER BY rowid', taskId),
    setChecks, setFindings, closeFindings, artifact, setArtifact, changedPaths, runLog, chat,
    publications, backoffs, policies,

    /** false when this delivery was already recorded */
    recordDelivery: (deliveryId: string): boolean => sql('INSERT OR IGNORE INTO webhook_deliveries (delivery_id, received_at) VALUES (?, ?)').run(deliveryId, iso()).changes === 1,

    /** Raw inserts for seed data: no version bump, no change feed. */
    seed: {
      repo: (repo: Repo) => void put(T.repos, repo),
      task: (t: Task) => void put(T.tasks, t),
      run: (run: Run) => void put(T.runs, run),
      check: (check: Check) => void put(T.checks, check),
      finding: (finding: Finding) => void put(T.findings, finding),
      event: (e: Omit<ActivityEvent, 'seq'>) => void put(T.events, { ...e, seq: null }),
    },
  };
}
