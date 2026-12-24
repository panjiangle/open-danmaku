import { test } from "node:test";
import assert from "node:assert/strict";

import worker from "../src/worker.js";
import {
  sanitizeText,
  checkSpamText,
  parseAllowedVideoPrefixes,
  isVideoIdAllowed,
  parseAfterId,
  parseFetchLimit,
  hashIp,
} from "../src/lib.js";

/* ---------------- In-memory D1 mock ----------------
 * Pattern-matches the SQL shapes worker.js issues. It is a test double for
 * behaviour, not a SQL engine: if worker.js changes its queries, extend the
 * matching here.
 */

function likeToRegExp(pattern) {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*");
  return new RegExp(`^${escaped}$`);
}

class FakeStatement {
  constructor(db, sql) {
    this.db = db;
    this.sql = sql.replace(/\s+/g, " ").trim();
    this.args = [];
  }
  bind(...args) {
    this.args = args;
    return this;
  }
  async first() {
    const rows = this.db.execute(this.sql, this.args).rows;
    return rows.length ? rows[0] : null;
  }
  async all() {
    return { results: this.db.execute(this.sql, this.args).rows };
  }
  async run() {
    const { changes, lastRowId } = this.db.execute(this.sql, this.args);
    return { meta: { changes, last_row_id: lastRowId ?? null } };
  }
}

