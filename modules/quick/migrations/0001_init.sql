CREATE TABLE m_quick_entries (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('todo', 'expense', 'food', 'exercise')),
  text TEXT NOT NULL,
  label TEXT NOT NULL,
  amount_milli INTEGER CHECK (amount_milli BETWEEN 1 AND 9007199254740991),
  day TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  done_at INTEGER,
  CHECK (kind = 'todo' OR (amount_milli IS NOT NULL AND done_at IS NULL))
) STRICT;
CREATE INDEX m_quick_day ON m_quick_entries(day);
CREATE INDEX m_quick_done ON m_quick_entries(kind, done_at);
