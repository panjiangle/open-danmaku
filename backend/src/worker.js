/**
 * Open Danmaku API (Cloudflare Workers + D1)
 * Endpoints:
 *   GET    /health
 *   GET    /api/danmaku?video_id=<id>&limit=2000[&after_id=<id>]
 *   POST   /api/danmaku
 *   POST   /api/report
 *   GET    /api/admin/danmaku?video_id=<id>
 *   DELETE /api/admin/danmaku/:id[?hard=1]
 *   POST   /api/admin/danmaku/:id/restore
 *   POST   /api/admin/ban
 *   POST   /api/admin/unban
 *
 * Optional env vars:
 *   ADMIN_TOKEN            (secret, required for /api/admin/*)
 *   IP_HASH_SALT           (secret, optional; changing it changes IP hashes/bans)
 *   ALLOWED_VIDEO_PREFIXES (optional comma list, e.g. "hanime1"; empty = allow all)
 */

import {
  VERSION,
  VIDEO_ID_RE,
  USER_ID_RE,
  IP_HASH_RE,
  MAX_BODY_BYTES,
  COOLDOWN_MS,
  AUTO_HIDE_REPORT_THRESHOLD,
  USER_HOURLY_LIMIT,
  IP_HOURLY_LIMIT,
  DUPLICATE_WINDOW_MS,
  REPORT_IP_HOURLY_LIMIT,
  HOUR_MS,
  sanitizeText,
  checkSpamText,
  isVideoIdAllowed,
  parseFetchLimit,
  parseAfterId,
  normalizeColor,
  normalizeMode,
  hashIp,
  sha256Bytes,
} from "./lib.js";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Admin-Token",
  "Access-Control-Max-Age": "86400",
};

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

function videoNamespaceRejected(videoId, env) {
  if (isVideoIdAllowed(videoId, env.ALLOWED_VIDEO_PREFIXES)) return null;
  return jsonResponse({ ok: false, error: "该视频命名空间未开放" }, 403);
}

