-- Open Danmaku 1.1.0 migration (idempotent: safe to run more than once).
-- Only adds indexes used by the hourly-cap / duplicate / after_id queries.
-- The 1.1.0 Worker also runs correctly without this migration (queries just
-- scan more rows), so deploy order is flexible; running it before or right
-- after deploying 1.1.0 is recommended.
--   npx wrangler d1 execute open-danmaku-db --remote --file=./migrations/0001_rate_limit_indexes.sql
CREATE INDEX IF NOT EXISTS idx_danmaku_ip_created ON danmaku(ip_hash, created_at);
CREATE INDEX IF NOT EXISTS idx_danmaku_user_created ON danmaku(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_danmaku_video_id ON danmaku(video_id, id);
