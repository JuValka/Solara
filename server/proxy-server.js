/**
 * 零依赖本地静态服务 + 音乐 API 代理。
 *
 * 路由约定：
 *  - 静态资源：直接读取站点根目录文件。
 *  - /proxy?types=search|playlist|url|lyric|pic  → 转发到上游音乐 API（白名单内）。
 *  - /proxy?target=<kuwo-url>                  → 酷我音频流代理（带 Range）。
 *  - 其它任何未知接口 / 路径：不转发、不鉴权、不跳转登录，按默认空态返回。
 *
 * 环境变量：
 *  - PORT          监听端口，默认 8787
 *  - API_BASE_URL  上游音乐 API 地址
 */

const http = require("http");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");

const ROOT = path.join(__dirname, "..");
const PORT = Number(process.env.PORT || 8787);
const API_BASE_URL = process.env.API_BASE_URL || "https://music-api.gdstudio.xyz/api.php";

/* ---------------- 可选登录门禁（与 Pages 中间件行为一致） ---------------- */
const LOGIN_PASSWORD = String(process.env.LOGIN_PASSWORD || "").trim();
const LOGIN_PATH = normalizeLoginPath(process.env.LOGIN_PATH);
const AUTH_COOKIE = "solara_auth";
const DEVICE_COOKIE = "solara_did";
const AUTH_MAX_AGE = 30 * 24 * 60 * 60 * 1000;
const DEVICE_MAX_AGE = 365 * 24 * 60 * 60;
const RESET_AFTER = 60 * 60 * 1000;   // 连续失败空档 > 1 小时则重新计数
const FAIL_LIMIT = 10;                // 连续失败超过 10 次
const BLOCK_TIME = 10 * 60 * 1000;    // 之后禁止登录 10 分钟
const rateStore = new Map();
const crypto = require("crypto");

function normalizeLoginPath(raw) {
  const s = String(raw || "").trim() || "/login";
  const withSlash = s.startsWith("/") ? s : `/${s}`;
  const trimmed = withSlash.replace(/\/+$/, "");
  return trimmed || "/";
}

function authSecret() {
  return `${LOGIN_PASSWORD}|${process.env.LOGIN_SECRET || "solara-auth-v1"}`;
}

function authSign(msg) {
  return crypto.createHmac("sha256", authSecret()).update(msg).digest("base64")
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function authCookieOf(req) {
  const raw = req.headers.cookie || "";
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx > -1 && part.slice(0, idx).trim() === AUTH_COOKIE) return part.slice(idx + 1).trim();
  }
  return "";
}

function isAuthed(req) {
  const value = authCookieOf(req);
  const dot = value.indexOf(".");
  if (dot <= 0) return false;
  const stamp = value.slice(0, dot);
  const sig = value.slice(dot + 1);
  const issued = parseInt(stamp, 36);
  if (!Number.isFinite(issued) || Date.now() - issued > AUTH_MAX_AGE) return false;
  const expect = authSign(stamp);
  return sig.length === expect.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect));
}

function authCookieHeader(req) {
  const stamp = Date.now().toString(36);
  const sig = authSign(stamp);
  const secure = (req.headers["x-forwarded-proto"] || "").includes("https") ? "; Secure" : "";
  return `${AUTH_COOKIE}=${stamp}.${sig}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(AUTH_MAX_AGE / 1000)}${secure}`;
}

function ipOf(req) {
  return req.headers["cf-connecting-ip"]
    || (req.headers["x-forwarded-for"] || "").split(",")[0].trim()
    || req.socket.remoteAddress
    || "unknown";
}

function deviceIdOf(req) {
  const raw = req.headers.cookie || "";
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx > -1 && part.slice(0, idx).trim() === DEVICE_COOKIE) return part.slice(idx + 1).trim();
  }
  return "";
}

function newDeviceId() {
  return crypto.randomBytes(16).toString("hex");
}

function deviceCookieHeader(req, id) {
  const secure = (req.headers["x-forwarded-proto"] || "").includes("https") ? "; Secure" : "";
  return `${DEVICE_COOKIE}=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${DEVICE_MAX_AGE}${secure}`;
}

/** 设备维度 + IP 维度两个限流键；无设备 Cookie 时设备维度退化为 IP */
function rateKeys(req) {
  const ip = ipOf(req);
  let device = deviceIdOf(req);
  const isNew = !device;
  if (!device) device = newDeviceId();
  const prefix = `${LOGIN_PASSWORD}\u0000${LOGIN_PATH}\u0000`;
  const h = (v) => crypto.createHash("sha256").update(v).digest("hex").slice(0, 32);
  return {
    keys: isNew ? [`rl:i:${h(prefix + ip)}`] : [`rl:d:${h(prefix + device)}`, `rl:i:${h(prefix + ip)}`],
    deviceId: device,
    isNew,
  };
}

