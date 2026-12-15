const TASK_COLUMNS = `
    id TEXT PRIMARY KEY, repo_id TEXT NOT NULL REFERENCES repos(id), kind TEXT NOT NULL, number INTEGER NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL,
    author TEXT NOT NULL, contributor_owned INTEGER NOT NULL, labels TEXT NOT NULL, state TEXT NOT NULL, state_reason TEXT, paused_from TEXT,
    priority INTEGER NOT NULL, complexity TEXT, scope TEXT NOT NULL, depends_on TEXT NOT NULL, "plan" TEXT, base_ref TEXT, base_sha TEXT, branch TEXT,
    head_sha TEXT, validated_sha TEXT, reviewed_sha TEXT, review_verdict TEXT, pr_number INTEGER, pr_url TEXT, revision INTEGER NOT NULL,
    attempts INTEGER NOT NULL, usage TEXT NOT NULL, policy_version INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, version INTEGER NOT NULL`;

/** SQL for a policy's YAML with the values that named the service replaced, in the forms the editors and a person write them. */
const unnamedYaml = (column: string): string =>
  [
    ["'botPrefix: craftops/'", "'botPrefix: agent/'"],
    ["'botPrefix: \"craftops/\"'", "'botPrefix: agent/'"],
    ["'botPrefix: ''craftops/'''", "'botPrefix: agent/'"],
    ["'    - craftops' || char(10)", "'    - agent' || char(10)"],
    ["'\\n\\n_Opened as a draft by CraftOps after validation and an independent review._'", "''"],
    ["'\\n\\n_Opened as a draft by CraftOps. A human must review and merge._'", "''"],
  ].reduce((sql, [from, to]) => `REPLACE(${sql}, ${from}, ${to})`, column);

