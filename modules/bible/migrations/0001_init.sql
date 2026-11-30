CREATE TABLE m_bible_cycles (start TEXT PRIMARY KEY) STRICT;
INSERT INTO m_bible_cycles VALUES ('2026-11-26');
CREATE TABLE m_bible_entries (
  date TEXT PRIMARY KEY,
  rev INTEGER NOT NULL CHECK (rev > 0),
  content TEXT NOT NULL
) STRICT;
