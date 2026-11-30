CREATE TABLE m_todo_projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, note TEXT NOT NULL,
  archived INTEGER NOT NULL CHECK (archived IN (0,1)), updated INTEGER NOT NULL
) STRICT;
CREATE TABLE m_todo_tasks (
  id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES m_todo_projects(id),
  title TEXT NOT NULL, due TEXT, note TEXT NOT NULL,
  done_at INTEGER, position INTEGER NOT NULL, updated INTEGER NOT NULL
) STRICT;
CREATE INDEX m_todo_task_order ON m_todo_tasks(project, due, position);
