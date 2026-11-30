CREATE TABLE m_music_tracks (
  id TEXT PRIMARY KEY, updated INTEGER NOT NULL,
  title TEXT NOT NULL, artist TEXT NOT NULL, album TEXT NOT NULL, link TEXT NOT NULL,
  tags TEXT NOT NULL, rating INTEGER CHECK (rating BETWEEN 1 AND 5), note TEXT NOT NULL,
  want INTEGER NOT NULL CHECK (want IN (0,1)), source TEXT, source_id TEXT,
  CHECK ((source IS NULL) = (source_id IS NULL))
) STRICT;
CREATE UNIQUE INDEX m_music_source ON m_music_tracks(source,source_id) WHERE source IS NOT NULL;
CREATE TABLE m_music_playlists (
  id TEXT PRIMARY KEY, updated INTEGER NOT NULL, name TEXT NOT NULL, note TEXT NOT NULL, tracks TEXT NOT NULL
) STRICT;
CREATE TABLE m_music_listens (
  id TEXT PRIMARY KEY, updated INTEGER NOT NULL, track TEXT REFERENCES m_music_tracks(id), original_track TEXT NOT NULL,
  title TEXT NOT NULL, artist TEXT NOT NULL, at INTEGER NOT NULL, note TEXT NOT NULL
) STRICT;
CREATE INDEX m_music_time ON m_music_listens(at);
CREATE INDEX m_music_track ON m_music_listens(track);
CREATE INDEX m_music_history ON m_music_listens(original_track,at);
