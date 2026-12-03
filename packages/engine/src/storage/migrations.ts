/** Forward-only migrations (§21.1). Index i migrates schema v(i) → v(i+1). Never edit a shipped entry. */
export const MIGRATIONS: string[] = [
  /* v1: M0 foundations */ `
  CREATE TABLE workspace (id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE engine_instances (id TEXT PRIMARY KEY, pid INTEGER NOT NULL, started_at TEXT NOT NULL, heartbeat_at TEXT NOT NULL, stopped_at TEXT);

  CREATE TABLE tasks (
    id TEXT PRIMARY KEY, ws TEXT NOT NULL REFERENCES workspace(id), title TEXT NOT NULL, goal TEXT NOT NULL,
    status TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, policy_profile TEXT NOT NULL,
    preapprove_json TEXT NOT NULL DEFAULT '[]', verify_command TEXT, max_steps INTEGER NOT NULL,
    step_count INTEGER NOT NULL DEFAULT 0, verify_attempts INTEGER NOT NULL DEFAULT 0,
    owner_engine TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, result TEXT, error TEXT
  );
  CREATE INDEX tasks_status ON tasks(status);
  CREATE TABLE agents (id TEXT PRIMARY KEY, task TEXT NOT NULL REFERENCES tasks(id), kind TEXT NOT NULL, model_role TEXT NOT NULL, state TEXT NOT NULL);
  CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, task TEXT NOT NULL REFERENCES tasks(id), step TEXT, role TEXT NOT NULL, parts_json TEXT NOT NULL, at TEXT NOT NULL);
  CREATE INDEX messages_task ON messages(task, id);
  CREATE TABLE steps (
    id TEXT PRIMARY KEY, task TEXT NOT NULL REFERENCES tasks(id), agent TEXT NOT NULL, idx INTEGER NOT NULL, kind TEXT NOT NULL,
    status TEXT NOT NULL, ledger_entry TEXT, checkpoint TEXT, started_at TEXT NOT NULL, ended_at TEXT
  );
  CREATE INDEX steps_task ON steps(task, idx);
  CREATE TABLE tool_calls (
    id TEXT PRIMARY KEY, task TEXT NOT NULL, step TEXT NOT NULL, call_id TEXT NOT NULL, tool TEXT NOT NULL, args_json TEXT NOT NULL,
    status TEXT NOT NULL, summary TEXT, data_ref TEXT, result_tokens INTEGER, duration_ms INTEGER, cache_hit INTEGER NOT NULL DEFAULT 0, at TEXT NOT NULL
  );
  CREATE INDEX tool_calls_task ON tool_calls(task);
  CREATE TABLE approvals (id TEXT PRIMARY KEY, task TEXT NOT NULL, tool TEXT NOT NULL, args_json TEXT NOT NULL, action_class TEXT NOT NULL, status TEXT NOT NULL, decision_by TEXT, at TEXT NOT NULL);
  CREATE TABLE checkpoints (id TEXT PRIMARY KEY, task TEXT NOT NULL, step TEXT, files_json TEXT NOT NULL, at TEXT NOT NULL);

  CREATE TABLE ledger_entries (
    id TEXT PRIMARY KEY, at TEXT NOT NULL, ws TEXT, task TEXT, agent TEXT, step TEXT, role TEXT NOT NULL,
    provider TEXT NOT NULL, model TEXT NOT NULL, router_reason TEXT,
    input_tokens INTEGER NOT NULL DEFAULT 0, cached_input_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0, reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL, latency_ms INTEGER, status TEXT NOT NULL, usage_source TEXT NOT NULL,
    provider_usage_json TEXT, provider_response_id TEXT, context_breakdown_json TEXT, tool_tokens_json TEXT, error TEXT
  );
  CREATE INDEX ledger_task ON ledger_entries(task);
  CREATE TABLE budgets (
    id TEXT PRIMARY KEY, scope TEXT NOT NULL, scope_id TEXT NOT NULL, soft_usd REAL, hard_usd REAL, soft_tokens INTEGER, hard_tokens INTEGER,
    action_on_hard TEXT NOT NULL DEFAULT 'pause', UNIQUE(scope, scope_id)
  );
  CREATE TABLE budget_events (id TEXT PRIMARY KEY, budget TEXT NOT NULL, at TEXT NOT NULL, kind TEXT NOT NULL, data_json TEXT NOT NULL);

  CREATE TABLE events (id TEXT PRIMARY KEY, topic TEXT NOT NULL, ws TEXT NOT NULL, task TEXT, agent TEXT, step TEXT, at TEXT NOT NULL, seq INTEGER NOT NULL, causation TEXT, data_json TEXT NOT NULL);
  CREATE INDEX events_ws_seq ON events(ws, seq);
  CREATE TABLE event_seq (ws TEXT PRIMARY KEY, seq INTEGER NOT NULL);
  CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, ws TEXT NOT NULL, topic TEXT NOT NULL, event_id TEXT NOT NULL, data_json TEXT NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL);

  CREATE TABLE spans (
    span_id TEXT PRIMARY KEY, trace_id TEXT NOT NULL, parent_span_id TEXT, name TEXT NOT NULL, kind INTEGER NOT NULL,
    start_ns TEXT NOT NULL, end_ns TEXT NOT NULL, status_code INTEGER NOT NULL, status_message TEXT, attributes_json TEXT NOT NULL, events_json TEXT NOT NULL
  );
  CREATE INDEX spans_trace ON spans(trace_id);

  CREATE TABLE blob_refs (hash TEXT NOT NULL, owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL, PRIMARY KEY (hash, owner_kind, owner_id));
  CREATE TABLE sandboxes (id TEXT PRIMARY KEY, provider TEXT NOT NULL, ws TEXT NOT NULL, owner_engine TEXT NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL, destroyed_at TEXT, labels_json TEXT NOT NULL);
  `,
  /* v2: M1 index v0 (§11.3), artifacts (§5.6), checkpoint restores (§20.3) */ `
  CREATE TABLE idx_files (ws TEXT NOT NULL, path TEXT NOT NULL, hash TEXT NOT NULL, lang TEXT NOT NULL, size INTEGER NOT NULL, lines INTEGER NOT NULL, is_test INTEGER NOT NULL, indexed_at TEXT NOT NULL, PRIMARY KEY (ws, path));
  CREATE TABLE idx_symbols (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ws TEXT NOT NULL, path TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL,
    qualified_name TEXT NOT NULL, line INTEGER NOT NULL, end_line INTEGER NOT NULL, signature TEXT NOT NULL, exported INTEGER NOT NULL
  );
  CREATE INDEX idx_symbols_name ON idx_symbols(ws, name);
  CREATE INDEX idx_symbols_path ON idx_symbols(ws, path);
  CREATE TABLE idx_imports (ws TEXT NOT NULL, path TEXT NOT NULL, spec TEXT NOT NULL, resolved TEXT);
  CREATE INDEX idx_imports_path ON idx_imports(ws, path);
  CREATE INDEX idx_imports_resolved ON idx_imports(ws, resolved);
  CREATE VIRTUAL TABLE idx_chunks USING fts5(ws UNINDEXED, path UNINDEXED, start_line UNINDEXED, end_line UNINDEXED, symbol, terms, body, tokenize = 'unicode61');
  CREATE TABLE idx_generation (ws TEXT PRIMARY KEY, gen INTEGER NOT NULL);
  CREATE TABLE artifacts (id TEXT PRIMARY KEY, task TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, data_json TEXT NOT NULL, at TEXT NOT NULL);
  CREATE INDEX artifacts_task ON artifacts(task);
  CREATE TABLE checkpoint_restores (id TEXT PRIMARY KEY, task TEXT NOT NULL, target TEXT NOT NULL, files_json TEXT NOT NULL, at TEXT NOT NULL);
  `,
  /* v3: code graph v0 call-site edges (§11.5). Clears index rows so every file is re-extracted with refs. */ `
  CREATE TABLE idx_refs (ws TEXT NOT NULL, path TEXT NOT NULL, line INTEGER NOT NULL, name TEXT NOT NULL, caller TEXT NOT NULL);
  CREATE INDEX idx_refs_name ON idx_refs(ws, name);
  CREATE INDEX idx_refs_path ON idx_refs(ws, path);
  DELETE FROM idx_files; DELETE FROM idx_symbols; DELETE FROM idx_imports; DELETE FROM idx_chunks;
  `,
  /* v4: workspace egress allowlist (F-SBX-3, §16.5) */ `
  CREATE TABLE egress_allow (ws TEXT NOT NULL, host TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (ws, host));
  `,
  /* v5: local-first chunk embeddings (F-IDX-6, §12.3), content-addressed. Clears index rows so every file is re-embedded. */ `
  CREATE TABLE idx_embeddings (hash TEXT PRIMARY KEY, model TEXT NOT NULL, dim INTEGER NOT NULL, vec BLOB NOT NULL);
  CREATE TABLE idx_vectors (ws TEXT NOT NULL, path TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, symbol TEXT NOT NULL, hash TEXT NOT NULL);
  CREATE INDEX idx_vectors_path ON idx_vectors(ws, path);
  DELETE FROM idx_files; DELETE FROM idx_symbols; DELETE FROM idx_imports; DELETE FROM idx_chunks; DELETE FROM idx_refs;
  `,
  /* v6: domain extractors (F-IDX-5, §11.7): routes, db tables, config keys (names only, never values). Clears index rows to re-extract. */ `
  CREATE TABLE idx_routes (ws TEXT NOT NULL, path TEXT NOT NULL, line INTEGER NOT NULL, method TEXT NOT NULL, route TEXT NOT NULL, handler TEXT NOT NULL, framework TEXT NOT NULL);
  CREATE INDEX idx_routes_path ON idx_routes(ws, path);
  CREATE TABLE idx_tables (ws TEXT NOT NULL, path TEXT NOT NULL, line INTEGER NOT NULL, name TEXT NOT NULL, source TEXT NOT NULL, columns_json TEXT NOT NULL);
  CREATE INDEX idx_tables_path ON idx_tables(ws, path);
  CREATE TABLE idx_config (ws TEXT NOT NULL, path TEXT NOT NULL, line INTEGER NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL);
  CREATE INDEX idx_config_path ON idx_config(ws, path);
  DELETE FROM idx_files; DELETE FROM idx_symbols; DELETE FROM idx_imports; DELETE FROM idx_chunks; DELETE FROM idx_refs; DELETE FROM idx_vectors;
  `,
  /* v7: per-workspace trust and the explicit `local-os` light-mode opt-in (SEC-1, §16.2). NULL = untrusted, full isolation. */ `
  ALTER TABLE workspace ADD COLUMN trust_json TEXT;
  `,
  /* v8: audit log record shape of §26.5 (category, actor, action, resource, decision, rule id) covered by the hash (hash_v 2; older rows keep hash_v 1),
     and append-only enforcement (SEC-9): UPDATE and DELETE on audit_log abort. */ `
  ALTER TABLE audit_log ADD COLUMN hash_v INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE audit_log ADD COLUMN category TEXT;
  ALTER TABLE audit_log ADD COLUMN actor TEXT;
  ALTER TABLE audit_log ADD COLUMN action TEXT;
  ALTER TABLE audit_log ADD COLUMN resource TEXT;
  ALTER TABLE audit_log ADD COLUMN decision TEXT;
  ALTER TABLE audit_log ADD COLUMN rule_id TEXT;
  CREATE INDEX audit_log_category ON audit_log(category);
  CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
  CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
  `,
  /* v9: every tool invocation, including read-only, denied and interrupted calls, owns a durable checkpoint. */ `
  ALTER TABLE tool_calls ADD COLUMN checkpoint TEXT REFERENCES checkpoints(id);
  INSERT INTO checkpoints (id, task, step, files_json, at)
    SELECT 'ckpt_legacy_' || id, task, step, '[]', at FROM tool_calls;
  UPDATE tool_calls SET checkpoint = 'ckpt_legacy_' || id;
  CREATE TRIGGER tool_call_checkpoint_required BEFORE INSERT ON tool_calls WHEN NEW.checkpoint IS NULL
    BEGIN SELECT RAISE(ABORT, 'tool call requires checkpoint'); END;
  `,
  /* v10: R1.3 durable activity ancestry and M1 single-workspace write leases. */ `
  ALTER TABLE agents ADD COLUMN parent TEXT;
  ALTER TABLE agents ADD COLUMN parent_call TEXT;
  ALTER TABLE agents ADD COLUMN started_at TEXT;
  ALTER TABLE agents ADD COLUMN ended_at TEXT;
  ALTER TABLE steps ADD COLUMN detail_json TEXT;
  CREATE TABLE activity_leases (
    id TEXT PRIMARY KEY, ws TEXT NOT NULL, task TEXT NOT NULL, holder TEXT NOT NULL, tool_call TEXT NOT NULL,
    globs_json TEXT NOT NULL, mode TEXT NOT NULL, state TEXT NOT NULL, acquired_at TEXT NOT NULL,
    heartbeat TEXT NOT NULL, expires_at TEXT NOT NULL, released_at TEXT
  );
  CREATE UNIQUE INDEX activity_lease_workspace ON activity_leases(ws) WHERE state = 'held';
  CREATE INDEX activity_leases_task ON activity_leases(task);
  `,
  /* v11: R1.9 per-tool egress allowlists (F-SBX-3); tool '' = the whole workspace, 'mcp:<server>' = that tool only. */ `
  CREATE TABLE egress_allow_v11 (ws TEXT NOT NULL, tool TEXT NOT NULL DEFAULT '', host TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (ws, tool, host));
  INSERT INTO egress_allow_v11 (ws, tool, host, at) SELECT ws, '', host, at FROM egress_allow;
  DROP TABLE egress_allow;
  ALTER TABLE egress_allow_v11 RENAME TO egress_allow;
  `,
  /* v12: R1.13 semantic chunk vectors (F-IDX-6, §12.3). Vectors live in idx_embeddings keyed by sha256(model + chunk text); this maps chunks to them per model, so models coexist and a model change re-embeds lazily. */ `
  CREATE TABLE idx_sem_vectors (ws TEXT NOT NULL, path TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, symbol TEXT NOT NULL, model TEXT NOT NULL, hash TEXT NOT NULL);
  CREATE INDEX idx_sem_vectors_path ON idx_sem_vectors(ws, path, model);
  `,
  /* v13: R1.27 terminal history (F-TRM-1, §19.2). One row per finished shell command, FTS over command + output tail. */ `
  CREATE TABLE term_commands (
    id INTEGER PRIMARY KEY, ws TEXT NOT NULL, terminal TEXT NOT NULL, kind TEXT NOT NULL, label TEXT NOT NULL,
    command TEXT NOT NULL, exit_code INTEGER, cwd TEXT, started_at TEXT NOT NULL, ended_at TEXT NOT NULL, output TEXT NOT NULL
  );
  CREATE INDEX term_commands_ws ON term_commands(ws, id);
  CREATE VIRTUAL TABLE term_fts USING fts5(command, output, content = 'term_commands', content_rowid = 'id', tokenize = 'unicode61');
  CREATE TRIGGER term_commands_ai AFTER INSERT ON term_commands BEGIN
    INSERT INTO term_fts(rowid, command, output) VALUES (NEW.id, NEW.command, NEW.output);
  END;
  `,
  /* v14: R1.29 shadow git checkpoints (F-GIT-2, §20.3): the shadow.git commit holding the step's pre-images. */ `
  ALTER TABLE checkpoints ADD COLUMN shadow_commit TEXT;
  `,
  /* v15: R1.33 session and org budgets (FR-32, F-TOK-2, §29.6): ledger rows carry the Engine session; budgets record who set them. */ `
  ALTER TABLE ledger_entries ADD COLUMN session TEXT;
  CREATE INDEX ledger_session ON ledger_entries(session);
  ALTER TABLE budgets ADD COLUMN source TEXT NOT NULL DEFAULT 'user';
  `,
];