class FakeDB {
  constructor() {
    this.danmaku = [];
    this.reports = [];
    this.banned = new Map();
    this.rateLimits = new Map();
    this.nextDanmakuId = 1;
  }
  prepare(sql) {
    return new FakeStatement(this, sql);
  }
  async batch(statements) {
    const out = [];
    for (const stmt of statements) out.push(await stmt.run());
    return out;
  }
  seedDanmaku(overrides = {}) {
    const row = {
      id: this.nextDanmakuId++,
      video_id: "hanime1:abc123",
      time_sec: 10,
      text: "hello",
      color: "#FFFFFF",
      mode: 0,
      user_id: "user_seed_1",
      ip_hash: "a".repeat(24),
      status: 0,
      report_count: 0,
      created_at: Date.now(),
      ...overrides,
    };
    if (row.id >= this.nextDanmakuId) this.nextDanmakuId = row.id + 1;
    this.danmaku.push(row);
    return row;
  }
  execute(sql, args) {
    const done = (rows = [], changes = 0, lastRowId = null) => ({ rows, changes, lastRowId });

    if (sql.startsWith("SELECT subject FROM banned_users")) {
      const [a, b] = args;
      const hit = [a, b].find((s) => this.banned.has(s));
      return done(hit ? [{ subject: hit }] : []);
    }
    if (sql.startsWith("SELECT key, last_sent_at FROM rate_limits")) {
      return done(
        args
          .filter((k) => this.rateLimits.has(k))
          .map((k) => ({ key: k, last_sent_at: this.rateLimits.get(k) }))
      );
    }
    if (sql.includes("SUM(CASE WHEN user_id")) {
      const [userId, ipHash, since] = args;
      const rows = this.danmaku.filter(
        (r) => r.created_at > since && (r.user_id === userId || r.ip_hash === ipHash)
      );
      return done([
        {
          user_count: rows.filter((r) => r.user_id === userId).length,
          ip_count: rows.filter((r) => r.ip_hash === ipHash).length,
        },
      ]);
    }
    if (sql.includes("lower(text) = lower(?)")) {
      const [videoId, text, since, userId, ipHash] = args;
      const hit = this.danmaku.find(
        (r) =>
          r.video_id === videoId &&
          r.text.toLowerCase() === String(text).toLowerCase() &&
          r.created_at > since &&
          (r.user_id === userId || r.ip_hash === ipHash)
      );
      return done(hit ? [{ id: hit.id }] : []);
    }
    if (sql.startsWith("INSERT INTO danmaku")) {
      const [video_id, time_sec, text, color, mode, user_id, ip_hash, created_at] = args;
      const row = this.seedDanmaku({
        video_id, time_sec, text, color, mode, user_id, ip_hash, created_at,
      });
      return done([], 1, row.id);
    }
    if (sql.startsWith("INSERT INTO rate_limits")) {
      this.rateLimits.set(args[0], args[1]);
      return done([], 1);
    }
    if (sql.startsWith("INSERT OR IGNORE INTO rate_limits")) {
      if (this.rateLimits.has(args[0])) return done([], 0);
      this.rateLimits.set(args[0], args[1]);
      return done([], 1);
    }
    if (sql.startsWith("SELECT COUNT(*) AS n FROM rate_limits")) {
      const [pattern, since] = args;
      const re = likeToRegExp(pattern);
      const n = [...this.rateLimits.entries()].filter(
        ([k, t]) => re.test(k) && t > since
      ).length;
      return done([{ n }]);
    }
    if (sql.startsWith("DELETE FROM rate_limits")) {
      const [before] = args;
      let changes = 0;
      for (const [k, t] of [...this.rateLimits.entries()]) {
        if (k.startsWith("report-ip-danmaku:") && t < before) {
          this.rateLimits.delete(k);
          changes++;
        }
      }
      return done([], changes);
    }
    if (sql.startsWith("SELECT id FROM danmaku WHERE id = ?") ||
        sql.startsWith("SELECT id, status FROM danmaku WHERE id = ?")) {
      const row = this.danmaku.find((r) => r.id === args[0]);
      return done(row ? [{ id: row.id, status: row.status }] : []);
    }
    if (sql.startsWith("SELECT user_id, ip_hash FROM danmaku")) {
      const row = this.danmaku.find((r) => r.id === args[0]);
      return done(row ? [{ user_id: row.user_id, ip_hash: row.ip_hash }] : []);
    }
    if (sql.startsWith("INSERT OR IGNORE INTO reports")) {
      const [danmaku_id, reporter_id, reason, created_at] = args;
      if (this.reports.some((r) => r.danmaku_id === danmaku_id && r.reporter_id === reporter_id)) {
        return done([], 0);
      }
      this.reports.push({ danmaku_id, reporter_id, reason, created_at });
      return done([], 1);
    }
    if (sql.includes("SET report_count = report_count + 1")) {
      const [threshold, id] = args;
      const row = this.danmaku.find((r) => r.id === id);
      if (!row) return done([], 0);
      row.report_count += 1;
      if (row.report_count >= threshold && row.status === 0) row.status = 2;
      return done([], 1);
    }
    if (sql.includes("FROM danmaku") && sql.includes("status = 0 AND id > ?")) {
      const [videoId, afterId, limit] = args;
      const rows = this.danmaku
        .filter((r) => r.video_id === videoId && r.status === 0 && r.id > afterId)
        .sort((a, b) => a.id - b.id)
        .slice(0, limit)
        .map(toPublicRow);
      return done(rows);
    }
    if (sql.includes("FROM danmaku") && sql.includes("ORDER BY time_sec")) {
      const [videoId, limit] = args;
      const rows = this.danmaku
        .filter((r) => r.video_id === videoId && r.status === 0)
        .sort((a, b) => a.time_sec - b.time_sec || a.id - b.id)
        .slice(0, limit)
        .map(toPublicRow);
      return done(rows);
    }
    if (sql.includes("FROM danmaku") && sql.includes("ORDER BY id DESC")) {
      const [videoId] = args;
      const rows = this.danmaku
        .filter((r) => r.video_id === videoId)
        .sort((a, b) => b.id - a.id)
        .slice(0, 200);
      return done(rows);
    }
    if (sql.startsWith("DELETE FROM danmaku")) {
      const before = this.danmaku.length;
      this.danmaku = this.danmaku.filter((r) => r.id !== args[0]);
      return done([], before - this.danmaku.length);
    }
    if (sql.startsWith("UPDATE danmaku SET status = 0, report_count = 0")) {
      const row = this.danmaku.find((r) => r.id === args[0]);
      if (!row) return done([], 0);
      row.status = 0;
      row.report_count = 0;
      return done([], 1);
    }
    if (sql.startsWith("UPDATE danmaku SET status = 1 WHERE id = ?")) {
      const row = this.danmaku.find((r) => r.id === args[0]);
      if (!row) return done([], 0);
      row.status = 1;
      return done([], 1);
    }
    if (sql.startsWith("UPDATE danmaku SET status = 1 WHERE user_id = ?")) {
      let changes = 0;
      for (const r of this.danmaku) if (r.user_id === args[0]) { r.status = 1; changes++; }
      return done([], changes);
    }
    if (sql.startsWith("UPDATE danmaku SET status = 1 WHERE ip_hash = ?")) {
      let changes = 0;
      for (const r of this.danmaku) if (r.ip_hash === args[0]) { r.status = 1; changes++; }
      return done([], changes);
    }
    if (sql.startsWith("INSERT OR REPLACE INTO banned_users")) {
      this.banned.set(args[0], { reason: args[1], created_at: args[2] });
      return done([], 1);
    }
    if (sql.startsWith("DELETE FROM banned_users")) {
      return done([], this.banned.delete(args[0]) ? 1 : 0);
    }
    throw new Error(`FakeDB: unhandled SQL: ${sql}`);
  }
}