/** 本次新分配了设备标识时，把设备 Cookie 合并进响应头 */
function withDeviceHeaders(req, deviceId, isNew, extra) {
  const headers = { ...(extra || {}) };
  if (isNew) {
    const cookie = deviceCookieHeader(req, deviceId);
    const existing = headers["Set-Cookie"];
    headers["Set-Cookie"] = existing ? [existing, cookie] : cookie;
  }
  return headers;
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (chunk) => { data += chunk; if (data.length > 4096) req.destroy(); });
    req.on("end", () => resolve(data));
    req.on("error", () => resolve(""));
  });
}

async function handleAuthLogin(req, res) {
  const { keys, deviceId, isNew } = rateKeys(req);

  // 设备或 IP 任一维度处于封禁 → 禁止登录
  let left = 0;
  for (const key of keys) {
    const rec = rateStore.get(key);
    if (rec && rec.blockedUntil > Date.now()) {
      left = Math.max(left, Math.ceil((rec.blockedUntil - Date.now()) / 1000));
    }
  }
  if (left > 0) {
    return sendJson(res, 429, { ok: false, error: "blocked", retry_after: left },
      withDeviceHeaders(req, deviceId, isNew, { "Retry-After": String(left) }));
  }

  let body = {};
  try { body = JSON.parse(await readBody(req) || "{}"); } catch (_) { body = {}; }
  const input = String(body.password || "");

  if (input && input === LOGIN_PASSWORD) {
    for (const key of keys) rateStore.delete(key);
    return sendJson(res, 200, { ok: true },
      withDeviceHeaders(req, deviceId, isNew, { "Set-Cookie": authCookieHeader(req) }));
  }

  // 连续失败计数：成功登录清零；距上次失败超过 RESET_AFTER 视为断档，从 1 重新计
  const now = Date.now();
  let attempts = 0;
  let blockUntil = 0;
  for (const key of keys) {
    const rec = rateStore.get(key);
    const count = rec && now - rec.lastFail <= RESET_AFTER ? rec.count + 1 : 1;
    const nextBlock = count > FAIL_LIMIT ? now + BLOCK_TIME : 0;
    rateStore.set(key, { count, lastFail: now, blockedUntil: nextBlock });
    attempts = Math.max(attempts, count);
    blockUntil = Math.max(blockUntil, nextBlock);
  }

  if (blockUntil) {
    const secs = Math.max(1, Math.ceil((blockUntil - now) / 1000));
    return sendJson(res, 429, { ok: false, error: "blocked", retry_after: secs },
      withDeviceHeaders(req, deviceId, isNew, { "Retry-After": String(secs) }));
  }
  return sendJson(res, 401, { ok: false, error: "invalid", attempts },
    withDeviceHeaders(req, deviceId, isNew));
}

function serveLoginPage(res, req) {
  fs.readFile(path.join(ROOT, "login.html"), (err, data) => {
    if (err) return sendJson(res, 500, { error: "login_page_missing" });
    const headers = { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" };
    // 先给浏览器种下设备标识，后续失败计数才能落到这台设备
    if (req && !deviceIdOf(req)) headers["Set-Cookie"] = deviceCookieHeader(req, newDeviceId());
    res.writeHead(200, headers);
    res.end(data);
  });
}

// 仅处理白名单内的已有接口
const ALLOWED_TYPES = new Set(["search", "playlist", "url", "lyric", "pic"]);
const KUWO_HOST = /(^|\.)kuwo\.cn$/i;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".mp3": "audio/mpeg",
  ".flac": "audio/flac",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

// 简易内存缓存（5 分钟），空搜索结果不缓存
const cache = new Map();
const CACHE_TTL = 300 * 1000;

function sendJson(res, status, body, headers = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(text);
}

function readStatic(req, res) {
  let pathname = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (pathname === "/") pathname = "/index.html";
  const filePath = path.join(ROOT, path.normalize(pathname));
  if (!filePath.startsWith(ROOT)) {
    return sendJson(res, 403, { error: "forbidden" });
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      // 未知静态路径：返回空态，不重定向到任何登录页
      return sendJson(res, 404, { error: "not_found" });
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
    res.end(data);
  });
}

