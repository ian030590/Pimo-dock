CREATE TABLE m_research_topics (
  id TEXT PRIMARY KEY,
  updated INTEGER NOT NULL,
  content TEXT NOT NULL CHECK (json_valid(content))
) STRICT;
