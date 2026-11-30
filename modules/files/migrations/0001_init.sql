CREATE TABLE m_files_entries (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('Google Drive','Dropbox','pCloud','NAS','本機','其他')),
  path TEXT NOT NULL,
  collection TEXT NOT NULL,
  tags TEXT NOT NULL,
  note TEXT NOT NULL,
  starred INTEGER NOT NULL CHECK (starred IN (0,1)),
  updated INTEGER NOT NULL,
  source TEXT,
  source_id TEXT,
  CHECK ((source IS NULL) = (source_id IS NULL))
) STRICT;
CREATE UNIQUE INDEX m_files_source ON m_files_entries(source,source_id) WHERE source IS NOT NULL;