async function handleGetDanmaku(url, env) {
  const videoId = url.searchParams.get("video_id") || "";
  if (!VIDEO_ID_RE.test(videoId)) {
    return jsonResponse({ ok: false, error: "无效的 video_id" }, 400);
  }
  const rejected = videoNamespaceRejected(videoId, env);
  if (rejected) return rejected;

  const limit = parseFetchLimit(url.searchParams.get("limit"));
  const { afterId, error } = parseAfterId(url.searchParams.get("after_id"));
  if (error) {
    return jsonResponse({ ok: false, error }, 400);
  }

  // Without after_id: legacy behaviour (earliest items by playback time).
  // With after_id: incremental fetch of items newer than the cursor, by id.
  const { results } =
    afterId === null
      ? await env.DB.prepare(
          `SELECT id, time_sec AS time, text, color, mode, created_at
           FROM danmaku
           WHERE video_id = ? AND status = 0
           ORDER BY time_sec ASC, id ASC
           LIMIT ?`
        )
          .bind(videoId, limit + 1)
          .all()
      : await env.DB.prepare(
          `SELECT id, time_sec AS time, text, color, mode, created_at
           FROM danmaku
           WHERE video_id = ? AND status = 0 AND id > ?
           ORDER BY id ASC
           LIMIT ?`
        )
          .bind(videoId, afterId, limit + 1)
          .all();

  const hasMore = results.length > limit;
  const pageResults = hasMore ? results.slice(0, limit) : results;
  const maxId = pageResults.reduce(
    (max, row) => Math.max(max, Number(row.id) || 0),
    afterId === null ? 0 : afterId
  );

  return jsonResponse(
    {
      ok: true,
      video_id: videoId,
      count: pageResults.length,
      items: pageResults,
      after_id: afterId,
      next_after_id: maxId,
      has_more: hasMore,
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
  const rejected = videoNamespaceRejected(videoId, env);
  if (rejected) return rejected;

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

  const color = normalizeColor(body.color);
  const mode = normalizeMode(body.mode);

  const userId = typeof body.user_id === "string" ? body.user_id.trim() : "";
  if (!USER_ID_RE.test(userId)) {
    return jsonResponse({ ok: false, error: "无效的 user_id" }, 400);
  }

  const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";
  const ipHash = await hashIp(clientIp, env.IP_HASH_SALT);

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

  // Hourly caps (count every stored danmaku, including later-hidden ones,
  // so deleting/hiding cannot be used to reset the budget).
  const hourly = await env.DB.prepare(
    `SELECT
       COALESCE(SUM(CASE WHEN user_id = ? THEN 1 ELSE 0 END), 0) AS user_count,
       COALESCE(SUM(CASE WHEN ip_hash = ? THEN 1 ELSE 0 END), 0) AS ip_count
     FROM danmaku
     WHERE created_at > ? AND (user_id = ? OR ip_hash = ?)`
  )
    .bind(userId, ipHash, now - HOUR_MS, userId, ipHash)
    .first();

  if (Number(hourly?.user_count || 0) >= USER_HOURLY_LIMIT) {
    return jsonResponse(
      { ok: false, error: `发送过于频繁：每小时最多发送 ${USER_HOURLY_LIMIT} 条弹幕` },
      429
    );
  }
  if (Number(hourly?.ip_count || 0) >= IP_HOURLY_LIMIT) {
    return jsonResponse(
      { ok: false, error: "当前网络发送过于频繁，请稍后再试" },
      429
    );
  }

  // Duplicate-text window: same user or IP, same video, same text.
  const duplicate = await env.DB.prepare(
    `SELECT id FROM danmaku
     WHERE video_id = ? AND lower(text) = lower(?) AND created_at > ?
       AND (user_id = ? OR ip_hash = ?)
     LIMIT 1`
  )
    .bind(videoId, cleanText, now - DUPLICATE_WINDOW_MS, userId, ipHash)
    .first();

  if (duplicate) {
    return jsonResponse(
      { ok: false, error: "短时间内已发送过相同弹幕，请勿重复发送" },
      429
    );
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
  const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";
  const ipHash = await hashIp(clientIp, env.IP_HASH_SALT);

  // Anti-brigading without a schema change: reuse rate_limits as a
  // per-IP report ledger. One IP can only count once per danmaku, so
  // minting fresh reporter_ids from the same network cannot auto-hide it,
  // and one IP can only report a bounded number of danmaku per hour.
  const reportKeyPrefix = `report-ip-danmaku:${ipHash}:`;
  const hourlyReports = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM rate_limits WHERE key LIKE ? AND last_sent_at > ?"
  )
    .bind(`${reportKeyPrefix}%`, now - HOUR_MS)
    .first();

  if (Number(hourlyReports?.n || 0) >= REPORT_IP_HOURLY_LIMIT) {
    return jsonResponse({ ok: false, error: "举报过于频繁，请稍后再试" }, 429);
  }

  const dedupeRes = await env.DB.prepare(
    "INSERT OR IGNORE INTO rate_limits (key, last_sent_at) VALUES (?, ?)"
  )
    .bind(`${reportKeyPrefix}${danmakuId}`, now)
    .run();

  if ((dedupeRes.meta?.changes || 0) === 0) {
    // Same IP already reported this danmaku: acknowledge, do not recount.
    return jsonResponse({ ok: true, message: "已收到举报" });
  }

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

  // Opportunistic cleanup so the report ledger does not grow forever.
  // Keys are kept for a day, well beyond the hourly window they enforce.
  await env.DB.prepare(
    "DELETE FROM rate_limits WHERE key LIKE 'report-ip-danmaku:%' AND last_sent_at < ?"
  )
    .bind(now - 24 * HOUR_MS)
    .run();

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

function parseDanmakuId(idStr) {
  const id = Number.parseInt(idStr, 10);
  return Number.isInteger(id) && id > 0 ? id : null;
}

async function handleAdminDelete(idStr, url, env) {
  const id = parseDanmakuId(idStr);
  if (id === null) {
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

async function handleAdminRestore(idStr, env) {
  const id = parseDanmakuId(idStr);
  if (id === null) {
    return jsonResponse({ ok: false, error: "无效的弹幕 ID" }, 400);
  }

  const existing = await env.DB.prepare("SELECT id, status FROM danmaku WHERE id = ?")
    .bind(id)
    .first();
  if (!existing) {
    return jsonResponse({ ok: false, error: "弹幕不存在" }, 404);
  }

  // Reset report_count so a restored danmaku is not instantly re-hidden by
  // the next single report. Existing report rows are kept, so the same
  // reporters cannot simply report it again.
  const res = await env.DB.prepare(
    "UPDATE danmaku SET status = 0, report_count = 0 WHERE id = ?"
  )
    .bind(id)
    .run();

  return jsonResponse({
    ok: true,
    restored_id: id,
    changes: res.meta?.changes || 0,
  });
}

/**
 * Resolve a ban/unban target from { user_id } / { ip_hash } / { danmaku_id }.
 * Returns { targetUserId, targetIpHash } or { errorResponse }.
 */
async function resolveBanTarget(body, env) {
  let targetUserId = typeof body.user_id === "string" ? body.user_id.trim() : "";
  let targetIpHash = typeof body.ip_hash === "string" ? body.ip_hash.trim() : "";

  if (targetUserId && !USER_ID_RE.test(targetUserId)) {
    return { errorResponse: jsonResponse({ ok: false, error: "无效的 user_id" }, 400) };
  }
  if (targetIpHash && !IP_HASH_RE.test(targetIpHash)) {
    return { errorResponse: jsonResponse({ ok: false, error: "无效的 ip_hash" }, 400) };
  }

  if (body.danmaku_id !== undefined && body.danmaku_id !== null) {
    const danmakuId = parseDanmakuId(String(body.danmaku_id));
    if (danmakuId === null) {
      return { errorResponse: jsonResponse({ ok: false, error: "无效的 danmaku_id" }, 400) };
    }
    const row = await env.DB.prepare("SELECT user_id, ip_hash FROM danmaku WHERE id = ?")
      .bind(danmakuId)
      .first();
    if (!row) {
      return { errorResponse: jsonResponse({ ok: false, error: "找不到对应弹幕" }, 404) };
    }
    targetUserId = row.user_id || targetUserId;
    targetIpHash = row.ip_hash || targetIpHash;
  }

  if (!targetUserId && !targetIpHash) {
    return {
      errorResponse: jsonResponse(
        { ok: false, error: "请提供 user_id、ip_hash 或 danmaku_id" },
        400
      ),
    };
  }

  return { targetUserId, targetIpHash };
}

async function handleAdminBan(request, env) {
  const parsed = await readJsonBody(request);
  if (parsed.error) {
    return jsonResponse({ ok: false, error: parsed.error }, parsed.status);
  }

  const body = parsed.data;
  const reason = sanitizeText(body.reason || "违规发言").slice(0, 120);
  const { targetUserId, targetIpHash, errorResponse } = await resolveBanTarget(body, env);
  if (errorResponse) return errorResponse;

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

async function handleAdminUnban(request, env) {
  const parsed = await readJsonBody(request);
  if (parsed.error) {
    return jsonResponse({ ok: false, error: parsed.error }, parsed.status);
  }

  const { targetUserId, targetIpHash, errorResponse } = await resolveBanTarget(
    parsed.data,
    env
  );
  if (errorResponse) return errorResponse;

  const subjects = [];
  if (targetUserId) subjects.push(`user:${targetUserId}`);
  if (targetIpHash) subjects.push(`ip:${targetIpHash}`);

  let changes = 0;
  for (const subject of subjects) {
    const res = await env.DB.prepare("DELETE FROM banned_users WHERE subject = ?")
      .bind(subject)
      .run();
    changes += res.meta?.changes || 0;
  }

  // Note: danmaku hidden at ban time stay hidden; restore them individually
  // via POST /api/admin/danmaku/:id/restore if they should be visible again.
  return jsonResponse({
    ok: true,
    unbanned_user_id: targetUserId || null,
    unbanned_ip_hash: targetIpHash || null,
    changes,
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
          version: VERSION,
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

        const restoreMatch = pathname.match(/^\/api\/admin\/danmaku\/([^/]+)\/restore$/);
        if (request.method === "POST" && restoreMatch) {
          return await handleAdminRestore(restoreMatch[1], env);
        }

        if (request.method === "DELETE" && pathname.startsWith("/api/admin/danmaku/")) {
          const idStr = pathname.slice("/api/admin/danmaku/".length);
          return await handleAdminDelete(idStr, url, env);
        }

        if (request.method === "POST" && pathname === "/api/admin/ban") {
          return await handleAdminBan(request, env);
        }

        if (request.method === "POST" && pathname === "/api/admin/unban") {
          return await handleAdminUnban(request, env);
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
