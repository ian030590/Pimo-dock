CREATE TABLE m_literature_items (key TEXT PRIMARY KEY, version INTEGER NOT NULL, content TEXT NOT NULL);
CREATE TABLE m_literature_collections (key TEXT PRIMARY KEY, version INTEGER NOT NULL, name TEXT NOT NULL);
CREATE TABLE m_literature_meta (id INTEGER PRIMARY KEY CHECK(id=1), user_id TEXT, library_version INTEGER NOT NULL, synced INTEGER NOT NULL, revision TEXT NOT NULL);

-- Module migrations permit json_extract and recursive CTEs.
WITH RECURSIVE items(i, item) AS (
  SELECT 0, json_extract(content,'$.items[0]') FROM m_literature_library
  UNION ALL
  SELECT i+1, json_extract(content,'$.items[' || (i+1) || ']') FROM items, m_literature_library WHERE item IS NOT NULL
)
INSERT INTO m_literature_items SELECT json_extract(item,'$.key'),json_extract(item,'$.version'),item FROM items WHERE item IS NOT NULL;

WITH RECURSIVE collections(i, entry) AS (
  SELECT 0, json_extract(content,'$.collections[0]') FROM m_literature_library
  UNION ALL
  SELECT i+1, json_extract(content,'$.collections[' || (i+1) || ']') FROM collections, m_literature_library WHERE entry IS NOT NULL
)
INSERT INTO m_literature_collections SELECT json_extract(entry,'$.key'),0,json_extract(entry,'$.name') FROM collections WHERE entry IS NOT NULL;

INSERT INTO m_literature_meta SELECT id,NULL,0,json_extract(content,'$.synced'),revision FROM m_literature_library;
DROP TABLE m_literature_library;
