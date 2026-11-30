CREATE TABLE m_calendar_events (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  allDay INTEGER NOT NULL CHECK (allDay IN (0,1)),
  start TEXT NOT NULL,
  end TEXT NOT NULL CHECK (end >= start),
  tz TEXT NOT NULL CHECK (tz = 'Asia/Taipei'),
  location TEXT NOT NULL,
  note TEXT NOT NULL,
  repeat TEXT NOT NULL CHECK (repeat IN ('none','daily','weekly','monthly','yearly')),
  until TEXT,
  source TEXT,
  source_id TEXT,
  updated INTEGER NOT NULL,
  CHECK ((source IS NULL) = (source_id IS NULL))
) STRICT;
CREATE UNIQUE INDEX m_calendar_source ON m_calendar_events(source,source_id) WHERE source IS NOT NULL;
