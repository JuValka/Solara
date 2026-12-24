/**
 * Cloudflare Pages 中间件 —— 可选登录门禁。
 *
 * 运行时变量（Pages 项目 → 设置 → 环境变量）：
 *  - LOGIN_PASSWORD  登录密码；未设置或为空 = 公开访问，不做任何拦截
 *  - LOGIN_PATH      登录入口路径，默认 /login（可设为 /xxx 等任意单段路径）
 *  - LOGIN_SECRET    可选，签名密钥附加项（改密码/换入口点后旧 Cookie 自然失效）
 *  - AUTH_KV         可选，KV 命名空间绑定：用于跨节点持久化登录失败计数；
 *                    未绑定时退化为单个 isolate 内存计数
 *
 * 行为：
 *  - 已设置密码：未携带有效 Cookie 的请求一律 302 到登录入口；
 *    登录入口返回 login.html；登录失败 10 秒内超过 10 次 → 封禁 10 分钟。
 *  - 封禁键包含「密码 + 登录入口 + IP」的指纹，
 *    因此修改密码或更换登录入口路径会自动解除封禁。
 */

const DEFAULT_LOGIN_PATH = "/login";
const COOKIE_NAME = "solara_auth";
const SESSION_MAX_AGE = 30 * 24 * 60 * 60 * 1000; // 30 天
const FAIL_WINDOW = 10 * 1000;                    // 10 秒
const FAIL_LIMIT = 10;                            // 超过 10 次
const BLOCK_TIME = 10 * 60 * 1000;                // 封禁 10 分钟

interface RateRecord { count: number; start: number; blockedUntil: number }

const memStore = new Map<string, RateRecord>();

const encoder = new TextEncoder();

function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extra,
    },
  });
}

function normalizePath(raw: unknown): string {
  const s = String(raw ?? "").trim() || DEFAULT_LOGIN_PATH;
  const withSlash = s.startsWith("/") ? s : `/${s}`;
  const trimmed = withSlash.replace(/\/+$/, "");
  return trimmed || "/";
}

function toB64Url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function hmac(secret: string, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(msg));
  return toB64Url(new Uint8Array(sig));
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function cookieValue(request: Request): string {
  const raw = request.headers.get("Cookie") || "";
  for (const part of raw.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === COOKIE_NAME) return rest.join("=");
  }
  return "";
}

function secretOf(password: string, env: any): string {
  return `${password}|${env?.LOGIN_SECRET || "solara-auth-v1"}`;
}

async function verifySession(request: Request, password: string, env: any): Promise<boolean> {
  const value = cookieValue(request);
  const dot = value.indexOf(".");
  if (dot <= 0) return false;
  const stamp = value.slice(0, dot);
  const sig = value.slice(dot + 1);
  const issued = parseInt(stamp, 36);
  if (!Number.isFinite(issued) || Date.now() - issued > SESSION_MAX_AGE) return false;
  const expect = await hmac(secretOf(password, env), stamp);
  return safeEqual(sig, expect);
}

async function buildCookie(password: string, env: any, url: URL): Promise<string> {
  const stamp = Date.now().toString(36);
  const sig = await hmac(secretOf(password, env), stamp);
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return `${COOKIE_NAME}=${stamp}.${sig}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_MAX_AGE / 1000)}${secure}`;
}

async function rateKey(password: string, loginPath: string, ip: string): Promise<string> {
  const fp = await sha256Hex(`${password}\u0000${loginPath}\u0000${ip}`);
  return `rl:${fp.slice(0, 32)}`;
}

async function rateGet(env: any, key: string): Promise<RateRecord | null> {
  const kv = env?.AUTH_KV;
  if (kv && typeof kv.get === "function") {
    try { return (await kv.get(key, "json")) as RateRecord | null; } catch { /* 降级内存 */ }
  }
  return memStore.get(key) || null;
}

async function rateSet(env: any, key: string, rec: RateRecord): Promise<void> {
  const kv = env?.AUTH_KV;
  if (kv && typeof kv.put === "function") {
    try {
      await kv.put(key, JSON.stringify(rec), { expirationTtl: 700 });
      return;
    } catch { /* 降级内存 */ }
  }
  if (memStore.size > 2000) memStore.clear();
  memStore.set(key, rec);
}

async function rateClear(env: any, key: string): Promise<void> {
  const kv = env?.AUTH_KV;
  if (kv && typeof kv.delete === "function") {
    try { await kv.delete(key); } catch { /* ignore */ }
  }
  memStore.delete(key);
}

function blockedResponse(rec: RateRecord): Response {
  const left = Math.max(1, Math.ceil((rec.blockedUntil - Date.now()) / 1000));
  return json(
    { ok: false, error: "blocked", retry_after: left },
    429,
    { "Retry-After": String(left) },
  );
}

async function handleLogin(request: Request, env: any, password: string, loginPath: string): Promise<Response> {
  const ip = request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "unknown";
  const key = await rateKey(password, loginPath, ip);

  const rec = await rateGet(env, key);
  if (rec && rec.blockedUntil > Date.now()) return blockedResponse(rec);

  let input = "";
  try {
    const body: any = await request.json();
    input = String(body?.password ?? "");
  } catch { input = ""; }

  if (input && safeEqual(input, password)) {
    await rateClear(env, key);
    return json({ ok: true }, 200, { "Set-Cookie": await buildCookie(password, env, new URL(request.url)) });
  }

  const now = Date.now();
  let count = 1;
  let start = now;
  if (rec && now - rec.start <= FAIL_WINDOW) {
    count = rec.count + 1;
    start = rec.start;
  }
  const blockedUntil = count > FAIL_LIMIT ? now + BLOCK_TIME : 0;
  const next: RateRecord = { count, start, blockedUntil };
  await rateSet(env, key, next);

  if (blockedUntil) {
    return json(
      { ok: false, error: "blocked", retry_after: Math.ceil(BLOCK_TIME / 1000) },
      429,
      { "Retry-After": String(Math.ceil(BLOCK_TIME / 1000)) },
    );
  }
  return json({ ok: false, error: "invalid", attempts: count }, 401);
}

export const onRequest = async (context: any): Promise<Response> => {
  const { request, env } = context;
  const password = String(env?.LOGIN_PASSWORD ?? "").trim();
  const loginPath = normalizePath(env?.LOGIN_PATH);

  const url = new URL(request.url);
  const path = url.pathname;

  // 会话状态：无论是否设置密码都返回，前端用它做兜底跳转
  if (path === "/api/auth/session") {
    if (!password) return json({ required: false, path: loginPath, authed: true });
    return json({ required: true, path: loginPath, authed: await verifySession(request, password, env) });
  }

  // 未设置密码 = 公开访问
  if (!password) return context.next();

  if (path === "/api/auth/login") {
    if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
    return handleLogin(request, env, password, loginPath);
  }

  if (path === "/api/auth/logout") {
    return new Response(null, {
      status: 302,
      headers: {
        Location: loginPath,
        "Set-Cookie": `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
      },
    });
  }

  // 登录入口：渲染 login.html（支持任意自定义路径）
  if (path === loginPath) {
    const asset = await env.ASSETS.fetch(new URL("/login.html", url.origin));
    return new Response(asset.body, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }

  if (await verifySession(request, password, env)) return context.next();

  // 未登录：跳转登录入口，并带上原始目标
  const next = `${path}${url.search}`;
  const target = `${loginPath}?next=${encodeURIComponent(next)}`;
  return new Response(null, { status: 302, headers: { Location: target, "Cache-Control": "no-store" } });
};