async function relayApi(req, res, reqUrl) {
  const type = reqUrl.searchParams.get("types");

  // 接口类型不在白名单：不处理，返回默认空态
  if (!ALLOWED_TYPES.has(type)) {
    const fallback = type === "search" ? [] : {};
    return sendJson(res, 200, fallback);
  }

  const cacheKey = reqUrl.searchParams.toString();
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.ts < CACHE_TTL) {
    res.writeHead(200, {
      "Content-Type": cached.contentType,
      "Access-Control-Allow-Origin": "*",
      "X-Cache-Status": "HIT",
    });
    return res.end(cached.body);
  }

  const upstream = new URL(API_BASE_URL);
  reqUrl.searchParams.forEach((value, key) => {
    if (key === "target" || key === "callback" || key === "s" || key === "nocache") return;
    upstream.searchParams.set(key, value);
  });

  let upstreamResp;
  try {
    upstreamResp = await fetch(upstream.toString(), {
      headers: { "User-Agent": "Meting/1.5.0", Accept: "application/json" },
    });
  } catch (err) {
    console.error("[proxy] 上游请求失败:", err.message);
    return sendJson(res, 502, type === "search" ? [] : {});
  }

  const body = await upstreamResp.text();
  const contentType = upstreamResp.headers.get("content-type") || "application/json; charset=utf-8";

  const isEmptySearch = type === "search" && body.trim() === "[]";
  const isError = body.includes('"error"') || body.includes('"status":0');
  const shouldCache = upstreamResp.status === 200 && !isEmptySearch && !isError;

  if (shouldCache) {
    cache.set(cacheKey, { body, contentType, ts: Date.now() });
  }

  res.writeHead(upstreamResp.status, {
    "Content-Type": contentType,
    "Access-Control-Allow-Origin": "*",
    "X-Cache-Status": "MISS",
    "Cache-Control": shouldCache ? "public, max-age=300" : "no-store",
  });
  res.end(body);
}

async function relayKuwo(req, res, targetRaw) {
  let target;
  try {
    target = new URL(targetRaw);
  } catch (_) {
    return sendJson(res, 400, { error: "invalid_target" });
  }
  if (!KUWO_HOST.test(target.hostname) || !/^https?:$/.test(target.protocol)) {
    return sendJson(res, 400, { error: "invalid_target" });
  }
  target.protocol = "http:";

  const controller = new AbortController();
  req.on("close", () => controller.abort());

  try {
    const upstream = await fetch(target.toString(), {
      headers: {
        "User-Agent": req.headers["user-agent"] || "Mozilla/5.0",
        Referer: "https://www.kuwo.cn/",
        ...(req.headers.range ? { Range: req.headers.range } : {}),
      },
      signal: controller.signal,
    });
    const headers = {};
    ["content-type", "cache-control", "accept-ranges", "content-length", "content-range", "etag"].forEach((h) => {
      const v = upstream.headers.get(h);
      if (v) headers[h] = v;
    });
    headers["Access-Control-Allow-Origin"] = "*";
    res.writeHead(upstream.status, headers);
    const { Readable } = require("stream");
    Readable.fromWeb(upstream.body).pipe(res);
  } catch (err) {
    if (err.name !== "AbortError") console.error("[proxy] 酷我流失败:", err.message);
    if (!res.headersSent) sendJson(res, 502, { error: "upstream_error" });
  }
}

// 本地 standalone 不绑定 D1：存储接口一律返回不可用，前端回退 localStorage
function handleStorage(req, res) {
  if (req.method === "GET") return sendJson(res, 200, { d1Available: false, data: {} });
  return sendJson(res, 200, { d1Available: false, data: {} });
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,HEAD,POST,DELETE,OPTIONS",
      "Access-Control-Allow-Headers": "*",
    });
    return res.end();
  }

  const reqUrl = new URL(req.url, "http://x");

  // 会话状态：无论是否设置密码都返回
  if (reqUrl.pathname === "/api/auth/session") {
    return sendJson(res, 200, {
      required: !!LOGIN_PASSWORD,
      path: LOGIN_PATH,
      authed: LOGIN_PASSWORD ? isAuthed(req) : true,
    });
  }

  if (LOGIN_PASSWORD) {
    if (reqUrl.pathname === "/api/auth/login") {
      if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      return handleAuthLogin(req, res);
    }
    if (reqUrl.pathname === "/api/auth/logout") {
      res.writeHead(302, {
        Location: LOGIN_PATH,
        "Set-Cookie": `${AUTH_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
      });
      return res.end();
    }
    if (reqUrl.pathname === LOGIN_PATH) return serveLoginPage(res, req);
    if (!isAuthed(req)) {
      const next = `${reqUrl.pathname}${reqUrl.search}`;
      res.writeHead(302, { Location: `${LOGIN_PATH}?next=${encodeURIComponent(next)}`, "Cache-Control": "no-store" });
      return res.end();
    }
  }

  if (reqUrl.pathname === "/api/storage") return handleStorage(req, res);

  if (req.method !== "GET" && req.method !== "HEAD") {
    return sendJson(res, 405, { error: "method_not_allowed" });
  }

  if (reqUrl.pathname === "/proxy") {
    const target = reqUrl.searchParams.get("target");
    if (target) return relayKuwo(req, res, target);
    return relayApi(req, res, reqUrl);
  }

  // 其它路径：仅当像静态资源时读取文件；未知接口一律空态返回，不做跳转
  return readStatic(req, res);
});

server.listen(PORT, () => {
  console.log(`Solara H5 已启动: http://localhost:${PORT}`);
  console.log(`上游 API: ${API_BASE_URL}`);
});