/** Append-only (see ../db `migrate`). Column names are the snake_case of the contract field names. */
export const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE meta ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL);

  CREATE TABLE repos (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL, default_branch TEXT NOT NULL, enabled INTEGER NOT NULL, mode TEXT NOT NULL,
    priority INTEGER NOT NULL, policy_override TEXT, health TEXT NOT NULL, health_detail TEXT, last_synced_at TEXT,
    UNIQUE (owner, name)
  );

  CREATE TABLE tasks (${TASK_COLUMNS},
    UNIQUE (repo_id, kind, number)
  );
  CREATE INDEX tasks_state ON tasks (state);

  CREATE TABLE runs (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), repo_id TEXT NOT NULL, role TEXT NOT NULL, stage TEXT NOT NULL, provider TEXT NOT NULL,
    model TEXT, status TEXT NOT NULL, failure_class TEXT, failure_detail TEXT, sha TEXT, fencing_token INTEGER NOT NULL, session_ref TEXT,
    last_activity TEXT, usage TEXT NOT NULL, started_at TEXT NOT NULL, heartbeat_at TEXT NOT NULL, ended_at TEXT
  );
  CREATE INDEX runs_task ON runs (task_id);
  CREATE INDEX runs_status ON runs (status);
  CREATE INDEX runs_started ON runs (started_at);

  CREATE TABLE checks (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), sha TEXT NOT NULL, name TEXT NOT NULL, source TEXT NOT NULL, required INTEGER NOT NULL,
    status TEXT NOT NULL, command TEXT, duration_ms REAL, output_tail TEXT, url TEXT, finished_at TEXT
  );
  CREATE INDEX checks_task ON checks (task_id);

  CREATE TABLE findings (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), run_id TEXT NOT NULL, sha TEXT NOT NULL, severity TEXT NOT NULL, file TEXT, line INTEGER,
    title TEXT NOT NULL, rationale TEXT NOT NULL, suggestion TEXT, status TEXT NOT NULL
  );
  CREATE INDEX findings_task ON findings (task_id);

  CREATE TABLE events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, ts TEXT NOT NULL, type TEXT NOT NULL, level TEXT NOT NULL, repo_id TEXT, task_id TEXT, run_id TEXT,
    actor TEXT NOT NULL, message TEXT NOT NULL, data TEXT NOT NULL, correlation_id TEXT
  );
  CREATE INDEX events_task ON events (task_id, seq);

  CREATE TABLE locks (task_id TEXT NOT NULL REFERENCES tasks(id), repo_id TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY (task_id, path));

  CREATE TABLE policy_versions (
    repo_id TEXT, version INTEGER NOT NULL, yaml TEXT NOT NULL, workflow_md TEXT, author TEXT NOT NULL, note TEXT, created_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX policy_versions_key ON policy_versions (COALESCE(repo_id, ''), version);

  CREATE TABLE artifacts (task_id TEXT PRIMARY KEY REFERENCES tasks(id), diff TEXT, changed_files TEXT NOT NULL DEFAULT '[]', log_tail TEXT NOT NULL DEFAULT '[]');

  CREATE TABLE publications (
    task_id TEXT NOT NULL REFERENCES tasks(id), operation TEXT NOT NULL, head_sha TEXT NOT NULL, status TEXT NOT NULL, pr_number INTEGER, pr_url TEXT,
    created_at TEXT NOT NULL, UNIQUE (task_id, operation, head_sha)
  );

  CREATE TABLE webhook_deliveries (delivery_id TEXT PRIMARY KEY, received_at TEXT NOT NULL);

  -- kind: 'provider' (key = provider) or 'task' (key = task id); until = epoch ms
  CREATE TABLE backoffs (kind TEXT NOT NULL, "key" TEXT NOT NULL, until INTEGER NOT NULL, PRIMARY KEY (kind, "key"));
  `,
  // a reopened issue or PR gets a new task row next to its finished one, so (repo, kind, number) is no longer unique
  `
  CREATE TABLE tasks_v2 (${TASK_COLUMNS});
  INSERT INTO tasks_v2 SELECT * FROM tasks;
  DROP TABLE tasks;
  ALTER TABLE tasks_v2 RENAME TO tasks;
  CREATE INDEX tasks_state ON tasks (state);
  CREATE INDEX tasks_item ON tasks (repo_id, kind, number);
  `,
  // the chat with a task: operator messages and what the agents answered
  `
  CREATE TABLE messages (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), role TEXT NOT NULL, agent TEXT, author TEXT NOT NULL, "text" TEXT NOT NULL,
    attachments TEXT NOT NULL, status TEXT NOT NULL, run_id TEXT, created_at TEXT NOT NULL
  );
  CREATE INDEX messages_task ON messages (task_id);
  `,
  // a repository's rule files, as JSON; versioned with its policy
  `ALTER TABLE policy_versions ADD COLUMN rule_files TEXT NOT NULL DEFAULT '[]';`,
  // the service stopped naming itself on GitHub: stored policies move to the new branch prefix (the only one accepted),
  // the new default label, and a pull request text without the name. Old versions too, so restoring one still validates.
  `
  UPDATE policy_versions SET yaml = ${unnamedYaml('yaml')}, workflow_md = REPLACE(REPLACE(workflow_md, '\`craftops\`', '\`agent\`'), '\`craftops/issue-', '\`agent/issue-');
  UPDATE repos SET policy_override = ${unnamedYaml('policy_override')} WHERE policy_override IS NOT NULL;
  `,
  // The user picks the work unless a repository is set to start it by itself. What was already worked on (anything past
  // triage) counts as started and goes on; the rest waits to be picked.
  `
  ALTER TABLE repos ADD COLUMN auto_start INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE tasks ADD COLUMN started_at TEXT;
  UPDATE tasks SET started_at = created_at WHERE id IN (SELECT task_id FROM runs WHERE role != 'triage');
  `,
  // Features taken from a repository's roadmap documents: what each one is to build is kept with its task.
  'ALTER TABLE tasks ADD COLUMN brief TEXT;',
  // A feature can answer an open issue: its pull request then closes it.
  'ALTER TABLE tasks ADD COLUMN closes_issue INTEGER;',
  // When the item was opened on GitHub (asked there for the tasks that are older than this) and when the task ended.
  `
  ALTER TABLE tasks ADD COLUMN opened_at TEXT;
  ALTER TABLE tasks ADD COLUMN finished_at TEXT;
  UPDATE tasks SET finished_at = updated_at WHERE state IN ('completed', 'cancelled', 'superseded', 'closed');
  `,
  // What each run did, step by step (the tail of its log), kept after it ends: the chat shows it with what the agent reported.
  `
  CREATE TABLE run_logs (run_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, lines TEXT NOT NULL);
  CREATE INDEX run_logs_task ON run_logs (task_id);
  `,
  // The courses an agent's question offers the operator to choose from, as JSON.
  "ALTER TABLE messages ADD COLUMN choices TEXT NOT NULL DEFAULT '[]';",
  // Opt-in reference research and its current scan. Existing repositories remain opted out.
  `ALTER TABLE repos ADD COLUMN parity TEXT;
   ALTER TABLE repos ADD COLUMN parity_status TEXT;`,
  'ALTER TABLE tasks ADD COLUMN plan_request TEXT;',
];
