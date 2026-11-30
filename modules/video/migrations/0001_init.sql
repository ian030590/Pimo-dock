CREATE TABLE m_video_videos (
  id TEXT PRIMARY KEY, added INTEGER NOT NULL, updated INTEGER NOT NULL,
  title TEXT NOT NULL, link TEXT NOT NULL, youtube_id TEXT, channel TEXT NOT NULL,
  duration INTEGER CHECK (duration > 0), tags TEXT NOT NULL, note TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('想看','看到一半','看完')),
  position INTEGER CHECK (position IS NULL OR (position >= 0 AND state = '看到一半')),
  rating INTEGER CHECK (rating BETWEEN 1 AND 5), source TEXT, source_id TEXT,
  CHECK ((source IS NULL) = (source_id IS NULL))
) STRICT;
CREATE UNIQUE INDEX m_video_source ON m_video_videos(source,source_id) WHERE source IS NOT NULL;
CREATE TABLE m_video_collections (
  id TEXT PRIMARY KEY, updated INTEGER NOT NULL, name TEXT NOT NULL, note TEXT NOT NULL, videos TEXT NOT NULL
) STRICT;
CREATE TABLE m_video_logs (
  id TEXT PRIMARY KEY, updated INTEGER NOT NULL, video TEXT REFERENCES m_video_videos(id),
  original_video TEXT NOT NULL, title TEXT NOT NULL, date TEXT NOT NULL, note TEXT NOT NULL
) STRICT;
CREATE INDEX m_video_log_video ON m_video_logs(video);
