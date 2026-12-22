/**
 * Cloudflare Pages Function —— /api/storage 可选云端持久化。
 *
 * 支持两种后端，按绑定自动探测；未绑定任何数据库时返回 `{ d1Available:false }`，
 * 前端自动回退浏览器 localStorage，不影响使用。
 *
 * 后端优先级：
 *   1. D1 绑定 `DB`（Cloudflare D1，内置 prepared statement）
 *   2. Hyperdrive 绑定 `HYPERDRIVE`（或环境变量 `DATABASE_URL`）—— Postgres 连接池
 *
 * 表结构（首次访问自动创建）：
 *   favorites_store (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)
 *   playback_store  (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)
 *
 * 接口：
 *   GET    /api/storage?status=1         探测是否绑定数据库
 *   GET    /api/storage?keys=favorites   读取指定键
 *   POST   /api/storage  { data: { favorites: "<JSON>" } }  写入（upsert）
 *   DELETE /api/storage  { keys: [key] } 删除
 */

// postgres.js 的 Cloudflare(workerd) 入口已随仓库内置到 functions/vendor，
// Pages 自动部署无构建安装步骤，直接相对路径引用，避免裸模块解析失败。
import postgres from "../vendor/postgres/cf/src/index.js";

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

type Env = {
  DB?: D1Database;
  HYPERDRIVE?: { connectionString?: string };
  DATABASE_URL?: string;
};

const FAVORITE_KEYS = new Set(["favorites"]);
const TABLES = { playback: "playback_store", favorites: "favorites_store" } as const;

interface StorageAdapter {
  readonly kind: "d1" | "hyperdrive";
  init(): Promise<void>;
  getAll(): Promise<Record<string, string | null>>;
  getMany(keys: string[]): Promise<Record<string, string | null>>;
  setMany(entries: Array<[string, string]>): Promise<number>;
  deleteMany(keys: string[]): Promise<number>;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function tableFor(key: string) {
  return FAVORITE_KEYS.has(key) ? TABLES.favorites : TABLES.playback;
}

/* ---------- D1 适配器 ---------- */
class D1Adapter implements StorageAdapter {
  readonly kind = "d1" as const;
  constructor(private db: D1Database) {}

  async init(): Promise<void> {
    await this.db.batch([
      this.db.prepare(
        "CREATE TABLE IF NOT EXISTS playback_store (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)"
      ),
      this.db.prepare(
        "CREATE TABLE IF NOT EXISTS favorites_store (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)"
      ),
    ]);
  }

  async getAll(): Promise<Record<string, string | null>> {
    const playback = await this.db.prepare("SELECT key, value FROM playback_store").all();
    const favorite = await this.db.prepare("SELECT key, value FROM favorites_store").all();
    const rows = [
      ...((playback as any).results || playback.results || []),
      ...((favorite as any).results || favorite.results || []),
    ];
    const out: Record<string, string | null> = {};
    rows.forEach((r: any) => { if (r && typeof r.key === "string") out[r.key] = r.value; });
    return out;
  }

  async getMany(keys: string[]): Promise<Record<string, string | null>> {
    const out: Record<string, string | null> = {};
    keys.forEach((k) => { out[k] = null; });
    const grouped = keys.reduce(
      (acc, key) => { acc[tableFor(key)].push(key); return acc; },
      { [TABLES.playback]: [] as string[], [TABLES.favorites]: [] as string[] }
    );
    for (const [table, tableKeys] of Object.entries(grouped)) {
      if (!tableKeys.length) continue;
      const placeholders = tableKeys.map(() => "?").join(",");
      const result = await this.db.prepare(
        `SELECT key, value FROM ${table} WHERE key IN (${placeholders})`
      ).bind(...tableKeys).all();
      ((result as any).results || result.results || []).forEach((r: any) => {
        if (r && typeof r.key === "string") out[r.key] = r.value;
      });
    }
    return out;
  }

