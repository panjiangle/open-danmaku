// ==UserScript==
// @name         通用无弹幕平台弹幕拓展 (Open Danmaku)
// @namespace    https://github.com/panjiangle/open-danmaku
// @version      1.1.0
// @description  为无原生弹幕的视频网站提供类 B 站风格共享弹幕层与匿名共享发弹幕能力（当前适配 hanime1.me，架构可扩展到其他站点）
// @author       panjiangle
// @homepageURL  https://github.com/panjiangle/open-danmaku
// @supportURL   https://github.com/panjiangle/open-danmaku/issues
// @updateURL    https://raw.githubusercontent.com/panjiangle/open-danmaku/main/userscript/open-danmaku.user.js
// @downloadURL  https://raw.githubusercontent.com/panjiangle/open-danmaku/main/userscript/open-danmaku.user.js
// @match        https://hanime1.me/watch*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addStyle
// @connect      open-danmaku-api.open-danmaku.workers.dev
// @connect      workers.dev
// @connect      localhost
// @connect      127.0.0.1
// @run-at       document-idle
// @license      MIT
// ==/UserScript==

(function () {
  "use strict";

  const DEFAULT_API_BASE = "https://open-danmaku-api.open-danmaku.workers.dev";
  const REQUEST_TIMEOUT_MS = 8000;
  const COOLDOWN_SECONDS = 5;
  const MAX_TEXT_LEN = 60;
  const POLL_INTERVAL_MS = 20000;
  const MAX_ON_SCREEN = 80;

  const PRESET_COLORS = [
    "#FFFFFF",
    "#FE0302",
    "#FF7204",
    "#FFD700",
    "#00CD00",
    "#00AEEC",
    "#CC0273",
    "#9B59B6",
  ];

  const DEFAULT_SETTINGS = {
    enabled: true,
    opacity: 0.9,
    fontSize: 22,
    speed: 1.0,
    area: 100, // 25 | 50 | 75 | 100
    hideScroll: false,
    hideTop: false,
    hideBottom: false,
    blockKeywords: "",
    apiBase: DEFAULT_API_BASE,
    adminToken: "",
  };

  /* -------------------- Storage Helpers -------------------- */

  function gmGet(key, fallback) {
    try {
      if (typeof GM_getValue === "function") {
        return GM_getValue(key, fallback);
      }
    } catch {
      // ignore
    }
    try {
      const raw = localStorage.getItem(`od_${key}`);
      return raw === null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  }

  function gmSet(key, value) {
    try {
      if (typeof GM_setValue === "function") {
        GM_setValue(key, value);
        return;
      }
    } catch {
      // ignore
    }
    try {
      localStorage.setItem(`od_${key}`, JSON.stringify(value));
    } catch {
      // ignore
    }
  }

  function getOrCreateUserId() {
    let uid = gmGet("user_id", "");
    if (typeof uid === "string" && /^[a-zA-Z0-9_-]{8,64}$/.test(uid)) {
      return uid;
    }
    const bytes = new Uint8Array(12);
    crypto.getRandomValues(bytes);
    uid =
      "u_" +
      Array.from(bytes)
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    gmSet("user_id", uid);
    return uid;
  }

  function loadSettings() {
    const saved = gmGet("settings", {});
    return {
      ...DEFAULT_SETTINGS,
      ...(saved && typeof saved === "object" ? saved : {}),
    };
  }

  function saveSettings(settings) {
    gmSet("settings", settings);
  }

  /* -------------------- Network Layer -------------------- */

  /**
   * Validate a user-entered API base. Only an origin is accepted
   * (scheme + host + optional port, no path/query/credentials):
   * https for any host, http only for localhost development.
   * Returns { ok, value, error } so the UI can show feedback instead
   * of silently falling back to the default backend.
   */
  function validateApiBase(raw) {
    const trimmed = String(raw || "").trim().replace(/\/+$/, "");
    if (!trimmed) {
      return { ok: false, value: "", error: "接口地址不能为空" };
    }
    let url;
    try {
      url = new URL(trimmed);
    } catch {
      return { ok: false, value: "", error: "接口地址格式不正确，示例：https://xxx.workers.dev" };
    }
    const isLocalhost =
      url.hostname === "localhost" ||
      url.hostname === "127.0.0.1" ||
      url.hostname === "[::1]" ||
      url.hostname === "::1";
    if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocalhost)) {
      return {
        ok: false,
        value: "",
        error: "接口地址必须使用 https（本地开发可用 http://localhost）",
      };
    }
    if (url.username || url.password || url.search || url.hash) {
      return { ok: false, value: "", error: "接口地址不能包含账号、查询参数或锚点" };
    }
    if (url.pathname && url.pathname !== "/") {
      return { ok: false, value: "", error: "接口地址只能填域名部分，不要带路径" };
    }
    return { ok: true, value: url.origin, error: "" };
  }

  function normalizeApiBase(raw) {
    const result = validateApiBase(raw);
    return result.ok ? result.value : DEFAULT_API_BASE;
  }

  function fetchJson(method, url, headers, data) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
    return fetch(url, { method, headers, body: data, signal: ctrl.signal })
      .then(async (res) => {
        clearTimeout(timer);
        const parsed = await res.json().catch(() => null);
        if (res.ok) {
          return { status: res.status, data: parsed };
        }
        throw new Error(parsed?.error || `请求失败 (${res.status})`);
      })
      .catch((err) => {
        clearTimeout(timer);
        if (err && err.name === "AbortError") {
          throw new Error("请求超时");
        }
        throw err instanceof Error ? err : new Error("网络连接失败");
      });
  }

  function gmRequestJson(method, url, bodyObj = null, extraHeaders = {}) {
    const headers = { ...extraHeaders };
    let data = undefined;
    if (bodyObj !== null) {
      headers["Content-Type"] = "application/json";
      data = JSON.stringify(bodyObj);
    }

    if (typeof GM_xmlhttpRequest !== "function") {
      return fetchJson(method, url, headers, data);
    }

    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method,
        url,
        headers,
        data,
        timeout: REQUEST_TIMEOUT_MS,
        onload(res) {
          let parsed = null;
          try {
            parsed = JSON.parse(res.responseText || "{}");
          } catch {
            parsed = null;
          }
          if (res.status >= 200 && res.status < 300) {
            resolve({ status: res.status, data: parsed });
          } else {
            const msg = parsed?.error || `请求失败 (${res.status})`;
            reject(new Error(msg));
          }
        },
        onerror(err) {
          console.warn("[Open Danmaku] GM_xmlhttpRequest failed, falling back to fetch", err);
          fetchJson(method, url, headers, data).then(resolve, reject);
        },
        ontimeout() {
          reject(new Error("请求超时"));
        },
      });
    });
  }

  /* -------------------- Site Adapters -------------------- */

  const ADAPTERS = [
    {
      name: "hanime1",
      match(loc) {
        return /(^|\.)hanime1\.me$/i.test(loc.hostname) && loc.pathname.startsWith("/watch");
      },
      getVideoId(loc) {
        const v = new URLSearchParams(loc.search).get("v");
        if (!v) return null;
        const clean = v.replace(/[^a-zA-Z0-9._-]/g, "");
        return clean ? `hanime1:${clean}` : null;
      },
      findMountTargets() {
        const video =
          document.querySelector("video#player") || document.querySelector("video");
        if (!video) return null;
        const playerRoot = video.closest(".plyr") || video.parentElement;
        const overlayHost =
          video.closest(".plyr__video-wrapper") || video.parentElement || playerRoot;
        const controlsBar = playerRoot ? playerRoot.querySelector(".plyr__controls") : null;
        if (!playerRoot || !overlayHost || !controlsBar) return null;
        const fastForwardBtn = controlsBar.querySelector('button[data-plyr="fast-forward"]');
        return {
          video,
          overlayHost,
          playerRoot,
          controlsBar,
          insertAfterBtn: fastForwardBtn,
        };
      },
    },
  ];

  function findMatchingAdapter() {
    for (const adapter of ADAPTERS) {
      if (adapter.match(window.location)) {
        return adapter;
      }
    }
    return null;
  }

  /* -------------------- Danmaku Engine -------------------- */

  class DanmakuEngine {
    constructor(video, container, getSettings) {
      this.video = video;
      this.container = container;
      this.getSettings = getSettings;

      this.stage = document.createElement("div");
      this.stage.className = "od-stage";
      this.container.appendChild(this.stage);

      this.items = [];
      this.cursor = 0;
      this.active = [];
      this.scrollTracks = [];
      this.topTracks = [];
      this.bottomTracks = [];

      this.rafId = null;
      this.lastFrameTs = 0;
      this.lastTime = 0;
      this.stageWidth = container.clientWidth || 800;
      this.stageHeight = container.clientHeight || 450;

      this.bindEvents();
      this.measure();
    }

    bindEvents() {
      this._onPlay = () => {
        this.lastFrameTs = performance.now();
        this.startLoop();
      };
      this._onPause = () => {
        this.stopLoop();
      };
      this._onSeeked = () => {
        this.seek(this.video.currentTime || 0);
      };
      this._onRateChange = () => {
        // speed scales dynamically each frame
      };

      this.video.addEventListener("playing", this._onPlay);
      this.video.addEventListener("play", this._onPlay);
      this.video.addEventListener("pause", this._onPause);
      this.video.addEventListener("ended", this._onPause);
      this.video.addEventListener("seeked", this._onSeeked);
      this.video.addEventListener("ratechange", this._onRateChange);

      if (typeof ResizeObserver === "function") {
        this._ro = new ResizeObserver(() => this.measure());
        this._ro.observe(this.container);
      }
    }

    measure() {
      const rect = this.container.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        this.stageWidth = rect.width;
        this.stageHeight = rect.height;
      }
    }

    setItems(items) {
      this.items = (Array.isArray(items) ? items : [])
        .map((it) => ({
          id: it.id,
          time: Number(it.time) || 0,
          text: String(it.text || ""),
          color: typeof it.color === "string" ? it.color : "#FFFFFF",
          mode: [0, 1, 2].includes(Number(it.mode)) ? Number(it.mode) : 0,
          isSelf: Boolean(it.isSelf),
        }))
        .sort((a, b) => a.time - b.time);
      this.seek(this.video.currentTime || 0);
    }

    addAndEmit(item) {
      const normalized = {
        id: item.id,
        time: Number(item.time) || 0,
        text: String(item.text || ""),
        color: typeof item.color === "string" ? item.color : "#FFFFFF",
        mode: [0, 1, 2].includes(Number(item.mode)) ? Number(item.mode) : 0,
        isSelf: true,
      };
      // Mark as already emitted so the playback cursor does not spawn the
      // just-sent item a second time when it reaches its timestamp.
      normalized._emitted = true;
      this.items.push(normalized);
      this.items.sort((a, b) => a.time - b.time);
      this.seek(this.video.currentTime || 0, false, false);
      if (this.getSettings().enabled) {
        this.spawn(normalized);
      }
    }

    /**
     * Merge newly polled items without disturbing on-screen danmaku.
     * Returns the items that were actually new (deduped by id).
     */
    mergeItems(newItems) {
      const knownIds = new Set(
        this.items.map((it) => it.id).filter((id) => id !== null && id !== undefined)
      );
      const fresh = [];
      for (const it of Array.isArray(newItems) ? newItems : []) {
        if (it.id !== null && it.id !== undefined && knownIds.has(it.id)) continue;
        const normalized = {
          id: it.id,
          time: Number(it.time) || 0,
          text: String(it.text || ""),
          color: typeof it.color === "string" ? it.color : "#FFFFFF",
          mode: [0, 1, 2].includes(Number(it.mode)) ? Number(it.mode) : 0,
          isSelf: Boolean(it.isSelf),
        };
        if (normalized.id !== null && normalized.id !== undefined) {
          knownIds.add(normalized.id);
        }
        this.items.push(normalized);
        fresh.push(normalized);
      }
      if (fresh.length) {
        this.items.sort((a, b) => a.time - b.time);
        // Recompute the cursor for the current playback position without
        // clearing the screen or re-emitting items already shown.
        this.seek(this.video.currentTime || 0, false, false);
      }
      return fresh;
    }

    clearScreen() {
      for (const act of this.active) {
        act.el.remove();
      }
      this.active = [];
      this.scrollTracks = [];
      this.topTracks = [];
      this.bottomTracks = [];
    }

    seek(targetTime, resetScreen = true, clearEmitted = resetScreen) {
      if (resetScreen) {
        this.clearScreen();
      }
      if (clearEmitted) {
        for (const item of this.items) item._emitted = false;
      }
      let lo = 0;
      let hi = this.items.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (this.items[mid].time < targetTime - 0.15) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      this.cursor = lo;
      this.lastTime = targetTime;
    }

    applySettings() {
      const s = this.getSettings();
      this.stage.style.opacity = s.enabled ? String(s.opacity) : "0";
      this.stage.style.display = s.enabled ? "block" : "none";
      if (!s.enabled) {
        this.clearScreen();
      }
    }

    isBlocked(item, settings) {
      if (item.mode === 0 && settings.hideScroll) return true;
      if (item.mode === 1 && settings.hideTop) return true;
      if (item.mode === 2 && settings.hideBottom) return true;

      const rawKw = String(settings.blockKeywords || "").trim();
      if (!rawKw) return false;
      // Cache the parsed keyword list; settings text rarely changes, and
      // re-splitting it for every spawned item is wasted work.
      if (!this._keywordCache || this._keywordCache.raw !== rawKw) {
        this._keywordCache = {
          raw: rawKw,
          keywords: rawKw
            .split(/[\n,，]+/)
            .map((k) => k.trim().toLowerCase())
            .filter(Boolean),
        };
      }
      const keywords = this._keywordCache.keywords;
      if (!keywords.length) return false;
      const lowerText = item.text.toLowerCase();
      return keywords.some((kw) => lowerText.includes(kw));
    }

    getTrackMetrics(settings) {
      const fontSize = Math.min(Math.max(Number(settings.fontSize) || 22, 14), 36);
      const lineHeight = Math.round(fontSize * 1.32);
      const areaRatio = Math.min(Math.max(Number(settings.area) || 100, 25), 100) / 100;
      const usableHeight = Math.max(lineHeight, Math.floor((this.stageHeight - 16) * areaRatio));
      const maxTracks = Math.max(1, Math.floor(usableHeight / lineHeight));
      return { fontSize, lineHeight, maxTracks };
    }

    allocateScrollTrack(elWidth, speedPxPerSec, maxTracks, nowMs) {
      for (let i = 0; i < maxTracks; i++) {
        const prev = this.scrollTracks[i];
        if (!prev || !prev.el.isConnected) {
          return i;
        }
        const elapsed = (nowMs - prev.spawnMs) / 1000;
        const prevMoved = elapsed * prev.speed;
        const prevRightEdge = this.stageWidth - prevMoved + prev.width;
        if (prevRightEdge < this.stageWidth - 24) {
          const prevRemainingDist = prev.width + (this.stageWidth - prevMoved);
          const prevRemainingTime = prevRemainingDist / prev.speed;
          const newArriveTime = this.stageWidth / speedPxPerSec;
          if (newArriveTime >= prevRemainingTime) {
            return i;
          }
        }
      }
      return -1;
    }

    allocateStaticTrack(tracks, maxTracks) {
      for (let i = 0; i < maxTracks; i++) {
        const prev = tracks[i];
        if (!prev || !prev.el.isConnected) {
          return i;
        }
      }
      return -1;
    }

    spawn(item) {
      const settings = this.getSettings();
      if (!settings.enabled) return;
      if (this.active.length >= MAX_ON_SCREEN) return;
      if (!item.isSelf && this.isBlocked(item, settings)) return;

      this.measure();
      const { fontSize, lineHeight, maxTracks } = this.getTrackMetrics(settings);

      const el = document.createElement("span");
      el.className = "od-item" + (item.isSelf ? " od-item-self" : "");
      el.textContent = item.text;
      el.style.color = item.color;
      el.style.fontSize = `${fontSize}px`;
      el.style.lineHeight = `${lineHeight}px`;
      el.style.visibility = "hidden";
      this.stage.appendChild(el);

      const width = el.offsetWidth || item.text.length * fontSize;
      const nowMs = performance.now();
      const rate = Math.max(0.25, Number(this.video.playbackRate) || 1);
      const userSpeed = Math.min(Math.max(Number(settings.speed) || 1, 0.5), 2.0);

      if (item.mode === 0) {
        const baseDuration = 7.5 / userSpeed;
        const totalDist = this.stageWidth + width + 40;
        const speedPxPerSec = totalDist / baseDuration;
        const trackIdx = this.allocateScrollTrack(width, speedPxPerSec, maxTracks, nowMs);
        if (trackIdx < 0) {
          el.remove();
          return;
        }
        const topPx = 8 + trackIdx * lineHeight;
        el.style.top = `${topPx}px`;
        el.style.left = "0px";
        el.style.transform = `translate3d(${this.stageWidth}px, 0, 0)`;
        el.style.visibility = "visible";

        const act = {
          el,
          mode: 0,
          x: this.stageWidth,
          width,
          speed: speedPxPerSec,
          spawnMs: nowMs,
          remainingSec: baseDuration / rate,
        };
        this.scrollTracks[trackIdx] = act;
        this.active.push(act);
      } else {
        const tracks = item.mode === 1 ? this.topTracks : this.bottomTracks;
        const trackIdx = this.allocateStaticTrack(tracks, maxTracks);
        if (trackIdx < 0) {
          el.remove();
          return;
        }
        const topPx =
          item.mode === 1
            ? 8 + trackIdx * lineHeight
            : Math.max(8, this.stageHeight - 12 - (trackIdx + 1) * lineHeight);
        el.style.top = `${topPx}px`;
        el.style.left = "50%";
        el.style.transform = "translate3d(-50%, 0, 0)";
        el.style.visibility = "visible";

        const act = {
          el,
          mode: item.mode,
          remainingSec: 4.0 / userSpeed,
        };
        tracks[trackIdx] = act;
        this.active.push(act);
      }
    }

    step(nowMs) {
      const settings = this.getSettings();
      if (!settings.enabled || this.video.paused) {
        this.rafId = null;
        return;
      }

      const dt = Math.min(0.1, Math.max(0, (nowMs - this.lastFrameTs) / 1000));
      this.lastFrameTs = nowMs;

      const currentTime = this.video.currentTime || 0;
      const rate = Math.max(0.25, Number(this.video.playbackRate) || 1);

      if (Math.abs(currentTime - this.lastTime) > 1.5) {
        this.seek(currentTime);
      }
      this.lastTime = currentTime;

      while (this.cursor < this.items.length) {
        const nextItem = this.items[this.cursor];
        if (nextItem.time <= currentTime + 0.08) {
          if (!nextItem._emitted && currentTime - nextItem.time <= 1.2) {
            this.spawn(nextItem);
          }
          nextItem._emitted = true;
          this.cursor++;
        } else {
          break;
        }
      }

      const keep = [];
      for (const act of this.active) {
        if (act.mode === 0) {
          act.x -= act.speed * rate * dt;
          if (act.x + act.width < -20) {
            act.el.remove();
          } else {
            act.el.style.transform = `translate3d(${act.x.toFixed(1)}px, 0, 0)`;
            keep.push(act);
          }
        } else {
          act.remainingSec -= dt * rate;
          if (act.remainingSec <= 0) {
            act.el.remove();
          } else {
            keep.push(act);
          }
        }
      }
      this.active = keep;
      this.rafId = requestAnimationFrame((t) => this.step(t));
    }

    startLoop() {
      if (this.rafId !== null) return;
      if (!this.getSettings().enabled || this.video.paused) return;
      this.lastFrameTs = performance.now();
      this.rafId = requestAnimationFrame((t) => this.step(t));
    }

    stopLoop() {
      if (this.rafId !== null) {
        cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
    }

    destroy() {
      this.stopLoop();
      this.clearScreen();
      this.video.removeEventListener("playing", this._onPlay);
      this.video.removeEventListener("play", this._onPlay);
      this.video.removeEventListener("pause", this._onPause);
      this.video.removeEventListener("ended", this._onPause);
      this.video.removeEventListener("seeked", this._onSeeked);
      this.video.removeEventListener("ratechange", this._onRateChange);
      if (this._ro) this._ro.disconnect();
      this.stage.remove();
    }
  }

  /* -------------------- Styles -------------------- */

  let stylesInjected = false;
  function injectStyles() {
    if (stylesInjected) return;
    stylesInjected = true;
    const css = `
      .od-stage {
        position: absolute;
        inset: 0;
        overflow: hidden;
        pointer-events: none;
        z-index: 2;
        user-select: none;
      }
      .od-item {
        position: absolute;
        white-space: nowrap;
        font-family: "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif;
        font-weight: 700;
        text-shadow:
          -1px -1px 0 rgba(0, 0, 0, 0.85),
           1px -1px 0 rgba(0, 0, 0, 0.85),
          -1px  1px 0 rgba(0, 0, 0, 0.85),
           1px  1px 0 rgba(0, 0, 0, 0.85),
           0    1px 3px rgba(0, 0, 0, 0.9);
        will-change: transform;
        pointer-events: none;
      }
      .od-item-self {
        border: 1px solid rgba(255, 255, 255, 0.88);
        border-radius: 4px;
        padding: 0 6px;
        background: rgba(0, 0, 0, 0.2);
      }

      .od-ctrl-btn {
        display: inline-flex !important;
        align-items: center;
        justify-content: center;
        color: rgba(255, 255, 255, 0.88);
        transition: color 0.15s ease, transform 0.15s ease;
      }
      .od-ctrl-btn.od-active {
        color: #00aeec !important;
      }
      .od-ctrl-btn svg {
        width: 20px;
        height: 20px;
        fill: currentColor;
      }

      .od-send-bar {
        display: flex;
        align-items: center;
        gap: 10px;
        background: #18191c;
        color: #e5e7eb;
        border: 1px solid #2b2d33;
        border-radius: 8px;
        padding: 8px 12px;
        margin-top: 8px;
        font-family: "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif;
        font-size: 13px;
        position: relative;
        z-index: 20;
        box-sizing: border-box;
      }
      .od-send-bar.od-fullscreen {
        position: absolute;
        left: 16px;
        right: 16px;
        bottom: 52px;
        margin-top: 0;
        padding: 6px 10px;
        background: rgba(20, 21, 24, 0.78);
        backdrop-filter: blur(8px);
        z-index: 35;
        opacity: 1;
        transform: translateY(0);
        transition: opacity 0.35s ease, transform 0.35s ease;
      }
      .plyr--hide-controls .od-send-bar.od-fullscreen:not(:hover):not(:focus-within):not(.od-keep-visible),
      .od-send-bar.od-fullscreen.od-fs-hidden:not(:hover):not(:focus-within):not(.od-keep-visible) {
        opacity: 0;
        pointer-events: none;
        transform: translateY(16px);
      }
      .od-count-badge {
        color: #9ca3af;
        font-size: 12px;
        white-space: nowrap;
      }
      .od-switch-pill {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 4px 10px;
        border-radius: 14px;
        border: 1px solid #3f424a;
        background: #23252a;
        color: #d1d5db;
        cursor: pointer;
        font-size: 12px;
        white-space: nowrap;
      }
      .od-switch-pill.od-active {
        border-color: #00aeec;
        background: rgba(0, 174, 236, 0.18);
        color: #00aeec;
      }
      .od-style-btn {
        padding: 4px 8px;
        border-radius: 6px;
        border: 1px solid #3f424a;
        background: #23252a;
        color: #f3f4f6;
        cursor: pointer;
        font-weight: 700;
        font-size: 13px;
        white-space: nowrap;
      }
      .od-input-wrap {
        flex: 1;
        display: flex;
        align-items: center;
        background: #25272d;
        border: 1px solid #383b44;
        border-radius: 6px;
        overflow: hidden;
      }
      .od-input-wrap:focus-within {
        border-color: #00aeec;
      }
      .od-input {
        flex: 1;
        min-width: 120px;
        background: transparent;
        border: none;
        outline: none;
        color: #f9fafb;
        padding: 6px 10px;
        font-size: 13px;
      }
      .od-send-btn {
        background: #00aeec;
        color: #ffffff;
        border: none;
        padding: 6px 14px;
        font-size: 13px;
        font-weight: 600;
        cursor: pointer;
        white-space: nowrap;
      }
      .od-send-btn:disabled {
        background: #374151;
        color: #9ca3af;
        cursor: not-allowed;
      }
      .od-mini-btn {
        background: #23252a;
        color: #d1d5db;
        border: 1px solid #3f424a;
        border-radius: 6px;
        padding: 5px 9px;
        font-size: 12px;
        cursor: pointer;
        white-space: nowrap;
      }
      .od-mini-btn:hover {
        border-color: #00aeec;
        color: #ffffff;
      }
      .od-status-msg {
        font-size: 12px;
        color: #38bdf8;
        white-space: nowrap;
        max-width: 180px;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .od-status-msg.od-error {
        color: #f87171;
      }

      .od-popover {
        position: absolute;
        bottom: calc(100% + 8px);
        left: 12px;
        width: 240px;
        background: rgba(24, 25, 28, 0.96);
        border: 1px solid #383b44;
        border-radius: 8px;
        padding: 12px;
        color: #f3f4f6;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);
        z-index: 50;
        display: none;
      }
      .od-popover.od-open {
        display: block;
      }
      .od-pop-title {
        font-size: 12px;
        color: #9ca3af;
        margin-bottom: 6px;
      }
      .od-mode-row {
        display: flex;
        gap: 6px;
        margin-bottom: 10px;
      }
      .od-mode-chip {
        flex: 1;
        text-align: center;
        padding: 4px 0;
        border-radius: 4px;
        background: #272930;
        border: 1px solid #3f424a;
        color: #d1d5db;
        cursor: pointer;
        font-size: 12px;
      }
      .od-mode-chip.od-active {
        border-color: #00aeec;
        background: rgba(0, 174, 236, 0.2);
        color: #00aeec;
      }
      .od-color-grid {
        display: grid;
        grid-template-columns: repeat(4, 1fr);
        gap: 8px;
      }
      .od-color-dot {
        height: 22px;
        border-radius: 4px;
        border: 2px solid transparent;
        cursor: pointer;
      }
      .od-color-dot.od-active {
        border-color: #00aeec;
        box-shadow: 0 0 0 1px #ffffff inset;
      }

      .od-settings-panel {
        position: absolute;
        right: 12px;
        bottom: 54px;
        width: 320px;
        max-height: 75%;
        overflow-y: auto;
        background: rgba(20, 21, 24, 0.96);
        border: 1px solid #383b44;
        border-radius: 10px;
        padding: 14px;
        color: #e5e7eb;
        font-family: "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif;
        font-size: 12px;
        box-shadow: 0 10px 30px rgba(0, 0, 0, 0.6);
        z-index: 60;
        display: none;
      }
      .od-settings-panel.od-open {
        display: block;
      }
      .od-panel-header {
        display: flex;
        justify-content: space-between;
        align-items: center;
        margin-bottom: 10px;
        font-weight: 700;
        font-size: 13px;
        color: #ffffff;
      }
      .od-tabs {
        display: flex;
        gap: 6px;
        margin-bottom: 10px;
      }
      .od-tab-btn {
        flex: 1;
        padding: 5px 8px;
        border-radius: 6px;
        border: 1px solid #383b44;
        background: #23252a;
        color: #9ca3af;
        cursor: pointer;
        font-size: 12px;
      }
      .od-tab-btn.od-active {
        border-color: #00aeec;
        color: #00aeec;
        background: rgba(0, 174, 236, 0.14);
      }
      .od-field {
        margin-bottom: 10px;
      }
      .od-field-label {
        display: flex;
        justify-content: space-between;
        margin-bottom: 4px;
        color: #d1d5db;
      }
      .od-range {
        width: 100%;
        accent-color: #00aeec;
      }
      .od-check-row {
        display: flex;
        gap: 10px;
        flex-wrap: wrap;
      }
      .od-check-row label {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        cursor: pointer;
      }
      .od-textarea,
      .od-text-input {
        width: 100%;
        box-sizing: border-box;
        background: #25272d;
        border: 1px solid #383b44;
        border-radius: 6px;
        color: #f3f4f6;
        padding: 6px 8px;
        font-size: 12px;
        outline: none;
      }
      .od-list-box {
        max-height: 220px;
        overflow-y: auto;
        border: 1px solid #2b2d33;
        border-radius: 6px;
        background: #18191c;
      }
      .od-list-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        padding: 6px 8px;
        border-bottom: 1px solid #25272d;
      }
      .od-list-row:last-child {
        border-bottom: none;
      }
      .od-list-text {
        flex: 1;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .od-list-time {
        color: #9ca3af;
        font-variant-numeric: tabular-nums;
      }
      .od-danger-btn {
        background: rgba(239, 68, 68, 0.15);
        border: 1px solid rgba(239, 68, 68, 0.45);
        color: #fca5a5;
        border-radius: 4px;
        padding: 2px 6px;
        font-size: 11px;
        cursor: pointer;
        white-space: nowrap;
      }
      details.od-admin-box {
        margin-top: 10px;
        border-top: 1px solid #2b2d33;
        padding-top: 8px;
      }
      details.od-admin-box summary {
        cursor: pointer;
        color: #9ca3af;
        margin-bottom: 6px;
      }
      .od-settings-panel { box-sizing: border-box; }
      .od-hint {
        color: #9ca3af;
        font-size: 11px;
        line-height: 1.5;
        margin-top: 4px;
      }
      .od-field-error {
        color: #f87171;
        font-size: 11px;
        margin-top: 4px;
        display: none;
      }
      .od-field-error.od-open { display: block; }
      .od-text-input.od-invalid { border-color: #ef4444; }
      @media (max-width: 640px) {
        .od-send-bar {
          flex-wrap: wrap;
          gap: 6px;
          padding: 6px 8px;
        }
        .od-count-badge,
        .od-status-msg,
        .od-refresh-btn { display: none; }
        .od-input-wrap { flex: 1 1 100%; order: 5; }
        .od-input { min-width: 0; }
        .od-popover {
          width: min(240px, calc(100vw - 24px));
          left: 6px;
          box-sizing: border-box;
        }
        .od-settings-panel {
          width: min(320px, calc(100vw - 24px));
          right: 6px;
          max-height: 85%;
        }
        .od-send-bar.od-fullscreen { left: 6px; right: 6px; }
      }
    `;

    if (typeof GM_addStyle === "function") {
      GM_addStyle(css);
    } else {
      const style = document.createElement("style");
      style.textContent = css;
      document.head.appendChild(style);
    }
  }

  /* -------------------- SVG Icons -------------------- */

  function createDanmakuSvg() {
    return `<svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 4h16a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H9l-4 3v-3H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zm2.2 4.5v1.6h3.1v1.4H6.5v3.1H8v-1.6h2.8v1.9h1.5v-1.9H15v1.6h1.5v-3.1h-2.8v-1.4h3.1V8.5H6.2z"/>
    </svg>`;
  }

  function createDanmakuOffSvg() {
    return `<svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 4h16a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H9l-4 3v-3H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z" opacity="0.45"/>
      <path d="M5.2 5.2 18.8 18.8" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>
    </svg>`;
  }

  function createGearSvg() {
    return `<svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M19.14 12.94c.04-.31.06-.63.06-.94s-.02-.63-.06-.94l2.03-1.58a.5.5 0 0 0 .12-.64l-1.92-3.32a.5.5 0 0 0-.6-.22l-2.39.96a7.1 7.1 0 0 0-1.63-.94l-.36-2.54a.49.49 0 0 0-.49-.42h-3.84a.49.49 0 0 0-.49.42l-.36 2.54c-.58.23-1.13.54-1.63.94l-2.39-.96a.5.5 0 0 0-.6.22L2.71 8.84a.5.5 0 0 0 .12.64l2.03 1.58c-.04.31-.06.63-.06.94s.02.63.06.94l-2.03 1.58a.5.5 0 0 0-.12.64l1.92 3.32c.12.22.38.3.6.22l2.39-.96c.5.4 1.05.71 1.63.94l.36 2.54c.05.24.25.42.49.42h3.84c.24 0 .44-.18.49-.42l.36-2.54c.58-.23 1.13-.54 1.63-.94l2.39.96c.22.08.48 0 .6-.22l1.92-3.32a.5.5 0 0 0-.12-.64l-2.03-1.58zM12 15.6A3.6 3.6 0 1 1 12 8.4a3.6 3.6 0 0 1 0 7.2z"/>
    </svg>`;
  }

  function formatTime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  }

  /* -------------------- Controller -------------------- */

  function stopPlyrHotkeys(el) {
    const stop = (e) => e.stopPropagation();
    el.addEventListener("keydown", stop);
    el.addEventListener("keyup", stop);
    el.addEventListener("keypress", stop);
    el.addEventListener("click", stop);
  }

  function mountDanmakuApp(adapter, targets) {
    const videoId = adapter.getVideoId(window.location);
    if (!videoId) return null;
    targets.playerRoot.dataset.odMounted = "1";

    const userId = getOrCreateUserId();
    let settings = loadSettings();
    let loadedItems = [];
    let selectedColor = "#FFFFFF";
    let selectedMode = 0;
    let cooldownTimer = null;
    let destroyed = false;
    let lastSeenId = 0;
    let pollTimer = null;
    let pollInFlight = false;

    const engine = new DanmakuEngine(targets.video, targets.overlayHost, () => settings);
    engine.applySettings();

    // 1. Toggle button & gear button right after fast-forward
    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "plyr__controls__item plyr__control od-ctrl-btn";
    toggleBtn.setAttribute("aria-label", "弹幕开关");
    toggleBtn.setAttribute("aria-pressed", "true");
    toggleBtn.title = "开启/关闭弹幕";

    const gearBtn = document.createElement("button");
    gearBtn.type = "button";
    gearBtn.className = "plyr__controls__item plyr__control od-ctrl-btn od-gear-btn";
    gearBtn.setAttribute("aria-label", "弹幕设置");
    gearBtn.setAttribute("aria-expanded", "false");
    gearBtn.title = "弹幕设置与列表";
    gearBtn.innerHTML = createGearSvg();

    if (targets.insertAfterBtn && targets.insertAfterBtn.parentElement === targets.controlsBar) {
      targets.insertAfterBtn.insertAdjacentElement("afterend", gearBtn);
      targets.insertAfterBtn.insertAdjacentElement("afterend", toggleBtn);
    } else {
      targets.controlsBar.appendChild(toggleBtn);
      targets.controlsBar.appendChild(gearBtn);
    }

    // 2. Send bar (below .plyr in normal mode, inside .plyr in fullscreen)
    const sendBar = document.createElement("div");
    sendBar.className = "od-send-bar";
    stopPlyrHotkeys(sendBar);

    const countBadge = document.createElement("span");
    countBadge.className = "od-count-badge";
    countBadge.textContent = "已装填 0 条弹幕";

    const switchPill = document.createElement("button");
    switchPill.type = "button";
    switchPill.className = "od-switch-pill";
    switchPill.setAttribute("aria-label", "弹幕开关");
    switchPill.setAttribute("aria-pressed", "true");

    const styleBtn = document.createElement("button");
    styleBtn.type = "button";
    styleBtn.className = "od-style-btn";
    styleBtn.textContent = "A";
    styleBtn.title = "弹幕颜色与位置";
    styleBtn.setAttribute("aria-label", "弹幕颜色与位置");
    styleBtn.setAttribute("aria-haspopup", "true");
    styleBtn.setAttribute("aria-expanded", "false");

    const inputWrap = document.createElement("div");
    inputWrap.className = "od-input-wrap";

    const inputEl = document.createElement("input");
    inputEl.type = "text";
    inputEl.className = "od-input";
    inputEl.maxLength = MAX_TEXT_LEN;
    inputEl.placeholder = "发个友善的弹幕见证当下...";

    const sendBtn = document.createElement("button");
    sendBtn.type = "button";
    sendBtn.className = "od-send-btn";
    sendBtn.textContent = "发送";

    inputWrap.appendChild(inputEl);
    inputWrap.appendChild(sendBtn);

    const refreshBtn = document.createElement("button");
    refreshBtn.type = "button";
    refreshBtn.className = "od-mini-btn od-refresh-btn";
    refreshBtn.textContent = "刷新";
    refreshBtn.setAttribute("aria-label", "刷新弹幕");

    const statusEl = document.createElement("span");
    statusEl.className = "od-status-msg";

    // Color & Mode popover
    const stylePopover = document.createElement("div");
    stylePopover.className = "od-popover";

    const modeTitle = document.createElement("div");
    modeTitle.className = "od-pop-title";
    modeTitle.textContent = "弹幕模式";
    const modeRow = document.createElement("div");
    modeRow.className = "od-mode-row";
    [
      { label: "滚动", value: 0 },
      { label: "顶部", value: 1 },
      { label: "底部", value: 2 },
    ].forEach((opt) => {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "od-mode-chip" + (opt.value === selectedMode ? " od-active" : "");
      chip.textContent = opt.label;
      chip.setAttribute("aria-label", `${opt.label}弹幕`);
      chip.setAttribute("aria-pressed", String(opt.value === selectedMode));
      chip.addEventListener("click", () => {
        selectedMode = opt.value;
        modeRow.querySelectorAll(".od-mode-chip").forEach((c, idx) => {
          const active = [0, 1, 2][idx] === selectedMode;
          c.classList.toggle("od-active", active);
          c.setAttribute("aria-pressed", String(active));
        });
      });
      modeRow.appendChild(chip);
    });

    const colorTitle = document.createElement("div");
    colorTitle.className = "od-pop-title";
    colorTitle.textContent = "字体颜色";
    const colorGrid = document.createElement("div");
    colorGrid.className = "od-color-grid";
    PRESET_COLORS.forEach((hex) => {
      const dot = document.createElement("button");
      dot.type = "button";
      dot.className = "od-color-dot" + (hex === selectedColor ? " od-active" : "");
      dot.style.backgroundColor = hex;
      dot.title = hex;
      dot.setAttribute("aria-label", `弹幕颜色 ${hex}`);
      dot.setAttribute("aria-pressed", String(hex === selectedColor));
      dot.addEventListener("click", () => {
        selectedColor = hex;
        styleBtn.style.color = hex;
        colorGrid.querySelectorAll(".od-color-dot").forEach((d) => {
          const active = d === dot;
          d.classList.toggle("od-active", active);
          d.setAttribute("aria-pressed", String(active));
        });
      });
      colorGrid.appendChild(dot);
    });

    stylePopover.appendChild(modeTitle);
    stylePopover.appendChild(modeRow);
    stylePopover.appendChild(colorTitle);
    stylePopover.appendChild(colorGrid);

    sendBar.appendChild(countBadge);
    sendBar.appendChild(switchPill);
    sendBar.appendChild(styleBtn);
    sendBar.appendChild(inputWrap);
    sendBar.appendChild(refreshBtn);
    sendBar.appendChild(statusEl);
    sendBar.appendChild(stylePopover);

    targets.playerRoot.insertAdjacentElement("afterend", sendBar);

    // 3. Settings & List Panel (mounted inside playerRoot for fullscreen compatibility)
    const settingsPanel = document.createElement("div");
    settingsPanel.className = "od-settings-panel";
    stopPlyrHotkeys(settingsPanel);

    settingsPanel.innerHTML = `
      <div class="od-panel-header">
        <span>Open Danmaku 设置</span>
        <button type="button" class="od-mini-btn od-close-panel">关闭</button>
      </div>
      <div class="od-tabs">
        <button type="button" class="od-tab-btn od-active" data-tab="prefs">显示设置</button>
        <button type="button" class="od-tab-btn" data-tab="list">弹幕列表 / 举报</button>
      </div>
      <div class="od-tab-body" data-body="prefs">
        <div class="od-field">
          <div class="od-field-label"><span>透明度</span><span class="od-val-opacity"></span></div>
          <input type="range" class="od-range od-in-opacity" min="20" max="100" step="5">
        </div>
        <div class="od-field">
          <div class="od-field-label"><span>字号</span><span class="od-val-fontsize"></span></div>
          <input type="range" class="od-range od-in-fontsize" min="14" max="36" step="1">
        </div>
        <div class="od-field">
          <div class="od-field-label"><span>速度倍率</span><span class="od-val-speed"></span></div>
          <input type="range" class="od-range od-in-speed" min="0.5" max="2.0" step="0.1">
        </div>
        <div class="od-field">
          <div class="od-field-label"><span>显示区域</span></div>
          <div class="od-mode-row od-area-row">
            <button type="button" class="od-mode-chip" data-area="25">1/4屏</button>
            <button type="button" class="od-mode-chip" data-area="50">半屏</button>
            <button type="button" class="od-mode-chip" data-area="75">3/4屏</button>
            <button type="button" class="od-mode-chip" data-area="100">满屏</button>
          </div>
        </div>
        <div class="od-field">
          <div class="od-field-label"><span>按类型屏蔽</span></div>
          <div class="od-check-row">
            <label><input type="checkbox" class="od-hide-scroll"> 隐藏滚动</label>
            <label><input type="checkbox" class="od-hide-top"> 隐藏顶部</label>
            <label><input type="checkbox" class="od-hide-bottom"> 隐藏底部</label>
          </div>
        </div>
        <div class="od-field">
          <div class="od-field-label"><span>本地屏蔽词（逗号或换行分隔）</span></div>
          <textarea rows="2" class="od-textarea od-in-keywords" placeholder="例如：剧透, 广告"></textarea>
        </div>
        <div class="od-field">
          <div class="od-field-label"><span>后端接口地址</span></div>
          <div style="display:flex;gap:6px;">
            <input type="text" class="od-text-input od-in-api" aria-label="后端接口地址">
            <button type="button" class="od-mini-btn od-save-api">保存</button>
          </div>
          <div class="od-field-error od-api-error" role="alert"></div>
          <div class="od-hint">填 https 域名即可（本地开发可用 http://localhost:端口）。切换到自建域名时，Tampermonkey 首次请求会弹窗询问是否允许连接该域名，请确认是你自己的后端再允许。切换后端地址会自动清除已保存的管理员口令。</div>
        </div>
      </div>
      <div class="od-tab-body" data-body="list" style="display:none;">
        <div class="od-list-box od-public-list"></div>
        <details class="od-admin-box">
          <summary>管理员审核面板（需管理员口令）</summary>
          <div style="display:flex;gap:6px;margin-bottom:8px;">
            <input type="password" class="od-text-input od-in-admin-token" placeholder="粘贴 ADMIN_TOKEN" aria-label="管理员口令">
            <button type="button" class="od-mini-btn od-admin-load">加载</button>
            <button type="button" class="od-mini-btn od-admin-clear-token">清除口令</button>
          </div>
          <div class="od-hint">管理员口令会保存在 Tampermonkey 的本地存储中（不是服务器上）。只在你信任的后端地址下填写；不用时建议点「清除口令」。</div>
          <div class="od-list-box od-admin-list"></div>
        </details>
      </div>
    `;
    targets.playerRoot.appendChild(settingsPanel);

    /* ---- UI Sync Helpers ---- */

    function setStatus(msg, isError = false) {
      statusEl.textContent = msg;
      statusEl.classList.toggle("od-error", Boolean(isError));
      if (msg) {
        setTimeout(() => {
          if (statusEl.textContent === msg) statusEl.textContent = "";
        }, 3500);
      }
    }

    function syncToggleUi() {
      const on = Boolean(settings.enabled);
      toggleBtn.classList.toggle("od-active", on);
      toggleBtn.setAttribute("aria-pressed", String(on));
      toggleBtn.innerHTML = on ? createDanmakuSvg() : createDanmakuOffSvg();
      switchPill.classList.toggle("od-active", on);
      switchPill.setAttribute("aria-pressed", String(on));
      switchPill.textContent = on ? "弹幕 开" : "弹幕 关";
      engine.applySettings();
      if (on && !targets.video.paused) {
        engine.startLoop();
      }
    }

    function renderPublicList() {
      const box = settingsPanel.querySelector(".od-public-list");
      box.textContent = "";
      if (!loadedItems.length) {
        const empty = document.createElement("div");
        empty.style.padding = "12px";
        empty.style.color = "#9ca3af";
        empty.textContent = "暂无弹幕，快来发第一条吧！";
        box.appendChild(empty);
        return;
      }
      for (const item of loadedItems.slice(0, 300)) {
        const row = document.createElement("div");
        row.className = "od-list-row";
        const timeSpan = document.createElement("span");
        timeSpan.className = "od-list-time";
        timeSpan.textContent = formatTime(item.time);

        const textSpan = document.createElement("span");
        textSpan.className = "od-list-text";
        textSpan.textContent = item.text;
        textSpan.title = item.text;

        const reportBtn = document.createElement("button");
        reportBtn.type = "button";
        reportBtn.className = "od-danger-btn";
        reportBtn.textContent = "举报";
        reportBtn.addEventListener("click", async () => {
          reportBtn.disabled = true;
          try {
            const apiBase = normalizeApiBase(settings.apiBase);
            await gmRequestJson("POST", `${apiBase}/api/report`, {
              danmaku_id: item.id,
              reporter_id: userId,
              reason: "用户举报",
            });
            reportBtn.textContent = "已举报";
          } catch (err) {
            reportBtn.disabled = false;
            setStatus(err.message || "举报失败", true);
          }
        });

        row.appendChild(timeSpan);
        row.appendChild(textSpan);
        row.appendChild(reportBtn);
        box.appendChild(row);
      }
    }

    function syncPrefsUi() {
      const opacityInput = settingsPanel.querySelector(".od-in-opacity");
      const fontInput = settingsPanel.querySelector(".od-in-fontsize");
      const speedInput = settingsPanel.querySelector(".od-in-speed");
      opacityInput.value = String(Math.round(settings.opacity * 100));
      settingsPanel.querySelector(".od-val-opacity").textContent = `${opacityInput.value}%`;

      fontInput.value = String(settings.fontSize);
      settingsPanel.querySelector(".od-val-fontsize").textContent = `${settings.fontSize}px`;

      speedInput.value = String(settings.speed);
      settingsPanel.querySelector(".od-val-speed").textContent = `${settings.speed}x`;

      settingsPanel.querySelectorAll(".od-area-row .od-mode-chip").forEach((btn) => {
        const active = Number(btn.dataset.area) === Number(settings.area);
        btn.classList.toggle("od-active", active);
        btn.setAttribute("aria-pressed", String(active));
        btn.setAttribute("aria-label", `显示区域 ${btn.textContent}`);
      });

      settingsPanel.querySelector(".od-hide-scroll").checked = Boolean(settings.hideScroll);
      settingsPanel.querySelector(".od-hide-top").checked = Boolean(settings.hideTop);
      settingsPanel.querySelector(".od-hide-bottom").checked = Boolean(settings.hideBottom);
      settingsPanel.querySelector(".od-in-keywords").value = settings.blockKeywords || "";
      settingsPanel.querySelector(".od-in-api").value = settings.apiBase || DEFAULT_API_BASE;
      settingsPanel.querySelector(".od-in-admin-token").value = settings.adminToken || "";
    }

    /* ---- API Actions ---- */

    function noteSeenIds(items, nextAfterId) {
      for (const item of items) {
        const id = Number(item?.id);
        if (Number.isFinite(id) && id > lastSeenId) lastSeenId = id;
      }
      const next = Number(nextAfterId);
      if (Number.isFinite(next) && next > lastSeenId) lastSeenId = next;
    }

    function mergeLoadedItems(newItems) {
      const knownIds = new Set(
        loadedItems.map((it) => it.id).filter((id) => id !== null && id !== undefined)
      );
      let added = 0;
      for (const item of newItems) {
        if (item.id !== null && item.id !== undefined && knownIds.has(item.id)) continue;
        if (item.id !== null && item.id !== undefined) knownIds.add(item.id);
        loadedItems.push(item);
        added++;
      }
      if (added) {
        loadedItems.sort((a, b) => (Number(a.time) || 0) - (Number(b.time) || 0));
        engine.mergeItems(newItems);
        countBadge.textContent = `已装填 ${loadedItems.length} 条弹幕`;
        renderPublicList();
      }
      return added;
    }

    async function fetchDanmaku() {
      const apiBase = normalizeApiBase(settings.apiBase);
      try {
        const res = await gmRequestJson(
          "GET",
          `${apiBase}/api/danmaku?video_id=${encodeURIComponent(videoId)}`
        );
        if (destroyed) return;
        loadedItems = Array.isArray(res.data?.items) ? res.data.items : [];
        lastSeenId = 0;
        noteSeenIds(loadedItems, res.data?.next_after_id);
        engine.setItems(loadedItems);
        countBadge.textContent = `已装填 ${loadedItems.length} 条弹幕`;
        renderPublicList();
      } catch (err) {
        if (destroyed) return;
        countBadge.textContent = "弹幕离线";
        setStatus(err.message || "拉取失败", true);
      }
    }

    async function pollDanmaku() {
      if (destroyed || pollInFlight || document.hidden || !settings.enabled) return;
      pollInFlight = true;
      try {
        const apiBase = normalizeApiBase(settings.apiBase);
        const afterParam = lastSeenId > 0 ? `&after_id=${lastSeenId}` : "";
        const res = await gmRequestJson(
          "GET",
          `${apiBase}/api/danmaku?video_id=${encodeURIComponent(videoId)}${afterParam}`
        );
        if (destroyed) return;
        const items = Array.isArray(res.data?.items) ? res.data.items : [];
        // Old backends ignore after_id and return the full list without
        // next_after_id; merging dedupes by id either way, so both work.
        noteSeenIds(items, res.data?.next_after_id);
        mergeLoadedItems(items);
      } catch {
        // Polling is best-effort; the next tick retries silently.
      } finally {
        pollInFlight = false;
      }
    }

    function startCooldown() {
      if (cooldownTimer) clearInterval(cooldownTimer);
      let left = COOLDOWN_SECONDS;
      sendBtn.disabled = true;
      sendBtn.textContent = `${left}s`;
      cooldownTimer = setInterval(() => {
        left -= 1;
        if (left <= 0) {
          clearInterval(cooldownTimer);
          cooldownTimer = null;
          sendBtn.disabled = false;
          sendBtn.textContent = "发送";
        } else {
          sendBtn.textContent = `${left}s`;
        }
      }, 1000);
    }

    async function submitDanmaku() {
      if (sendBtn.disabled) return;
      const text = inputEl.value.trim();
      if (!text) return;

      const apiBase = normalizeApiBase(settings.apiBase);
      const currentTime = Math.max(0, Number(targets.video.currentTime) || 0);
      sendBtn.disabled = true;

      try {
        const res = await gmRequestJson("POST", `${apiBase}/api/danmaku`, {
          video_id: videoId,
          time: currentTime,
          text,
          color: selectedColor,
          mode: selectedMode,
          user_id: userId,
        });
        const item = res.data?.item;
        if (item) {
          noteSeenIds([item]);
          if (!loadedItems.some((it) => it.id !== null && it.id === item.id)) {
            loadedItems.push(item);
          }
          engine.addAndEmit(item);
          countBadge.textContent = `已装填 ${loadedItems.length} 条弹幕`;
          renderPublicList();
        }
        inputEl.value = "";
        setStatus("发送成功");
        startCooldown();
      } catch (err) {
        sendBtn.disabled = false;
        setStatus(err.message || "发送失败", true);
      }
    }

    async function loadAdminList() {
      const token = settingsPanel.querySelector(".od-in-admin-token").value.trim();
      settings.adminToken = token;
      saveSettings(settings);

      const adminBox = settingsPanel.querySelector(".od-admin-list");
      adminBox.textContent = "加载中...";

      try {
        const apiBase = normalizeApiBase(settings.apiBase);
        const res = await gmRequestJson(
          "GET",
          `${apiBase}/api/admin/danmaku?video_id=${encodeURIComponent(videoId)}`,
          null,
          { "X-Admin-Token": token }
        );
        const rows = res.data?.items || [];
        adminBox.textContent = "";
        if (!rows.length) {
          const empty = document.createElement("div");
          empty.style.padding = "10px";
          empty.textContent = "暂无记录";
          adminBox.appendChild(empty);
          return;
        }
        for (const rowItem of rows) {
          const row = document.createElement("div");
          row.className = "od-list-row";
          const txt = document.createElement("span");
          txt.className = "od-list-text";
          txt.textContent = `[#${rowItem.id} s=${rowItem.status}] ${rowItem.text}`;
          txt.title = `${rowItem.text} (user:${rowItem.user_id})`;

          const adminAction = async (fn) => {
            try {
              await fn();
            } catch (err) {
              setStatus(err.message || "管理员操作失败", true);
            }
          };

          const delBtn = document.createElement("button");
          delBtn.type = "button";
          delBtn.className = "od-danger-btn";
          delBtn.textContent = "删";
          delBtn.addEventListener("click", () =>
            adminAction(async () => {
              await gmRequestJson(
                "DELETE",
                `${apiBase}/api/admin/danmaku/${rowItem.id}`,
                null,
                { "X-Admin-Token": token }
              );
              row.remove();
              fetchDanmaku();
            })
          );

          const restoreBtn = document.createElement("button");
          restoreBtn.type = "button";
          restoreBtn.className = "od-danger-btn";
          restoreBtn.textContent = "恢复";
          restoreBtn.disabled = Number(rowItem.status) === 0;
          restoreBtn.addEventListener("click", () =>
            adminAction(async () => {
              await gmRequestJson(
                "POST",
                `${apiBase}/api/admin/danmaku/${rowItem.id}/restore`,
                {},
                { "X-Admin-Token": token }
              );
              loadAdminList();
              fetchDanmaku();
            })
          );

          const banBtn = document.createElement("button");
          banBtn.type = "button";
          banBtn.className = "od-danger-btn";
          banBtn.textContent = "封";
          banBtn.addEventListener("click", () =>
            adminAction(async () => {
              await gmRequestJson(
                "POST",
                `${apiBase}/api/admin/ban`,
                { danmaku_id: rowItem.id, reason: "管理员封禁" },
                { "X-Admin-Token": token }
              );
              loadAdminList();
              fetchDanmaku();
            })
          );

          const unbanBtn = document.createElement("button");
          unbanBtn.type = "button";
          unbanBtn.className = "od-danger-btn";
          unbanBtn.textContent = "解封";
          unbanBtn.addEventListener("click", () =>
            adminAction(async () => {
              await gmRequestJson(
                "POST",
                `${apiBase}/api/admin/unban`,
                { danmaku_id: rowItem.id },
                { "X-Admin-Token": token }
              );
              setStatus("已解除该用户/IP 的封禁（已隐藏弹幕需单独恢复）");
              loadAdminList();
            })
          );

          row.appendChild(txt);
          row.appendChild(delBtn);
          row.appendChild(restoreBtn);
          row.appendChild(banBtn);
          row.appendChild(unbanBtn);
          adminBox.appendChild(row);
        }
      } catch (err) {
        adminBox.textContent = err.message || "加载失败";
      }
    }

    /* ---- Bind UI Events ---- */

    function toggleDanmaku() {
      settings.enabled = !settings.enabled;
      saveSettings(settings);
      syncToggleUi();
    }

    toggleBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleDanmaku();
    });

    switchPill.addEventListener("click", toggleDanmaku);

    function closeStylePopover() {
      stylePopover.classList.remove("od-open");
      styleBtn.setAttribute("aria-expanded", "false");
    }
    function closeSettingsPanel() {
      settingsPanel.classList.remove("od-open");
      gearBtn.setAttribute("aria-expanded", "false");
    }

    gearBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const open = settingsPanel.classList.toggle("od-open");
      gearBtn.setAttribute("aria-expanded", String(open));
    });

    settingsPanel.querySelector(".od-close-panel").addEventListener("click", closeSettingsPanel);

    styleBtn.addEventListener("click", () => {
      const open = stylePopover.classList.toggle("od-open");
      styleBtn.setAttribute("aria-expanded", String(open));
      syncKeepVisible();
      revealFsBar();
    });

    function onDocumentClick(e) {
      if (!sendBar.contains(e.target)) {
        closeStylePopover();
        syncKeepVisible();
      }
      if (!settingsPanel.contains(e.target) && e.target !== gearBtn && !gearBtn.contains(e.target)) {
        closeSettingsPanel();
      }
    }
    document.addEventListener("click", onDocumentClick);

    function onDocumentKeydown(e) {
      if (e.key === "Escape") {
        closeStylePopover();
        closeSettingsPanel();
        syncKeepVisible();
      }
    }
    document.addEventListener("keydown", onDocumentKeydown);

    sendBtn.addEventListener("click", submitDanmaku);
    inputEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        submitDanmaku();
      }
    });
    refreshBtn.addEventListener("click", fetchDanmaku);

    // Settings panel interactions
    settingsPanel.querySelectorAll(".od-tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const targetTab = btn.dataset.tab;
        settingsPanel.querySelectorAll(".od-tab-btn").forEach((b) => {
          b.classList.toggle("od-active", b === btn);
        });
        settingsPanel.querySelectorAll(".od-tab-body").forEach((body) => {
          body.style.display = body.dataset.body === targetTab ? "block" : "none";
        });
      });
    });

    settingsPanel.querySelector(".od-in-opacity").addEventListener("input", (e) => {
      settings.opacity = Number(e.target.value) / 100;
      settingsPanel.querySelector(".od-val-opacity").textContent = `${e.target.value}%`;
      saveSettings(settings);
      engine.applySettings();
    });

    settingsPanel.querySelector(".od-in-fontsize").addEventListener("input", (e) => {
      settings.fontSize = Number(e.target.value);
      settingsPanel.querySelector(".od-val-fontsize").textContent = `${settings.fontSize}px`;
      saveSettings(settings);
    });

    settingsPanel.querySelector(".od-in-speed").addEventListener("input", (e) => {
      settings.speed = Number(e.target.value);
      settingsPanel.querySelector(".od-val-speed").textContent = `${settings.speed}x`;
      saveSettings(settings);
    });

    settingsPanel.querySelectorAll(".od-area-row .od-mode-chip").forEach((btn) => {
      btn.addEventListener("click", () => {
        settings.area = Number(btn.dataset.area);
        saveSettings(settings);
        syncPrefsUi();
      });
    });

    [
      [".od-hide-scroll", "hideScroll"],
      [".od-hide-top", "hideTop"],
      [".od-hide-bottom", "hideBottom"],
    ].forEach(([sel, key]) => {
      settingsPanel.querySelector(sel).addEventListener("change", (e) => {
        settings[key] = e.target.checked;
        saveSettings(settings);
      });
    });

    settingsPanel.querySelector(".od-in-keywords").addEventListener("input", (e) => {
      settings.blockKeywords = e.target.value;
      saveSettings(settings);
    });

    settingsPanel.querySelector(".od-save-api").addEventListener("click", () => {
      const apiInput = settingsPanel.querySelector(".od-in-api");
      const errorEl = settingsPanel.querySelector(".od-api-error");
      const result = validateApiBase(apiInput.value);
      if (!result.ok) {
        apiInput.classList.add("od-invalid");
        apiInput.setAttribute("aria-invalid", "true");
        errorEl.textContent = result.error;
        errorEl.classList.add("od-open");
        setStatus(result.error, true);
        return;
      }
      apiInput.classList.remove("od-invalid");
      apiInput.removeAttribute("aria-invalid");
      errorEl.textContent = "";
      errorEl.classList.remove("od-open");

      const changed = result.value !== normalizeApiBase(settings.apiBase);
      settings.apiBase = result.value;
      if (changed && settings.adminToken) {
        // Never carry an admin token over to a different backend.
        settings.adminToken = "";
        settingsPanel.querySelector(".od-in-admin-token").value = "";
        setStatus("接口地址已保存，管理员口令已清除");
      } else {
        setStatus("接口地址已保存");
      }
      saveSettings(settings);
      syncPrefsUi();
      lastSeenId = 0;
      fetchDanmaku();
    });

    settingsPanel.querySelector(".od-admin-load").addEventListener("click", loadAdminList);
    settingsPanel
      .querySelector(".od-admin-clear-token")
      .addEventListener("click", () => {
        settings.adminToken = "";
        saveSettings(settings);
        settingsPanel.querySelector(".od-in-admin-token").value = "";
        setStatus("管理员口令已清除");
      });

    // Fullscreen docking & idle auto-hide
    const FS_IDLE_HIDE_MS = 2500;
    let isFullscreenActive = false;
    let fsIdleTimer = null;

    function syncKeepVisible() {
      const keep =
        stylePopover.classList.contains("od-open") ||
        sendBar.contains(document.activeElement);
      sendBar.classList.toggle("od-keep-visible", keep);
    }

    function scheduleFsHide() {
      if (fsIdleTimer) {
        clearTimeout(fsIdleTimer);
        fsIdleTimer = null;
      }
      if (!isFullscreenActive) return;
      if (targets.video.paused) {
        sendBar.classList.remove("od-fs-hidden");
        return;
      }
      fsIdleTimer = setTimeout(() => {
        if (
          isFullscreenActive &&
          !targets.video.paused &&
          !sendBar.matches(":hover") &&
          !sendBar.contains(document.activeElement) &&
          !stylePopover.classList.contains("od-open")
        ) {
          sendBar.classList.add("od-fs-hidden");
        }
      }, FS_IDLE_HIDE_MS);
    }

    function revealFsBar() {
      if (!isFullscreenActive) return;
      sendBar.classList.remove("od-fs-hidden");
      scheduleFsHide();
    }

    const fsRevealEvents = ["mousemove", "mousedown", "touchstart", "keydown"];
    fsRevealEvents.forEach((evt) => {
      targets.playerRoot.addEventListener(evt, revealFsBar, { passive: true });
    });

    sendBar.addEventListener("mouseleave", scheduleFsHide);
    sendBar.addEventListener("focusin", () => {
      syncKeepVisible();
      revealFsBar();
    });
    sendBar.addEventListener("focusout", () => {
      setTimeout(() => {
        syncKeepVisible();
        scheduleFsHide();
      }, 0);
    });

    function onVideoPauseFs() {
      if (isFullscreenActive) {
        sendBar.classList.remove("od-fs-hidden");
        if (fsIdleTimer) {
          clearTimeout(fsIdleTimer);
          fsIdleTimer = null;
        }
      }
    }
    targets.video.addEventListener("play", scheduleFsHide);
    targets.video.addEventListener("playing", scheduleFsHide);
    targets.video.addEventListener("pause", onVideoPauseFs);

    function handleFullscreenChange() {
      const fsEl = document.fullscreenElement;
      const isFs = Boolean(
        fsEl && (fsEl === targets.playerRoot || targets.playerRoot.contains(fsEl) || fsEl.contains(targets.playerRoot))
      );
      isFullscreenActive = isFs;
      if (isFs) {
        sendBar.classList.add("od-fullscreen");
        sendBar.classList.remove("od-fs-hidden");
        targets.playerRoot.appendChild(sendBar);
        syncKeepVisible();
        scheduleFsHide();
      } else {
        if (fsIdleTimer) {
          clearTimeout(fsIdleTimer);
          fsIdleTimer = null;
        }
        sendBar.classList.remove("od-fullscreen", "od-fs-hidden", "od-keep-visible");
        targets.playerRoot.insertAdjacentElement("afterend", sendBar);
      }
      setTimeout(() => engine.measure(), 80);
    }

    document.addEventListener("fullscreenchange", handleFullscreenChange);

    syncPrefsUi();
    syncToggleUi();
    fetchDanmaku();
    pollTimer = setInterval(pollDanmaku, POLL_INTERVAL_MS);

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      if (pollTimer) clearInterval(pollTimer);
      if (cooldownTimer) clearInterval(cooldownTimer);
      if (fsIdleTimer) clearTimeout(fsIdleTimer);
      document.removeEventListener("click", onDocumentClick);
      document.removeEventListener("keydown", onDocumentKeydown);
      document.removeEventListener("fullscreenchange", handleFullscreenChange);
      fsRevealEvents.forEach((evt) => {
        targets.playerRoot.removeEventListener(evt, revealFsBar);
      });
      targets.video.removeEventListener("play", scheduleFsHide);
      targets.video.removeEventListener("playing", scheduleFsHide);
      targets.video.removeEventListener("pause", onVideoPauseFs);
      engine.destroy();
      toggleBtn.remove();
      gearBtn.remove();
      sendBar.remove();
      settingsPanel.remove();
      delete targets.playerRoot.dataset.odMounted;
    }

    return {
      destroy,
      videoId,
      video: targets.video,
      playerRoot: targets.playerRoot,
      isAlive() {
        return (
          !destroyed &&
          targets.playerRoot.isConnected &&
          targets.video.isConnected &&
          sendBar.isConnected
        );
      },
    };
  }

  /* -------------------- Bootstrap -------------------- */

  function init() {
    injectStyles();

    let currentApp = null;
    let checkScheduled = false;

    function ensureMounted() {
      const adapter = findMatchingAdapter();
      const videoId = adapter ? adapter.getVideoId(window.location) : null;

      if (!adapter || !videoId) {
        if (currentApp) {
          currentApp.destroy();
          currentApp = null;
        }
        return;
      }

      const targets = adapter.findMountTargets();
      if (!targets) {
        // Player not in the DOM (yet, or being replaced). Keep any existing
        // app only while its own DOM is still alive.
        if (currentApp && (currentApp.videoId !== videoId || !currentApp.isAlive())) {
          currentApp.destroy();
          currentApp = null;
        }
        return;
      }

      const stillCurrent =
        currentApp &&
        currentApp.videoId === videoId &&
        currentApp.video === targets.video &&
        currentApp.playerRoot === targets.playerRoot &&
        currentApp.isAlive();
      if (stillCurrent) return;

      if (currentApp) {
        currentApp.destroy();
        currentApp = null;
      }
      currentApp = mountDanmakuApp(adapter, targets);
    }

    function scheduleCheck() {
      if (checkScheduled) return;
      checkScheduled = true;
      setTimeout(() => {
        checkScheduled = false;
        ensureMounted();
      }, 250);
    }

    ensureMounted();

    // SPA navigation and player replacement: watch DOM mutations, history
    // navigation, and (as a cheap safety net for pushState-only changes
    // that produce no observable mutation) a 1s URL/player check.
    const observer = new MutationObserver((records) => {
      // Ignore mutations caused by our own UI/engine (danmaku spawning etc.).
      const relevant = records.some((record) => {
        const node =
          record.target.nodeType === 1 ? record.target : record.target.parentElement;
        return !node?.closest?.(".od-stage, .od-send-bar, .od-settings-panel");
      });
      if (relevant) scheduleCheck();
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    window.addEventListener("popstate", scheduleCheck);
    window.addEventListener("hashchange", scheduleCheck);
    setInterval(ensureMounted, 1000);
  }

  init();
})();
