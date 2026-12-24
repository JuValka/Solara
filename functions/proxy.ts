/**
 * Cloudflare Pages Function —— /proxy 音乐 API 代理。
 * 仅转发白名单内的已有接口；未知类型 / 缺失接口按默认空态返回，不鉴权、不跳转登录。
 *
 * 绑定环境变量（可选）：API_BASE_URL
 */

const DEFAULT_API_BASE_URL = "https://music-api.gdstudio.xyz/api.php";
const ALLOWED_TYPES = new Set(["search", "playlist", "url", "lyric", "pic"]);
const KUWO_HOST = /(^|\.)kuwo\.cn$/i;

const SAFE_HEADERS = [
  "content-type", "cache-control", "accept-ranges",
  "content-length", "content-range", "etag", "last-modified", "expires",
];

function cors(init?: Headers): Headers {
  const h = new Headers();
  if (init) SAFE_HEADERS.forEach((k) => { const v = init.get(k); if (v) h.set(k, v); });
  h.set("Access-Control-Allow-Origin", "*");
  if (!h.has("Cache-Control")) h.set("Cache-Control", "no-store");
  return h;
}

async function proxyKuwo(targetRaw: string, request: Request): Promise<Response> {
  let target: URL;
  try { target = new URL(targetRaw); } catch { return new Response("Invalid target", { status: 400 }); }
  if (!KUWO_HOST.test(target.hostname) || !/^https?:$/.test(target.protocol)) {
    return new Response("Invalid target", { status: 400 });
  }
  target.protocol = "http:";

  const init: RequestInit = {
    headers: {
      "User-Agent": request.headers.get("User-Agent") ?? "Mozilla/5.0",
      Referer: "https://www.kuwo.cn/",
      ...(request.headers.get("Range") ? { Range: request.headers.get("Range")! } : {}),
    },
  };
  const upstream = await fetch(target.toString(), init);
  return new Response(upstream.body, { status: upstream.status, headers: cors(upstream.headers) });
}

// 按接口类型设置边缘缓存时间（秒）：歌词/封面几乎不变，久缓存；歌单/搜索短缓存；直链最短
const TTL_BY_TYPE: Record<string, number> = { lyric: 86400, pic: 86400, playlist: 900, search: 180, url: 60 };

async function proxyApi(url: URL, request: Request, env: any, waitUntil?: (p: Promise<any>) => void): Promise<Response> {
  const type = url.searchParams.get("types");

  // 非白名单接口：不处理，返回默认空态
  if (!ALLOWED_TYPES.has(type)) {
    return new Response(JSON.stringify(type === "search" ? [] : {}), {
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*" },
    });
  }

  const apiBase = (env?.API_BASE_URL as string) || DEFAULT_API_BASE_URL;
  const apiUrl = new URL(apiBase);
  url.searchParams.forEach((value, key) => {
    if (key === "target" || key === "callback" || key === "s" || key === "nocache") return;
    apiUrl.searchParams.set(key, value);
  });

  // 同一查询走缓存：前端已去掉随机签名参数，这里用 Cache API 在边缘保存结果，
  // 多端/多用户重复请求同一首歌词或封面时不再回源上游。
  const ttl = TTL_BY_TYPE[type as string] || 300;
  const cacheKey = apiUrl.toString();
  let cache: any = null;
  try { cache = (globalThis as any).caches?.default ?? null; } catch { cache = null; }
  if (cache && request.method === "GET" && ttl > 0) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
    } catch { /* 缓存异常时照常回源 */ }
  }

  let upstream: Response;
  try {
    upstream = await fetch(apiUrl.toString(), {
      headers: { "User-Agent": "Meting/1.5.0", Accept: "application/json" },
    });
  } catch {
    return new Response(JSON.stringify(type === "search" ? [] : {}), {
      status: 502,
      headers: { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*" },
    });
  }

  const body = await upstream.text();
  const headers = cors(upstream.headers);
  if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json; charset=utf-8");

  const isEmptySearch = type === "search" && body.trim() === "[]";
  const isError = body.includes('"error"') || body.includes('"status":0');
  const ok = upstream.status === 200 && !isEmptySearch && !isError;
  headers.set("Cache-Control", ok ? `public, s-maxage=${ttl}, max-age=${Math.min(ttl, 600)}` : "no-store");

  const res = new Response(body, { status: upstream.status, headers });

  if (cache && ok && ttl > 0) {
    const toStore = new Response(body, { status: 200, headers });
    const put = cache.put(cacheKey, toStore).catch(() => {});
    if (waitUntil) waitUntil(put); else void put;
  }

  return res;
}

export async function onRequest({ request, env, waitUntil }: { request: Request; env: any; waitUntil?: (p: Promise<any>) => void }): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET,HEAD,OPTIONS",
        "Access-Control-Allow-Headers": "*",
      },
    });
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405 });
  }

  const url = new URL(request.url);
  const target = url.searchParams.get("target");
  if (target) return proxyKuwo(target, request);
  return proxyApi(url, request, env, waitUntil);
}
