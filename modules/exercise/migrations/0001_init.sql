CREATE TABLE m_exercise_sessions (
  id TEXT PRIMARY KEY, date TEXT NOT NULL, start TEXT, type TEXT NOT NULL,
  activity TEXT NOT NULL, minutes INTEGER NOT NULL, note TEXT NOT NULL,
  meters INTEGER, sets TEXT NOT NULL CHECK(json_valid(sets)), updated INTEGER NOT NULL
) STRICT;
CREATE INDEX m_exercise_date ON m_exercise_sessions(date, start);
