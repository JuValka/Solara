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
 *    登录入口返回 login.html。
 *  - 防爆破：按「设备（solara_did Cookie，缺失时用 IP 代）+ 客户端 IP」两个维度统计**连续失败**，
 *    连续失败超过 10 次即禁止该设备 / 该 IP 再登录 10 分钟；成功登录清零，
 *    距上次失败超过 1 小时自动重新计数。
 *  - 封禁键包含「密码 + 登录入口」派生指纹，
 *    因此修改密码或更换登录入口路径会自动解除封禁。
 */

const DEFAULT_LOGIN_PATH = "/login";
const COOKIE_NAME = "solara_auth";
const DEVICE_COOKIE = "solara_did";            // 设备标识（HttpOnly，1 年）
const SESSION_MAX_AGE = 30 * 24 * 60 * 60 * 1000; // 30 天
const DEVICE_MAX_AGE = 365 * 24 * 60 * 60;        // 设备标识保留 1 年
const RESET_AFTER = 60 * 60 * 1000;               // 连续失败空档 > 1 小时则重新计数
const FAIL_LIMIT = 10;                            // 连续失败超过 10 次
const BLOCK_TIME = 10 * 60 * 1000;                // 之后禁止登录 10 分钟

interface RateRecord { count: number; lastFail: number; blockedUntil: number }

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

/** 读取设备标识（Cookie）；缺失时返回空串，由调用方生成新值 */
function deviceIdOf(request: Request): string {
  const raw = request.headers.get("Cookie") || "";
  for (const part of raw.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === DEVICE_COOKIE) return rest.join("=");
  }
  return "";
}

function ipOf(request: Request): string {
  return request.headers.get("CF-Connecting-IP")
    || (request.headers.get("X-Forwarded-For") || "").split(",")[0].trim()
    || "unknown";
}

function newDeviceId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function deviceCookie(id: string, url: URL): string {
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return `${DEVICE_COOKIE}=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${DEVICE_MAX_AGE}${secure}`;
}

/** 本次新分配了设备标识时，把 Cookie 补到响应上 */
function withDeviceCookie(res: Response, id: string, isNew: boolean, url: URL): Response {
  if (!isNew) return res;
  const headers = new Headers(res.headers);
  headers.append("Set-Cookie", deviceCookie(id, url));
  return new Response(res.body, { status: res.status, headers });
}

/**
 * 设备维度 + IP 维度两个限流键：任一维度超限即禁止登录。
 * 没有设备 Cookie 时（例如刻意清 Cookie 重试），设备维度直接退化为 IP 维度。
 */
async function rateKeys(password: string, loginPath: string, request: Request) {
  const ip = ipOf(request);
  let device = deviceIdOf(request);
  const isNew = !device;
  if (!device) device = newDeviceId();
  const prefix = `${password}\u0000${loginPath}\u0000`;
  const ipKey = `rl:i:${(await sha256Hex(prefix + ip)).slice(0, 32)}`;
  const deviceKey = `rl:d:${(await sha256Hex(prefix + device)).slice(0, 32)}`;
  return { keys: isNew ? [ipKey] : [deviceKey, ipKey], deviceId: device, isNew };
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
      await kv.put(key, JSON.stringify(rec), { expirationTtl: 7200 });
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

/** 任一维度处于封禁时，返回剩余秒数（0 表示可继续尝试） */
async function blockedSeconds(env: any, keys: string[]): Promise<number> {
  let left = 0;
  for (const key of keys) {
    const rec = await rateGet(env, key);
    if (rec && rec.blockedUntil > Date.now()) {
      left = Math.max(left, Math.ceil((rec.blockedUntil - Date.now()) / 1000));
    }
  }
  return left;
}

function blockedResponse(seconds: number): Response {
  return json(
    { ok: false, error: "blocked", retry_after: seconds },
    429,
    { "Retry-After": String(seconds) },
  );
}

async function handleLogin(request: Request, env: any, password: string, loginPath: string): Promise<Response> {
  const url = new URL(request.url);
  const { keys, deviceId, isNew } = await rateKeys(password, loginPath, request);

  const left = await blockedSeconds(env, keys);
  if (left > 0) return withDeviceCookie(blockedResponse(left), deviceId, isNew, url);

  let input = "";
  try {
    const body: any = await request.json();
    input = String(body?.password ?? "");
  } catch { input = ""; }

  if (input && safeEqual(input, password)) {
    for (const key of keys) await rateClear(env, key);
    const ok = json({ ok: true }, 200, { "Set-Cookie": await buildCookie(password, env, url) });
    return withDeviceCookie(ok, deviceId, isNew, url);
  }

  // 连续失败计数：成功登录即清零；距上次失败超过 RESET_AFTER 视为断档，从 1 重新计
  const now = Date.now();
  let attempts = 0;
  let blockUntil = 0;
  for (const key of keys) {
    const rec = await rateGet(env, key);
    const count = rec && now - rec.lastFail <= RESET_AFTER ? rec.count + 1 : 1;
    const nextBlock = count > FAIL_LIMIT ? now + BLOCK_TIME : 0;
    await rateSet(env, key, { count, lastFail: now, blockedUntil: nextBlock });
    attempts = Math.max(attempts, count);
    blockUntil = Math.max(blockUntil, nextBlock);
  }

  if (blockUntil) {
    const secs = Math.max(1, Math.ceil((blockUntil - now) / 1000));
    return withDeviceCookie(blockedResponse(secs), deviceId, isNew, url);
  }
  return withDeviceCookie(json({ ok: false, error: "invalid", attempts }, 401), deviceId, isNew, url);
}

/**
 * 门禁核心：与部署形态无关，Pages 与 Workers 共用同一份逻辑。
 * next 由调用方提供（Pages 里是 context.next()，Workers 里是自行分流的 fetch）。
 */
export async function guard(
  request: Request,
  env: any,
  next: () => Promise<Response>,
): Promise<Response> {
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
  if (!password) return next();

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
    const headers = new Headers({
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    // 先给浏览器种下设备标识，后续失败计数才能落到「这台设备」上
    if (!deviceIdOf(request)) headers.append("Set-Cookie", deviceCookie(newDeviceId(), url));
    return new Response(asset.body, { status: 200, headers });
  }

  if (await verifySession(request, password, env)) return next();

  // 未登录：跳转登录入口，并带上原始目标
  const rest = `${path}${url.search}`;
  const target = `${loginPath}?next=${encodeURIComponent(rest)}`;
  return new Response(null, { status: 302, headers: { Location: target, "Cache-Control": "no-store" } });
}

/** Cloudflare Pages 入口（functions/_middleware.ts 约定） */
export const onRequest = async (context: any): Promise<Response> =>
  guard(context.request, context.env, () => context.next());

