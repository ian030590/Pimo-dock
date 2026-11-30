CREATE TABLE m_bible_sync (
  day TEXT PRIMARY KEY, rev INTEGER NOT NULL, destination TEXT NOT NULL,
  summary TEXT NOT NULL, description TEXT NOT NULL, cleared INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending', attempt INTEGER NOT NULL DEFAULT 0,
  reconcile INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, action_id TEXT, error TEXT
) STRICT;