function toPublicRow(r) {
  return {
    id: r.id, time: r.time_sec, text: r.text, color: r.color,
    mode: r.mode, created_at: r.created_at,
  };
}

function makeEnv(overrides = {}) {
  return { DB: new FakeDB(), ADMIN_TOKEN: "test-admin-token", ...overrides };
}

async function call(env, method, path, { body, ip = "203.0.113.10", token } = {}) {
  const headers = { "CF-Connecting-IP": ip };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers["X-Admin-Token"] = token;
  const res = await worker.fetch(
    new Request(`https://api.example.test${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env
  );
  return { status: res.status, data: await res.json().catch(() => null) };
}

const validPost = {
  video_id: "hanime1:abc123",
  time: 12.345,
  text: "前方高能",
  color: "#ffd700",
  mode: 0,
  user_id: "user_test_1",
};

/* ---------------- lib helpers ---------------- */

test("sanitizeText strips control chars and trims", () => {
  assert.equal(sanitizeText("  hi\u0001there \n"), "hithere");
  assert.equal(sanitizeText(42), "");
});

test("checkSpamText rejects urls, contact ads and repeated chars", () => {
  assert.ok(checkSpamText("visit https://example.com now"));
  assert.ok(checkSpamText("加微信聊聊"));
  assert.ok(checkSpamText("啊".repeat(15)));
  assert.equal(checkSpamText("前方高能预警"), null);
});

test("allowed video prefixes: empty allows all, list restricts namespace", () => {
  assert.deepEqual(parseAllowedVideoPrefixes("hanime1:, mysite"), ["hanime1", "mysite"]);
  assert.equal(isVideoIdAllowed("anything:x", ""), true);
  assert.equal(isVideoIdAllowed("hanime1:x", "hanime1"), true);
  assert.equal(isVideoIdAllowed("other:x", "hanime1"), false);
});

test("parseAfterId and parseFetchLimit", () => {
  assert.deepEqual(parseAfterId(null), { afterId: null });
  assert.deepEqual(parseAfterId("7"), { afterId: 7 });
  assert.ok(parseAfterId("-1").error);
  assert.ok(parseAfterId("1.5").error);
  assert.equal(parseFetchLimit("99999"), 2000);
  assert.equal(parseFetchLimit("nope"), 2000);
  assert.equal(parseFetchLimit("5"), 5);
});

test("hashIp is stable with fallback salt and changes with a custom salt", async () => {
  const a = await hashIp("203.0.113.10");
  const b = await hashIp("203.0.113.10", "");
  const c = await hashIp("203.0.113.10", "another-salt");
  assert.match(a, /^[0-9a-f]{24}$/);
  assert.equal(a, b);
  assert.notEqual(a, c);
});

/* ---------------- handler behaviour ---------------- */

test("health reports 1.1.0", async () => {
  const { status, data } = await call(makeEnv(), "GET", "/health");
  assert.equal(status, 200);
  assert.equal(data.version, "1.1.0");
});

test("GET danmaku legacy order plus after_id incremental fetch", async () => {
  const env = makeEnv();
  env.DB.seedDanmaku({ text: "late", time_sec: 30 });
  env.DB.seedDanmaku({ text: "early", time_sec: 5 });
  env.DB.seedDanmaku({ text: "hidden", time_sec: 1, status: 2 });

  const legacy = await call(env, "GET", "/api/danmaku?video_id=hanime1:abc123");
  assert.equal(legacy.status, 200);
  assert.deepEqual(legacy.data.items.map((i) => i.text), ["early", "late"]);
  assert.equal(legacy.data.next_after_id, 2);

  const inc = await call(env, "GET", "/api/danmaku?video_id=hanime1:abc123&after_id=1");
  assert.deepEqual(inc.data.items.map((i) => i.text), ["early"]);
  assert.equal(inc.data.next_after_id, 2);

  const bad = await call(env, "GET", "/api/danmaku?video_id=hanime1:abc123&after_id=-3");
  assert.equal(bad.status, 400);
});

test("ALLOWED_VIDEO_PREFIXES rejects other namespaces on GET and POST", async () => {
  const env = makeEnv({ ALLOWED_VIDEO_PREFIXES: "hanime1" });
  const get = await call(env, "GET", "/api/danmaku?video_id=other:abc123");
  assert.equal(get.status, 403);
  const post = await call(env, "POST", "/api/danmaku", {
    body: { ...validPost, video_id: "other:abc123" },
  });
  assert.equal(post.status, 403);
});

test("POST validates and stores a danmaku, then cooldown applies", async () => {
  const env = makeEnv();
  const spam = await call(env, "POST", "/api/danmaku", {
    body: { ...validPost, text: "see www.example.com" },
  });
  assert.equal(spam.status, 400);

  const ok = await call(env, "POST", "/api/danmaku", { body: validPost });
  assert.equal(ok.status, 201);
  assert.equal(ok.data.item.color, "#FFD700");
  assert.equal(ok.data.item.time, 12.35);

  const fast = await call(env, "POST", "/api/danmaku", {
    body: { ...validPost, text: "第二条" },
  });
  assert.equal(fast.status, 429);
});

test("POST duplicate-text window rejects repeats from same user/IP", async () => {
  const env = makeEnv();
  env.DB.seedDanmaku({
    text: "前方高能",
    user_id: "someone_else",
    ip_hash: await hashIp("203.0.113.10"),
    created_at: Date.now() - 60_000,
  });
  const dup = await call(env, "POST", "/api/danmaku", { body: validPost });
  assert.equal(dup.status, 429);
  assert.match(dup.data.error, /重复/);
});

test("POST hourly user cap", async () => {
  const env = makeEnv();
  for (let i = 0; i < 30; i++) {
    env.DB.seedDanmaku({
      text: `msg ${i}`,
      user_id: validPost.user_id,
      ip_hash: "b".repeat(24),
      created_at: Date.now() - 60_000 - i * 1000,
    });
  }
  const capped = await call(env, "POST", "/api/danmaku", { body: validPost });
  assert.equal(capped.status, 429);
  assert.match(capped.data.error, /每小时/);
});

test("report anti-brigading: one IP counts once, five distinct IPs auto-hide", async () => {
  const env = makeEnv();
  const target = env.DB.seedDanmaku({ text: "target" });

  for (let i = 0; i < 5; i++) {
    const res = await call(env, "POST", "/api/report", {
      body: { danmaku_id: target.id, reporter_id: `reporter_${i}`, reason: "x" },
      ip: "198.51.100.1",
    });
    assert.equal(res.status, 200);
  }
  assert.equal(target.report_count, 1);
  assert.equal(target.status, 0);

  for (let i = 2; i <= 5; i++) {
    await call(env, "POST", "/api/report", {
      body: { danmaku_id: target.id, reporter_id: `other_rep_${i}`, reason: "x" },
      ip: `198.51.100.${i}`,
    });
  }
  assert.equal(target.report_count, 5);
  assert.equal(target.status, 2);
});

test("report hourly cap per IP", async () => {
  const env = makeEnv();
  const target = env.DB.seedDanmaku({ text: "target" });
  const ipHash = await hashIp("198.51.100.99");
  for (let i = 0; i < 20; i++) {
    env.DB.rateLimits.set(`report-ip-danmaku:${ipHash}:${1000 + i}`, Date.now());
  }
  const res = await call(env, "POST", "/api/report", {
    body: { danmaku_id: target.id, reporter_id: "reporter_cap", reason: "x" },
    ip: "198.51.100.99",
  });
  assert.equal(res.status, 429);
});

test("admin requires token, validates ban target, restore and unban work", async () => {
  const env = makeEnv();
  const target = env.DB.seedDanmaku({ text: "bad", status: 2, report_count: 5 });

  const noToken = await call(env, "POST", "/api/admin/ban", {
    body: { danmaku_id: target.id },
  });
  assert.equal(noToken.status, 401);

  const badUser = await call(env, "POST", "/api/admin/ban", {
    body: { user_id: "bad user!" },
    token: "test-admin-token",
  });
  assert.equal(badUser.status, 400);

  const banned = await call(env, "POST", "/api/admin/ban", {
    body: { danmaku_id: target.id, reason: "test" },
    token: "test-admin-token",
  });
  assert.equal(banned.status, 200);
  assert.equal(target.status, 1);
  assert.ok(env.DB.banned.has(`user:${target.user_id}`));

  const restored = await call(env, "POST", `/api/admin/danmaku/${target.id}/restore`, {
    body: {},
    token: "test-admin-token",
  });
  assert.equal(restored.status, 200);
  assert.equal(target.status, 0);
  assert.equal(target.report_count, 0);

  const missing = await call(env, "POST", "/api/admin/danmaku/9999/restore", {
    body: {},
    token: "test-admin-token",
  });
  assert.equal(missing.status, 404);

  const unbanned = await call(env, "POST", "/api/admin/unban", {
    body: { danmaku_id: target.id },
    token: "test-admin-token",
  });
  assert.equal(unbanned.status, 200);
  assert.equal(unbanned.data.changes, 2);
  assert.equal(env.DB.banned.size, 0);
});
