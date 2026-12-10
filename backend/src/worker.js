/**
 * Open Danmaku API (Cloudflare Workers + D1)
 * Endpoints:
 *   GET    /health
 *   GET    /api/danmaku?video_id=<id>&limit=2000
 *   POST   /api/danmaku
 *   POST   /api/report
 *   GET    /api/admin/danmaku?video_id=<id>
 *   DELETE /api/admin/danmaku/:id
 *   POST   /api/admin/ban
 */

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Admin-Token",
  "Access-Control-Max-Age": "86400",
};

const VIDEO_ID_RE = /^[a-z0-9_-]{2,32}:[a-zA-Z0-9._-]{1,96}$/;
const USER_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const CONTROL_CHARS_RE = /[\x00-\x1F\x7F]/g;

const MAX_BODY_BYTES = 4096;
const COOLDOWN_MS = 5000;
const AUTO_HIDE_REPORT_THRESHOLD = 5;

const URL_OR_DOMAIN_RE =
  /(https?:\/\/|www\.|t\.me\/|[a-z0-9-]{2,}\.(com|cn|net|org|xyz|cc|top|vip|me)(?:\/|$|\s|[^a-z0-9]))/i;
const CONTACT_AD_RE = /(微信|加群|vx[\s:：_-]*\d{3,})/i;
const REPEATED_CHAR_RE = /(.)\1{11,}/u;

function jsonResponse(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function logEvent(level, data) {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...data });
  if (level === "error") {
    console.error(line);
  } else {
    console.log(line);
  }
}

async function readJsonBody(request) {
  const contentLength = request.headers.get("content-length");
  if (contentLength && Number(contentLength) > MAX_BODY_BYTES) {
    return { error: "请求体过大", status: 413 };
  }
  if (!request.body) {
    return { error: "请求体不能为空", status: 400 };
  }

  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel();
      return { error: "请求体过大", status: 413 };
    }
    chunks.push(value);
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    const text = new TextDecoder().decode(merged);
    const data = JSON.parse(text);
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { error: "JSON 格式不正确", status: 400 };
    }
    return { data };
  } catch {
    return { error: "无法解析 JSON 请求体", status: 400 };
  }
}

async function sha256Bytes(input) {
  const encoded = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return new Uint8Array(digest);
}

