/**
 * 前端登录兜底：服务端中间件已拦截未登录访问，
 * 这里再核对一次会话，避免静态缓存 / 边缘缓存漏过门禁时仍能直接进入主页。
 * 未设置 LOGIN_PASSWORD 时接口返回 required:false，直接放行。
 */
export async function ensureAuth() {
  try {
    const resp = await fetch("/api/auth/session", { cache: "no-store", headers: { Accept: "application/json" } });
    if (!resp.ok) return; // 无鉴权能力（如纯静态 / 未知部署）：按公开访问
    const data = await resp.json();
    if (!data || !data.required || data.authed) return;
    const path = typeof data.path === "string" && data.path.startsWith("/") ? data.path : "/login";
    const next = location.pathname + location.search;
    location.replace(`${path}?next=${encodeURIComponent(next)}`);
  } catch {
    /* 离线或接口异常：不阻断使用 */
  }
}
