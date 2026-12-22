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

async function proxyApi(url: URL, request: Request, env: any): Promise<Response> {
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
  headers.set("Cache-Control", upstream.status === 200 && !isEmptySearch && !isError ? "public, s-maxage=300" : "no-store");

  return new Response(body, { status: upstream.status, headers });
}

export async function onRequest({ request, env }: { request: Request; env: any }): Promise<Response> {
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
  return proxyApi(url, request, env);
}
