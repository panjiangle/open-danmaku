/**
 * Pure helpers for the Open Danmaku API.
 * Kept dependency-free so they can be unit-tested with node:test
 * and bundled by Wrangler into the Worker.
 */

export const VERSION = "1.1.0";

export const VIDEO_ID_RE = /^[a-z0-9_-]{2,32}:[a-zA-Z0-9._-]{1,96}$/;
export const USER_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;
export const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
export const IP_HASH_RE = /^[0-9a-f]{24}$/;
const CONTROL_CHARS_RE = /[\x00-\x1F\x7F]/g;

export const MAX_BODY_BYTES = 4096;
export const COOLDOWN_MS = 5000;
export const AUTO_HIDE_REPORT_THRESHOLD = 5;
/** Max danmaku one anonymous user_id may send per rolling hour. */
export const USER_HOURLY_LIMIT = 30;
/** Max danmaku one IP hash may send per rolling hour (shared NATs get headroom). */
export const IP_HOURLY_LIMIT = 60;
/** Same user/IP repeating the same text on the same video within this window is rejected. */
export const DUPLICATE_WINDOW_MS = 10 * 60 * 1000;
/** Max distinct danmaku one IP hash may report per rolling hour. */
export const REPORT_IP_HOURLY_LIMIT = 20;
export const HOUR_MS = 60 * 60 * 1000;
export const DEFAULT_FETCH_LIMIT = 2000;
export const MAX_FETCH_LIMIT = 2000;

const URL_OR_DOMAIN_RE =
  /(https?:\/\/|www\.|t\.me\/|[a-z0-9-]{2,}\.(com|cn|net|org|xyz|cc|top|vip|me)(?:\/|$|\s|[^a-z0-9]))/i;
const CONTACT_AD_RE = /(微信|加群|vx[\s:：_-]*\d{3,})/i;
const REPEATED_CHAR_RE = /(.)\1{11,}/u;

export function sanitizeText(raw) {
  if (typeof raw !== "string") return "";
  return raw.replace(CONTROL_CHARS_RE, "").trim();
}

/** Returns a rejection reason string, or null when the text is acceptable. */
export function checkSpamText(text) {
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

/**
 * Parse the optional ALLOWED_VIDEO_PREFIXES env var.
 * Accepts a comma/space separated list of namespaces, with or without the
 * trailing colon, e.g. "hanime1" or "hanime1:,mysite". Empty means allow all.
 */
export function parseAllowedVideoPrefixes(raw) {
  if (typeof raw !== "string") return [];
  return raw
    .split(/[\s,]+/)
    .map((part) => part.trim().replace(/:+$/, "").toLowerCase())
    .filter((part) => /^[a-z0-9_-]{2,32}$/.test(part));
}

export function isVideoIdAllowed(videoId, rawPrefixes) {
  const prefixes = Array.isArray(rawPrefixes)
    ? rawPrefixes
    : parseAllowedVideoPrefixes(rawPrefixes);
  if (!prefixes.length) return true;
  const namespace = String(videoId || "").split(":")[0].toLowerCase();
  return prefixes.includes(namespace);
}

export function parseFetchLimit(raw) {
  const parsed = Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(parsed)) return DEFAULT_FETCH_LIMIT;
  return Math.min(Math.max(parsed, 1), MAX_FETCH_LIMIT);
}

/**
 * Parse the optional after_id incremental-fetch cursor.
 * Returns { afterId: number|null } or { error: string }.
 */
export function parseAfterId(raw) {
  if (raw === null || raw === undefined || raw === "") {
    return { afterId: null };
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    return { error: "无效的 after_id" };
  }
  return { afterId: parsed };
}

export function normalizeColor(raw) {
  return typeof raw === "string" && COLOR_RE.test(raw) ? raw.toUpperCase() : "#FFFFFF";
}

export function normalizeMode(raw) {
  return Number.isInteger(raw) && [0, 1, 2].includes(raw) ? raw : 0;
}

async function sha256Bytes(input) {
  const encoded = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return new Uint8Array(digest);
}

/**
 * Hash a client IP for rate-limiting / bans. The raw IP is never stored.
 * `salt` should come from the optional IP_HASH_SALT secret; when unset we
 * fall back to the historical v1.0 salt so existing hashes and IP bans keep
 * matching. Changing the salt changes every hash (existing IP bans and
 * per-IP rate-limit/report-dedupe keys stop matching).
 */
export async function hashIp(ip, salt) {
  const effectiveSalt =
    typeof salt === "string" && salt.length > 0 ? salt : "open-danmaku-v1";
  const bytes = await sha256Bytes(`${ip || "unknown"}:${effectiveSalt}`);
  return Array.from(bytes.slice(0, 12))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export { sha256Bytes };