async function hashIp(ip) {
  const bytes = await sha256Bytes(`${ip || "unknown"}:open-danmaku-v1`);
  return Array.from(bytes.slice(0, 12))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function verifyAdminToken(request, env) {
  const expected = typeof env.ADMIN_TOKEN === "string" ? env.ADMIN_TOKEN : "";
  const provided = request.headers.get("X-Admin-Token") || "";
  if (!expected || !provided) return false;

  const [a, b] = await Promise.all([sha256Bytes(expected), sha256Bytes(provided)]);
  if (a.length !== b.length) return false;

  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function sanitizeText(raw) {
  if (typeof raw !== "string") return "";
  return raw.replace(CONTROL_CHARS_RE, "").trim();
}

function checkSpamText(text) {
  if (URL_OR_DOMAIN_RE.test(text)) {
    return "弹幕不允许包含网址或域名";
  }
  if (CONTACT_AD_RE.test(text)) {
    return "弹幕包含广告引流词汇";
  }
  if (REPEATED_CHAR_RE.test(text)) {
    return "弹幕包含过多重复字符";
  }
  return null;
}

async function handleGetDanmaku(url, env) {
  const videoId = url.searchParams.get("video_id") || "";
  if (!VIDEO_ID_RE.test(videoId)) {
    return jsonResponse({ ok: false, error: "无效的 video_id" }, 400);
  }

  const rawLimit = Number.parseInt(url.searchParams.get("limit") || "2000", 10);
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 2000) : 2000;

  const { results } = await env.DB.prepare(
    `SELECT id, time_sec AS time, text, color, mode, created_at
     FROM danmaku
     WHERE video_id = ? AND status = 0
     ORDER BY time_sec ASC, id ASC
     LIMIT ?`
  )
    .bind(videoId, limit)
    .all();

  return jsonResponse(
    {
      ok: true,
      video_id: videoId,
      count: results.length,
      items: results,
    },
    200,
    { "Cache-Control": "public, max-age=10" }
  );
}

async function handlePostDanmaku(request, env) {
  const parsed = await readJsonBody(request);
  if (parsed.error) {
    return jsonResponse({ ok: false, error: parsed.error }, parsed.status);
  }

  const body = parsed.data;
  const videoId = typeof body.video_id === "string" ? body.video_id.trim() : "";
  if (!VIDEO_ID_RE.test(videoId)) {
    return jsonResponse({ ok: false, error: "无效的 video_id" }, 400);
  }

  const timeNum = Number(body.time);
  if (!Number.isFinite(timeNum) || timeNum < 0 || timeNum > 86400) {
    return jsonResponse({ ok: false, error: "无效的时间点 time" }, 400);
  }
  const timeSec = Math.round(timeNum * 100) / 100;

  const cleanText = sanitizeText(body.text);
  const charLen = [...cleanText].length;
  if (charLen < 1 || charLen > 60) {
    return jsonResponse({ ok: false, error: "弹幕长度需在 1 到 60 字之间" }, 400);
  }

  const spamReason = checkSpamText(cleanText);
  if (spamReason) {
    return jsonResponse({ ok: false, error: spamReason }, 400);
  }

  const color = typeof body.color === "string" && COLOR_RE.test(body.color)
    ? body.color.toUpperCase()
    : "#FFFFFF";

  const mode = Number.isInteger(body.mode) && [0, 1, 2].includes(body.mode) ? body.mode : 0;

  const userId = typeof body.user_id === "string" ? body.user_id.trim() : "";
  if (!USER_ID_RE.test(userId)) {
    return jsonResponse({ ok: false, error: "无效的 user_id" }, 400);
  }

  const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";
  const ipHash = await hashIp(clientIp);

  const banRow = await env.DB.prepare(
    "SELECT subject FROM banned_users WHERE subject IN (?, ?) LIMIT 1"
  )
    .bind(`user:${userId}`, `ip:${ipHash}`)
    .first();

  if (banRow) {
    return jsonResponse({ ok: false, error: "当前账号或网络已被限制发言" }, 403);
  }

  const now = Date.now();
  const userRateKey = `u:${userId}`;
  const ipRateKey = `ip:${ipHash}`;

  const rateRows = await env.DB.prepare(
    "SELECT key, last_sent_at FROM rate_limits WHERE key IN (?, ?)"
  )
    .bind(userRateKey, ipRateKey)
    .all();

  for (const row of rateRows.results || []) {
    if (now - Number(row.last_sent_at) < COOLDOWN_MS) {
      return jsonResponse({ ok: false, error: "发送太快了，请 5 秒后再试" }, 429);
    }
  }

  const insertRes = await env.DB.prepare(
    `INSERT INTO danmaku (video_id, time_sec, text, color, mode, user_id, ip_hash, status, report_count, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?)`
  )
    .bind(videoId, timeSec, cleanText, color, mode, userId, ipHash, now)
    .run();

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO rate_limits (key, last_sent_at) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET last_sent_at = excluded.last_sent_at`
    ).bind(userRateKey, now),
    env.DB.prepare(
      `INSERT INTO rate_limits (key, last_sent_at) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET last_sent_at = excluded.last_sent_at`
    ).bind(ipRateKey, now),
  ]);

  const insertedId = insertRes.meta?.last_row_id ?? null;

  return jsonResponse(
    {
      ok: true,
      item: {
        id: insertedId,
        time: timeSec,
        text: cleanText,
        color,
        mode,
        created_at: now,
      },
    },
    201
  );
}

async function handleReport(request, env) {
  const parsed = await readJsonBody(request);
  if (parsed.error) {
    return jsonResponse({ ok: false, error: parsed.error }, parsed.status);
  }

  const body = parsed.data;
  const danmakuId = Number.parseInt(String(body.danmaku_id ?? ""), 10);
  if (!Number.isInteger(danmakuId) || danmakuId <= 0) {
    return jsonResponse({ ok: false, error: "无效的 danmaku_id" }, 400);
  }

  const reporterId = typeof body.reporter_id === "string" ? body.reporter_id.trim() : "";
  if (!USER_ID_RE.test(reporterId)) {
    return jsonResponse({ ok: false, error: "无效的 reporter_id" }, 400);
  }

  const reason = sanitizeText(body.reason).slice(0, 120);
  const existing = await env.DB.prepare("SELECT id FROM danmaku WHERE id = ?")
    .bind(danmakuId)
    .first();
  if (!existing) {
    return jsonResponse({ ok: false, error: "弹幕不存在" }, 404);
  }

  const now = Date.now();
  const reportRes = await env.DB.prepare(
    `INSERT OR IGNORE INTO reports (danmaku_id, reporter_id, reason, created_at)
     VALUES (?, ?, ?, ?)`
  )
    .bind(danmakuId, reporterId, reason, now)
    .run();

  if ((reportRes.meta?.changes || 0) > 0) {
    await env.DB.prepare(
      `UPDATE danmaku
       SET report_count = report_count + 1,
           status = CASE WHEN report_count + 1 >= ? AND status = 0 THEN 2 ELSE status END
       WHERE id = ?`
    )
      .bind(AUTO_HIDE_REPORT_THRESHOLD, danmakuId)
      .run();
  }

  return jsonResponse({ ok: true, message: "已收到举报" });
}

async function handleAdminList(url, env) {
  const videoId = url.searchParams.get("video_id") || "";
  if (!VIDEO_ID_RE.test(videoId)) {
    return jsonResponse({ ok: false, error: "无效的 video_id" }, 400);
  }

  const { results } = await env.DB.prepare(
    `SELECT id, video_id, time_sec AS time, text, color, mode, user_id, ip_hash, status, report_count, created_at
     FROM danmaku
     WHERE video_id = ?
     ORDER BY id DESC
     LIMIT 200`
  )
    .bind(videoId)
    .all();

  return jsonResponse({ ok: true, video_id: videoId, items: results });
}

async function handleAdminDelete(idStr, url, env) {
  const id = Number.parseInt(idStr, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return jsonResponse({ ok: false, error: "无效的弹幕 ID" }, 400);
  }

  const hard = url.searchParams.get("hard") === "1";
  const res = hard
    ? await env.DB.prepare("DELETE FROM danmaku WHERE id = ?").bind(id).run()
    : await env.DB.prepare("UPDATE danmaku SET status = 1 WHERE id = ?").bind(id).run();

  return jsonResponse({
    ok: true,
    deleted_id: id,
    hard,
    changes: res.meta?.changes || 0,
  });
}

async function handleAdminBan(request, env) {
  const parsed = await readJsonBody(request);
  if (parsed.error) {
    return jsonResponse({ ok: false, error: parsed.error }, parsed.status);
  }

  const body = parsed.data;
  const reason = sanitizeText(body.reason || "违规发言").slice(0, 120);
  let targetUserId = typeof body.user_id === "string" ? body.user_id.trim() : "";
  let targetIpHash = "";

  if (body.danmaku_id !== undefined && body.danmaku_id !== null) {
    const danmakuId = Number.parseInt(String(body.danmaku_id), 10);
    if (!Number.isInteger(danmakuId) || danmakuId <= 0) {
      return jsonResponse({ ok: false, error: "无效的 danmaku_id" }, 400);
    }
    const row = await env.DB.prepare("SELECT user_id, ip_hash FROM danmaku WHERE id = ?")
      .bind(danmakuId)
      .first();
    if (!row) {
      return jsonResponse({ ok: false, error: "找不到对应弹幕" }, 404);
    }
    targetUserId = row.user_id || targetUserId;
    targetIpHash = row.ip_hash || "";
  }

  if (!targetUserId && !targetIpHash) {
    return jsonResponse({ ok: false, error: "请提供 user_id 或 danmaku_id" }, 400);
  }

  const now = Date.now();
  const stmts = [];
  if (targetUserId) {
    stmts.push(
      env.DB.prepare(
        "INSERT OR REPLACE INTO banned_users (subject, reason, created_at) VALUES (?, ?, ?)"
      ).bind(`user:${targetUserId}`, reason, now)
    );
    stmts.push(
      env.DB.prepare("UPDATE danmaku SET status = 1 WHERE user_id = ?").bind(targetUserId)
    );
  }
  if (targetIpHash) {
    stmts.push(
      env.DB.prepare(
        "INSERT OR REPLACE INTO banned_users (subject, reason, created_at) VALUES (?, ?, ?)"
      ).bind(`ip:${targetIpHash}`, reason, now)
    );
    stmts.push(
      env.DB.prepare("UPDATE danmaku SET status = 1 WHERE ip_hash = ?").bind(targetIpHash)
    );
  }

  await env.DB.batch(stmts);
  return jsonResponse({
    ok: true,
    banned_user_id: targetUserId || null,
    banned_ip_hash: targetIpHash || null,
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    logEvent("info", {
      message: "incoming request",
      method: request.method,
      path: pathname,
    });

    try {
      if (request.method === "GET" && pathname === "/health") {
        return jsonResponse({
          ok: true,
          service: "open-danmaku-api",
          version: "1.0.0",
        });
      }

      if (request.method === "GET" && pathname === "/api/danmaku") {
        return await handleGetDanmaku(url, env);
      }

      if (request.method === "POST" && pathname === "/api/danmaku") {
        return await handlePostDanmaku(request, env);
      }

      if (request.method === "POST" && pathname === "/api/report") {
        return await handleReport(request, env);
      }

      if (pathname.startsWith("/api/admin/")) {
        const authorized = await verifyAdminToken(request, env);
        if (!authorized) {
          return jsonResponse({ ok: false, error: "管理员口令无效" }, 401);
        }

        if (request.method === "GET" && pathname === "/api/admin/danmaku") {
          return await handleAdminList(url, env);
        }

        if (request.method === "DELETE" && pathname.startsWith("/api/admin/danmaku/")) {
          const idStr = pathname.slice("/api/admin/danmaku/".length);
          return await handleAdminDelete(idStr, url, env);
        }

        if (request.method === "POST" && pathname === "/api/admin/ban") {
          return await handleAdminBan(request, env);
        }
      }

      return jsonResponse({ ok: false, error: "接口不存在" }, 404);
    } catch (err) {
      logEvent("error", {
        message: "request failed",
        method: request.method,
        path: pathname,
        error: err instanceof Error ? err.message : String(err),
      });
      return jsonResponse({ ok: false, error: "服务器内部错误" }, 500);
    }
  },
};
