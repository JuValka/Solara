/**
 * Cloudflare Pages Function —— /api/storage 可选 D1 持久化。
 *
 * 仅在绑定 D1（环境绑定名 `DB`）时读写云端收藏；未绑定或查询失败时
 * 返回 `{ d1Available: false, data: {} }`，前端自动回退 localStorage。
 *
 * 表结构（首次访问自动创建）：
 *   favorites_store (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)
 *   playback_store  (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)
 *
 * 接口：
 *   GET    /api/storage?status=1        探测是否绑定 D1
 *   GET    /api/storage?keys=favorites  读取指定键
 *   POST   /api/storage  { data: { key: value } }  写入（upsert）
 *   DELETE /api/storage  { keys: [key] }           删除
 */

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

type Env = {
  DB?: D1Database;
};

const FAVORITE_KEYS = new Set(["favorites"]);
const TABLES = { playback: "playback_store", favorites: "favorites_store" } as const;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function hasD1(env: Env): env is Required<Env> {
  return Boolean(env.DB && typeof env.DB.prepare === "function");
}

function tableFor(key: string) {
  return FAVORITE_KEYS.has(key) ? TABLES.favorites : TABLES.playback;
}

async function ensureTables(env: Env): Promise<void> {
  if (!hasD1(env)) return;
  await env.DB.batch([
    env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS playback_store (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)"
    ),
    env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS favorites_store (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)"
    ),
  ]);
}

async function handleGet(request: Request, env: Env): Promise<Response> {
  if (!hasD1(env)) return json({ d1Available: false, data: {} });

  const url = new URL(request.url);
  if (url.searchParams.get("status")) return json({ d1Available: true });

  const keys = (url.searchParams.get("keys") || "")
    .split(",").map((k) => k.trim()).filter(Boolean);
  await ensureTables(env);

  const data: Record<string, string | null> = {};
  let rows: Array<{ key: string; value: string | null }> = [];

  if (keys.length) {
    const grouped = keys.reduce(
      (acc, key) => { acc[tableFor(key)].push(key); return acc; },
      { [TABLES.playback]: [] as string[], [TABLES.favorites]: [] as string[] }
    );
    for (const [table, tableKeys] of Object.entries(grouped)) {
      if (!tableKeys.length) continue;
      const placeholders = tableKeys.map(() => "?").join(",");
      const stmt = env.DB!.prepare(
        `SELECT key, value FROM ${table} WHERE key IN (${placeholders})`
      ).bind(...tableKeys);
      const result = await stmt.all();
      rows.push(...((result as any).results || result.results || []));
    }
    keys.forEach((k) => { data[k] = null; });
  } else {
    const playback = await env.DB!.prepare("SELECT key, value FROM playback_store").all();
    const favorite = await env.DB!.prepare("SELECT key, value FROM favorites_store").all();
    rows = [
      ...((playback as any).results || playback.results || []),
      ...((favorite as any).results || favorite.results || []),
    ];
  }

  rows.forEach((row) => {
    if (row && typeof row.key === "string") data[row.key] = row.value;
  });
  return json({ d1Available: true, data });
}

async function handlePost(request: Request, env: Env): Promise<Response> {
  if (!hasD1(env)) return json({ d1Available: false, data: {} });

  const body = (await request.json().catch(() => ({}))) as { data?: Record<string, unknown> };
  const payload = body.data && typeof body.data === "object" ? body.data : null;
  if (!payload || Array.isArray(payload)) return json({ error: "Invalid payload" }, 400);

  const entries = Object.entries(payload).filter(([k]) => Boolean(k));
  if (!entries.length) return json({ d1Available: true, updated: 0 });

  await ensureTables(env);
  const grouped: Record<string, D1PreparedStatement[]> = {
    [TABLES.playback]: [],
    [TABLES.favorites]: [],
  };

  entries.forEach(([key, value]) => {
    const stored = value == null ? "" : String(value);
    grouped[tableFor(key)].push(
      env.DB!.prepare(
        `INSERT INTO ${tableFor(key)} (key, value, updated_at) VALUES (?1, ?2, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      ).bind(key, stored)
    );
  });

  await Promise.all(
    Object.values(grouped)
      .filter((s) => s.length)
      .map((s) => env.DB!.batch(s))
  );
  return json({ d1Available: true, updated: entries.length });
}

async function handleDelete(request: Request, env: Env): Promise<Response> {
  if (!hasD1(env)) return json({ d1Available: false });

  const body = (await request.json().catch(() => ({}))) as { keys?: unknown };
  const keys = Array.isArray(body.keys)
    ? body.keys.filter((k): k is string => typeof k === "string" && Boolean(k))
    : [];
  if (!keys.length) return json({ d1Available: true, deleted: 0 });

  await ensureTables(env);
  const grouped: Record<string, D1PreparedStatement[]> = {
    [TABLES.playback]: [],
    [TABLES.favorites]: [],
  };
  keys.forEach((k) => grouped[tableFor(k)].push(env.DB!.prepare(`DELETE FROM ${tableFor(k)} WHERE key = ?1`).bind(k)));

  await Promise.all(
    Object.values(grouped)
      .filter((s) => s.length)
      .map((s) => env.DB!.batch(s))
  );
  return json({ d1Available: true, deleted: keys.length });
}

export async function onRequest({ request, env }: { request: Request; env: Env }): Promise<Response> {
  const method = (request.method || "GET").toUpperCase();
  if (method === "OPTIONS") return new Response(null, { status: 204, headers: JSON_HEADERS });

  if (method === "GET") return handleGet(request, env);
  if (method === "POST") return handlePost(request, env);
  if (method === "DELETE") return handleDelete(request, env);
  return json({ error: "Method not allowed" }, 405);
}
