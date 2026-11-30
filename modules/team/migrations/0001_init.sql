CREATE TABLE m_team_teams (
  id TEXT PRIMARY KEY, updated INTEGER NOT NULL,
  name TEXT NOT NULL, note TEXT NOT NULL, archived INTEGER NOT NULL CHECK (archived IN (0,1)),
  source TEXT, source_id TEXT, CHECK ((source IS NULL) = (source_id IS NULL))
) STRICT;
CREATE TABLE m_team_workstreams (
  id TEXT PRIMARY KEY, updated INTEGER NOT NULL, created TEXT NOT NULL,
  team TEXT NOT NULL REFERENCES m_team_teams(id), title TEXT NOT NULL, owner TEXT NOT NULL, target TEXT,
  status TEXT NOT NULL CHECK (status IN ('順利','有風險','卡住','完成')),
  percent INTEGER NOT NULL CHECK (percent BETWEEN 0 AND 100),
  source TEXT, source_id TEXT, CHECK ((source IS NULL) = (source_id IS NULL))
) STRICT;
CREATE TABLE m_team_updates (
  id TEXT PRIMARY KEY, updated INTEGER NOT NULL, posted INTEGER NOT NULL,
  workstream TEXT NOT NULL REFERENCES m_team_workstreams(id), date TEXT NOT NULL, text TEXT NOT NULL,
  status TEXT CHECK (status IN ('順利','有風險','卡住','完成')), percent INTEGER CHECK (percent BETWEEN 0 AND 100),
  source TEXT, source_id TEXT, CHECK ((source IS NULL) = (source_id IS NULL))
) STRICT;
CREATE UNIQUE INDEX m_team_team_source ON m_team_teams(source,source_id) WHERE source IS NOT NULL;
CREATE UNIQUE INDEX m_team_stream_source ON m_team_workstreams(source,source_id) WHERE source IS NOT NULL;
CREATE UNIQUE INDEX m_team_update_source ON m_team_updates(source,source_id) WHERE source IS NOT NULL;
CREATE INDEX m_team_members ON m_team_workstreams(team);
CREATE INDEX m_team_history ON m_team_updates(workstream,date,posted,id);
