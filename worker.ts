/**
 * Cloudflare Workers 入口（与 Pages 部署共存，同一份代码两种部署形态）。
 *
 * Pages 用约定式路由：functions/_middleware.ts + functions/proxy.ts + functions/api/storage.ts
 * Workers 只有一个 fetch 入口，因此这里手动复刻同一套分流，逻辑全部复用 functions/ 下的实现。
 *
 * 部署：wrangler.worker.toml（`npx wrangler deploy -c wrangler.worker.toml`）
 * 绑定：ASSETS（静态资源，wrangler.worker.toml 里已配）
 *       LOGIN_PASSWORD / LOGIN_PATH / LOGIN_SECRET / AUTH_KV / DB(D1) / HYPERDRIVE 与 Pages 完全一致
 */

import { guard } from "./functions/_middleware.ts";

type WorkerEnv = {
  ASSETS: { fetch(request: Request): Promise<Response> };
  LOGIN_PASSWORD?: string;
  LOGIN_PATH?: string;
  LOGIN_SECRET?: string;
  AUTH_KV?: KVNamespace;
  DB?: D1Database;
  HYPERDRIVE?: { connectionString?: string };
  DATABASE_URL?: string;
};

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // 与 Pages 的路由表一一对应：
    //   /proxy                                  → functions/proxy.ts
    //   /api/storage                            → functions/api/storage.ts
    //   /api/auth/{session,login,logout}、登录入口 → 由 guard() 内部处理
    //   其余                                    → 静态资源
    const pass = async (): Promise<Response> => {
      if (url.pathname === "/proxy") {
        const mod = await import("./functions/proxy.ts");
        return mod.onRequest({
          request,
          env,
          waitUntil: (p: Promise<any>) => ctx.waitUntil(p),
        });
      }
      if (url.pathname === "/api/storage") {
        const mod = await import("./functions/api/storage.ts");
        return mod.onRequest({ request, env });
      }
      // Workers 静态资源绑定：未命中文件时按 not_found_handling 处理（本配置返回 404）
      return env.ASSETS.fetch(request);
    };

    return guard(request, env, pass);
  },
};
