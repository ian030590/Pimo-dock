export const migrations = [
  {
    id: 1,
    sql: `
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE TABLE setup_tokens (hash TEXT PRIMARY KEY, expires INTEGER NOT NULL, recovery INTEGER NOT NULL) STRICT;
      CREATE TABLE credentials (id TEXT PRIMARY KEY, public_key BLOB NOT NULL, counter INTEGER NOT NULL, transports TEXT NOT NULL) STRICT;
      CREATE TABLE challenges (id TEXT PRIMARY KEY, challenge TEXT NOT NULL, kind TEXT NOT NULL, binding TEXT NOT NULL, expires INTEGER NOT NULL) STRICT;
      CREATE TABLE recovery_codes (hash TEXT PRIMARY KEY, salt TEXT NOT NULL) STRICT;
      CREATE TABLE sessions (hash TEXT PRIMARY KEY, idle INTEGER NOT NULL, expires INTEGER NOT NULL, step_up INTEGER NOT NULL DEFAULT 0) STRICT;
      CREATE TABLE agents (id TEXT PRIMARY KEY, name TEXT NOT NULL, hash TEXT UNIQUE NOT NULL, actions TEXT NOT NULL, revoked INTEGER) STRICT;
      CREATE UNIQUE INDEX active_agent_name ON agents(name) WHERE revoked IS NULL;
      CREATE TABLE module_state (id TEXT PRIMARY KEY, enabled INTEGER NOT NULL) STRICT;
      CREATE TABLE module_migrations (module_id TEXT NOT NULL, name TEXT NOT NULL, checksum TEXT NOT NULL, PRIMARY KEY(module_id, name)) STRICT;
      CREATE TABLE vault (id TEXT PRIMARY KEY, version INTEGER NOT NULL, sealed TEXT NOT NULL, updated INTEGER NOT NULL) STRICT;
      CREATE TABLE actions (
        id TEXT PRIMARY KEY, actor TEXT NOT NULL, name TEXT NOT NULL, risk TEXT NOT NULL, state TEXT NOT NULL,
        payload TEXT NOT NULL, payload_hash TEXT NOT NULL, summary TEXT NOT NULL, request_key TEXT,
        created INTEGER NOT NULL, due INTEGER, result TEXT, error TEXT, undo_data TEXT, undo_state TEXT,
        UNIQUE(actor, request_key)
      ) STRICT;
      CREATE INDEX actions_due ON actions(state, due);
      CREATE TABLE audit (
        seq INTEGER PRIMARY KEY, time INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL,
        risk TEXT NOT NULL, transition TEXT NOT NULL, payload_hash TEXT, summary TEXT NOT NULL, mac TEXT NOT NULL
      ) STRICT;
      CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'append only'); END;
      CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'append only'); END;
      CREATE TABLE audit_head (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), seq INTEGER NOT NULL, mac TEXT NOT NULL, signature TEXT NOT NULL) STRICT;
    `
  },
  {
    id: 2,
    sql: `
      ALTER TABLE credentials ADD COLUMN created INTEGER;
      ALTER TABLE credentials ADD COLUMN last_used INTEGER;
      ALTER TABLE setup_tokens RENAME COLUMN recovery TO purpose;
      PRAGMA secure_delete = ON;
      UPDATE actions SET result = CASE
        WHEN risk = 'read' OR length(CAST(result AS BLOB)) > 65536 THEN NULL
        ELSE pm_seal_action_result(id, result)
      END WHERE result IS NOT NULL;
      PRAGMA user_version = 2;
    `
  },
  {
    id: 3,
    sql: `
      CREATE TABLE deployments (
        sha TEXT PRIMARY KEY, digest TEXT NOT NULL, title TEXT NOT NULL, version TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 1,
        action_id TEXT UNIQUE REFERENCES actions(id),
        state TEXT NOT NULL CHECK (state IN ('received','approved','activating','live','rolled_back','failed')),
        received_at INTEGER NOT NULL, approved_at INTEGER, updated_at INTEGER NOT NULL, reason TEXT
      ) STRICT;
      CREATE TRIGGER deployment_received AFTER INSERT ON actions
      WHEN NEW.name = 'system.deploy.activate' AND NEW.actor = 'system:delivery'
      BEGIN
        UPDATE deployments SET action_id = NEW.id
          WHERE sha = substr(NEW.request_key, 1, 40) AND NEW.request_key = sha || ':' || attempt AND action_id IS NULL;
      END;
      CREATE TRIGGER deployment_approved AFTER UPDATE OF state ON actions
      WHEN NEW.name = 'system.deploy.activate' AND NEW.actor = 'system:delivery' AND NEW.state = 'scheduled'
      BEGIN
        UPDATE deployments SET state = 'approved', approved_at = CAST(unixepoch('subsec') * 1000 AS INTEGER),
          updated_at = CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE action_id = NEW.id;
      END;
      CREATE TRIGGER deployment_declined AFTER UPDATE OF state ON actions
      WHEN NEW.name = 'system.deploy.activate' AND NEW.state IN ('rejected','cancelled','expired','failed','needs_attention')
      BEGIN
        UPDATE deployments SET state = 'failed', updated_at = CAST(unixepoch('subsec') * 1000 AS INTEGER),
          reason = '候選版本的核可或上線憑證未完成。'
          WHERE action_id = NEW.id AND state IN ('received','approved');
      END;
      PRAGMA user_version = 3;
    `
  },
  {
    id: 4,
    sql: `
      DELETE FROM sessions WHERE MIN(idle, expires) <= unixepoch('subsec') * 1000;
      UPDATE sessions SET idle = CAST(unixepoch('subsec') * 1000 AS INTEGER) + 180 * 86400000;
      ALTER TABLE sessions DROP COLUMN expires;
      ALTER TABLE sessions ADD COLUMN bank_until INTEGER NOT NULL DEFAULT 0;
      PRAGMA user_version = 4;
    `
  },
  {
    id: 5,
    sql: `
      CREATE TABLE automation_grants (
        id TEXT PRIMARY KEY, actor TEXT NOT NULL, actions TEXT NOT NULL, purpose TEXT NOT NULL,
        destination TEXT NOT NULL, scope_hash TEXT NOT NULL, enabled INTEGER NOT NULL,
        created INTEGER NOT NULL, revoked INTEGER
      ) STRICT;
      PRAGMA user_version = 5;
    `
  },
  {
    id: 6,
    sql: `
      CREATE TABLE push_devices (
        id TEXT PRIMARY KEY, endpoint_hash TEXT UNIQUE, sealed TEXT NOT NULL, label TEXT NOT NULL,
        created INTEGER NOT NULL, last_ok INTEGER, last_error TEXT
      ) STRICT;
      CREATE TABLE push_attempts (
        action_id TEXT NOT NULL REFERENCES actions(id) ON DELETE CASCADE, device_id TEXT NOT NULL,
        PRIMARY KEY(action_id, device_id)
      ) STRICT;
      PRAGMA user_version = 6;
    `
  },
  {
    id: 7,
    sql: `
      ALTER TABLE deployments ADD COLUMN release_created_at INTEGER;
      PRAGMA user_version = 7;
    `
  },
  {
    id: 8,
    sql: `
      CREATE TABLE agent_chats (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, cwd TEXT NOT NULL, mode TEXT NOT NULL,
        state TEXT NOT NULL, detail TEXT, lastText TEXT NOT NULL, updated INTEGER NOT NULL, rev INTEGER NOT NULL DEFAULT 1,
        archived INTEGER NOT NULL DEFAULT 0, agentSessionId TEXT, transcriptPath TEXT
      ) STRICT;
      CREATE TABLE agent_events (chat TEXT NOT NULL REFERENCES agent_chats, seq INTEGER NOT NULL, key TEXT, item TEXT NOT NULL,
        PRIMARY KEY(chat,seq), UNIQUE(chat,key)) STRICT;
      CREATE TABLE agent_prompts (id TEXT PRIMARY KEY, chat TEXT NOT NULL REFERENCES agent_chats, kind TEXT NOT NULL,
        data TEXT NOT NULL, state TEXT NOT NULL, reason TEXT) STRICT;
      CREATE INDEX agent_prompt_state ON agent_prompts(chat,state);
      CREATE TABLE agent_commands (id TEXT PRIMARY KEY, chat TEXT NOT NULL REFERENCES agent_chats, type TEXT NOT NULL,
        payload TEXT NOT NULL, delivered INTEGER, ok INTEGER, error TEXT) STRICT;
      CREATE INDEX agent_command_due ON agent_commands(delivered) WHERE ok IS NULL;
      CREATE TABLE agent_screens (chat TEXT PRIMARY KEY REFERENCES agent_chats, text TEXT NOT NULL) STRICT;
      PRAGMA user_version = 8;
    `
  },
  {
    id: 9,
    sql: `
      CREATE TABLE agent_images (id TEXT PRIMARY KEY, chat TEXT REFERENCES agent_chats, data BLOB NOT NULL, created INTEGER NOT NULL) STRICT;
      CREATE INDEX agent_image_chat ON agent_images(chat,created);
      PRAGMA user_version = 9;
    `
  },
  {
    id: 10,
    sql: `
      CREATE TABLE rag_documents (key TEXT PRIMARY KEY, hash TEXT NOT NULL, paper TEXT NOT NULL,
        attachments TEXT NOT NULL, status TEXT NOT NULL, wanted INTEGER NOT NULL, indexed TEXT NOT NULL DEFAULT '[]') STRICT;
      CREATE TABLE rag_chunks (id INTEGER PRIMARY KEY, key TEXT NOT NULL REFERENCES rag_documents ON DELETE CASCADE,
        attachment TEXT, page INTEGER, text TEXT NOT NULL) STRICT;
      CREATE INDEX rag_chunk_key ON rag_chunks(key);
      CREATE VIRTUAL TABLE rag_fts USING fts5(tokens, tokenize='porter unicode61');
      CREATE TABLE rag_jobs (id TEXT PRIMARY KEY, topic TEXT NOT NULL, kind TEXT NOT NULL, engine TEXT NOT NULL,
        scope TEXT NOT NULL, prompt TEXT NOT NULL, context TEXT NOT NULL, stage TEXT NOT NULL, status TEXT NOT NULL,
        created INTEGER NOT NULL, lease TEXT, expires INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
        passages TEXT NOT NULL DEFAULT '[]', result TEXT, save_key TEXT, error TEXT) STRICT;
      CREATE INDEX rag_topic_jobs ON rag_jobs(topic,created);
      PRAGMA user_version = 10;
    `
  }
];
