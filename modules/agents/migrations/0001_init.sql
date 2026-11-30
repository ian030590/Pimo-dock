CREATE TABLE m_agents_profiles (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, note TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), deleted INTEGER NOT NULL DEFAULT 0,
  updated INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX m_agents_profile_name ON m_agents_profiles(name) WHERE deleted=0;
CREATE TABLE m_agents_jobs (
  id TEXT PRIMARY KEY, profile TEXT NOT NULL REFERENCES m_agents_profiles(id),
  title TEXT NOT NULL, instructions TEXT NOT NULL, priority TEXT NOT NULL CHECK(priority IN ('一般','優先')),
  state TEXT NOT NULL CHECK(state IN ('待派工','執行中','完成','失敗','已停止')),
  stopRequested INTEGER NOT NULL CHECK(stopRequested IN (0,1)), created INTEGER NOT NULL,
  claimed INTEGER, finished INTEGER, summary TEXT NOT NULL, log TEXT NOT NULL, updated INTEGER NOT NULL
) STRICT;
CREATE INDEX m_agents_queue ON m_agents_jobs(profile,state,priority,created);
