CREATE TABLE m_notes_entries (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  tags TEXT NOT NULL,
  pinned INTEGER NOT NULL CHECK (pinned IN (0,1)),
  updated INTEGER NOT NULL
) STRICT;