  async setMany(entries: Array<[string, string]>): Promise<number> {
    const grouped: Record<string, D1PreparedStatement[]> = {
      [TABLES.playback]: [],
      [TABLES.favorites]: [],
    };
    entries.forEach(([key, value]) => {
      grouped[tableFor(key)].push(
        this.db.prepare(
          `INSERT INTO ${tableFor(key)} (key, value, updated_at) VALUES (?1, ?2, datetime('now'))
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
        ).bind(key, value)
      );
    });
    await Promise.all(
      Object.values(grouped).filter((s) => s.length).map((s) => this.db.batch(s))
    );
    return entries.length;
  }

  async deleteMany(keys: string[]): Promise<number> {
    const grouped: Record<string, D1PreparedStatement[]> = {
      [TABLES.playback]: [],
      [TABLES.favorites]: [],
    };
    keys.forEach((k) => grouped[tableFor(k)].push(
      this.db.prepare(`DELETE FROM ${tableFor(k)} WHERE key = ?1`).bind(k)
    ));
    await Promise.all(
      Object.values(grouped).filter((s) => s.length).map((s) => this.db.batch(s))
    );
    return keys.length;
  }
}

/* ---------- Hyperdrive / Postgres 适配器 ---------- */
class PgAdapter implements StorageAdapter {
  readonly kind = "hyperdrive" as const;
  private sql: ReturnType<typeof postgres>;

  constructor(connString: string) {
    this.sql = postgres(connString, { max: 1, idle_timeout: 20 });
  }

  async init(): Promise<void> {
    await this.sql`
      CREATE TABLE IF NOT EXISTS playback_store (
        key TEXT PRIMARY KEY, value TEXT, updated_at TIMESTAMPTZ DEFAULT NOW()
      )`;
    await this.sql`
      CREATE TABLE IF NOT EXISTS favorites_store (
        key TEXT PRIMARY KEY, value TEXT, updated_at TIMESTAMPTZ DEFAULT NOW()
      )`;
  }

  async getAll(): Promise<Record<string, string | null>> {
    const rows = await this.sql`
      SELECT key, value FROM playback_store UNION ALL
      SELECT key, value FROM favorites_store`;
    const out: Record<string, string | null> = {};
    rows.forEach((r: any) => { if (r && typeof r.key === "string") out[r.key] = r.value; });
    return out;
  }

  async getMany(keys: string[]): Promise<Record<string, string | null>> {
    const out: Record<string, string | null> = {};
    keys.forEach((k) => { out[k] = null; });
    const grouped = keys.reduce(
      (acc, key) => { acc[tableFor(key)].push(key); return acc; },
      { [TABLES.playback]: [] as string[], [TABLES.favorites]: [] as string[] }
    );
    for (const [table, tableKeys] of Object.entries(grouped)) {
      if (!tableKeys.length) continue;
      const rows = await this.sql`
        SELECT key, value FROM ${this.sql(table)} WHERE key IN ${this.sql(tableKeys)}`;
      rows.forEach((r: any) => { if (r && typeof r.key === "string") out[r.key] = r.value; });
    }
    return out;
  }

  async setMany(entries: Array<[string, string]>): Promise<number> {
    for (const [key, value] of entries) {
      const table = tableFor(key);
      await this.sql`
        INSERT INTO ${this.sql(table)} (key, value, updated_at)
        VALUES (${key}, ${value}, NOW())
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`;
    }
    return entries.length;
  }

  async deleteMany(keys: string[]): Promise<number> {
    for (const key of keys) {
      await this.sql`DELETE FROM ${this.sql(tableFor(key))} WHERE key = ${key}`;
    }
    return keys.length;
  }
}

function detectAdapter(env: Env): StorageAdapter | null {
  if (env.DB && typeof env.DB.prepare === "function") return new D1Adapter(env.DB);
  const conn = env.HYPERDRIVE?.connectionString || env.DATABASE_URL;
  if (conn) return new PgAdapter(conn);
  return null;
}

/* ---------- 路由处理 ---------- */
async function handleGet(request: Request, env: Env): Promise<Response> {
  const adapter = detectAdapter(env);
  if (!adapter) return json({ d1Available: false, backend: "none", data: {} });

  const url = new URL(request.url);
  if (url.searchParams.get("status")) return json({ d1Available: true, backend: adapter.kind });

  const keys = (url.searchParams.get("keys") || "").split(",").map((k) => k.trim()).filter(Boolean);
  await adapter.init();
  const data = keys.length ? await adapter.getMany(keys) : await adapter.getAll();
  return json({ d1Available: true, backend: adapter.kind, data });
}

async function handlePost(request: Request, env: Env): Promise<Response> {
  const adapter = detectAdapter(env);
  if (!adapter) return json({ d1Available: false, backend: "none", data: {} });

  const body = (await request.json().catch(() => ({}))) as { data?: Record<string, unknown> };
  const payload = body.data && typeof body.data === "object" ? body.data : null;
  if (!payload || Array.isArray(payload)) return json({ error: "Invalid payload" }, 400);

  const entries = Object.entries(payload)
    .filter(([k]) => Boolean(k))
    .map(([k, v]) => [k, v == null ? "" : String(v)] as [string, string]);
  if (!entries.length) return json({ d1Available: true, backend: adapter.kind, updated: 0 });

  await adapter.init();
  const updated = await adapter.setMany(entries);
  return json({ d1Available: true, backend: adapter.kind, updated });
}

async function handleDelete(request: Request, env: Env): Promise<Response> {
  const adapter = detectAdapter(env);
  if (!adapter) return json({ d1Available: false, backend: "none" });

  const body = (await request.json().catch(() => ({}))) as { keys?: unknown };
  const keys = Array.isArray(body.keys)
    ? body.keys.filter((k): k is string => typeof k === "string" && Boolean(k))
    : [];
  if (!keys.length) return json({ d1Available: true, backend: adapter.kind, deleted: 0 });

  await adapter.init();
  const deleted = await adapter.deleteMany(keys);
  return json({ d1Available: true, backend: adapter.kind, deleted });
}

export async function onRequest({ request, env }: { request: Request; env: Env }): Promise<Response> {
  const method = (request.method || "GET").toUpperCase();
  if (method === "OPTIONS") return new Response(null, { status: 204, headers: JSON_HEADERS });
  if (method === "GET") return handleGet(request, env);
  if (method === "POST") return handlePost(request, env);
  if (method === "DELETE") return handleDelete(request, env);
  return json({ error: "Method not allowed" }, 405);
}
