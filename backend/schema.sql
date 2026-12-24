CREATE TABLE IF NOT EXISTS danmaku (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id TEXT NOT NULL,
  time_sec REAL NOT NULL,
  text TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#FFFFFF',
  mode INTEGER NOT NULL DEFAULT 0,
  user_id TEXT NOT NULL,
  ip_hash TEXT NOT NULL,
  status INTEGER NOT NULL DEFAULT 0,
  report_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_danmaku_video_status_time ON danmaku(video_id, status, time_sec);
CREATE INDEX IF NOT EXISTS idx_danmaku_user ON danmaku(user_id);

CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  danmaku_id INTEGER NOT NULL,
  reporter_id TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  UNIQUE(danmaku_id, reporter_id)
);

CREATE TABLE IF NOT EXISTS banned_users (
  subject TEXT PRIMARY KEY,
  reason TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  last_sent_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_danmaku_ip_created ON danmaku(ip_hash, created_at);
CREATE INDEX IF NOT EXISTS idx_danmaku_user_created ON danmaku(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_danmaku_video_id ON danmaku(video_id, id);
