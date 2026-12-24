/**
 * 持久化缓存（IndexedDB 优先，失败退化 localStorage）。
 *
 * 目的：上游接口是共享资源、有请求限制，歌词 / 封面 / 歌单 / 搜索 / 直链
 * 这些「同一份结果」应当长期落盘，重开页面、切回已听过的歌都直接读本地，
 * 完全不发请求。
 *
 * 健壮性约定：
 *  - IndexedDB 打不开（无痕模式、站点数据被禁用、驱动异常）时自动退 localStorage，
 *    并在 60 秒后重试一次 IndexedDB —— 不永久锁定在某一种后端；
 *  - 读的时候两种后端都查（换过后端也能读到以前写入的条目）；
 *  - 写 IndexedDB 失败时就地转写 localStorage，至少保住一份。
 *
 * 接口：
 *   cacheGet(key)            → 值；未命中/已过期返回 null（"" 是合法值，表示「已知为空」）
 *   cacheSet(key, v, ttl)    → 写入并设置过期（ttl 毫秒，缺省 30 天）
 *   cacheDel(key)
 *   cacheClear()             → 清空全部缓存
 *   cacheInfo()              → { backend, reason, entries, lsEntries }
 *
 * 控制台可用：window.__solaraCache.info() / .clear() / .get(k) / .set(k,v,ttl)
 */

const DB_NAME = "solara-cache";
const STORE = "kv";
const DB_VERSION = 1;
const LS_PREFIX = "solara.c:";
const DEFAULT_TTL = 30 * 24 * 60 * 60 * 1000;
const IDB_RETRY = 60 * 1000;

let _mode = null;          // "idb" | "ls" | "off"
let _db = null;
let _opening = null;
let _reason = "";          // 最近一次后端探测/写入的说明，便于控制台排查
let _cooldownUntil = 0;    // IndexedDB 失败后的重试时间点

function errText(err) {
  if (!err) return "unknown";
  return `${err.name || "Error"}: ${err.message || err}`;
}

function openDb() {
  if (_opening) return _opening;
  _opening = new Promise((resolve) => {
    if (typeof indexedDB === "undefined") {
      _reason = "浏览器未提供 indexedDB";
      return resolve(null);
    }
    let req;
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (err) {
      _reason = `indexedDB.open 抛错 ${errText(err)}`;
      return resolve(null);
    }
    req.onupgradeneeded = () => {
      try {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "k" });
      } catch (err) {
        _reason = `建表失败 ${errText(err)}`;
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      _reason = `indexedDB.open 失败 ${errText(req.error)}`;
      resolve(null);
    };
    req.onblocked = () => {
      _reason = "indexedDB 被其它连接阻塞";
      resolve(null);
    };
  });
  return _opening;
}

async function detect() {
  if (typeof indexedDB === "undefined") {
    _reason = "浏览器未提供 indexedDB";
    return probeLocalStorage();
  }
  _db = await openDb();
  if (_db) {
    _reason = "indexedDB 可用";
    // 之前退化成 localStorage 写入的条目，IDB 恢复后自动搬回来
    migrateFromLs();
    return "idb";
  }

  // 打不开：退 localStorage，并安排 60s 后重新探测
  _opening = null;
  _cooldownUntil = Date.now() + IDB_RETRY;
  return probeLocalStorage();
}

/** 把 localStorage 里的历史条目搬到 IndexedDB（一次性、尽力而为） */
async function migrateFromLs() {
  const keys = [];
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(LS_PREFIX) || k === `${LS_PREFIX}probe`) continue;
      keys.push(k.slice(LS_PREFIX.length));
    }
  } catch (_) { return; }
  if (!keys.length) return;

  let moved = 0;
  for (const key of keys) {
    const rec = lsRead(key);
    if (!rec) continue;
    if (!fresh(rec)) {
      try { localStorage.removeItem(lsKeyOf(key)); } catch (_) { /* ignore */ }
      continue;
    }
    try {
      await idbRequest("put", { k: key, v: rec.v, exp: rec.exp || 0, ts: rec.ts || Date.now() });
      try { localStorage.removeItem(lsKeyOf(key)); } catch (_) { /* ignore */ }
      moved += 1;
    } catch (_) {
      break;
    }
  }
  if (moved) _reason = `${_reason}（已从 localStorage 迁移 ${moved} 条）`;
}

function probeLocalStorage() {
  try {
    localStorage.setItem(`${LS_PREFIX}probe`, "1");
    localStorage.removeItem(`${LS_PREFIX}probe`);
    _reason = `${_reason || "indexedDB 不可用"} → 使用 localStorage`;
    return "ls";
  } catch (err) {
    _reason = `${_reason || "indexedDB 不可用"} → localStorage 也不可用（${errText(err)}）`;
    return "off";
  }
}

async function mode() {
  if (_mode === "idb") return "idb";
  if (_mode && Date.now() < _cooldownUntil) return _mode;
  const m = await detect();
  _mode = m;
  return m;
}

function idbRequest(method, arg) {
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = _db.transaction(STORE, method === "get" || method === "count" ? "readonly" : "readwrite");
    } catch (err) {
      return reject(err);
    }
    const store = tx.objectStore(STORE);
    const req = arg === undefined ? store[method]() : store[method](arg);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function lsRead(key) {
  try {
    const raw = localStorage.getItem(LS_PREFIX + key);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

function lsWrite(key, rec) {
  try {
    localStorage.setItem(LS_PREFIX + key, JSON.stringify(rec));
    return true;
  } catch (_) {
    // 配额不足：先清掉过期条目再试一次
    pruneLocalStorage();
    try {
      localStorage.setItem(LS_PREFIX + key, JSON.stringify(rec));
      return true;
    } catch (err) {
      _reason = `localStorage 写入失败 ${errText(err)}`;
      return false;
    }
  }
}

function pruneLocalStorage() {
  const drop = [];
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(LS_PREFIX)) continue;
      const rec = lsRead(k.slice(LS_PREFIX.length));
      if (!rec || (rec.exp && Date.now() > rec.exp)) drop.push(k);
    }
    drop.forEach((k) => localStorage.removeItem(k));
  } catch (_) { /* ignore */ }
}

function lsKeyOf(key) {
  return `${LS_PREFIX}${key}`;
}

function fresh(rec) {
  return rec && !(rec.exp && Date.now() > rec.exp);
}

/** 读取：未命中/过期 → null；"" 表示「已知为空结果」也是有效命中 */
export async function cacheGet(key) {
  if (!key) return null;
  const m = await mode();

  if (m === "idb") {
    try {
      const rec = await idbRequest("get", key);
      if (fresh(rec)) return rec.v === undefined ? null : rec.v;
      if (rec) idbRequest("delete", key).catch(() => {});
    } catch (err) {
      _reason = `indexedDB 读取失败 ${errText(err)}`;
    }
    // 继续查 localStorage：覆盖「上次退化为 LS 时写入」的旧条目
  } else if (m === "off") {
    return null;
  }

  const rec = lsRead(key);
  if (!fresh(rec)) {
    if (rec) { try { localStorage.removeItem(lsKeyOf(key)); } catch (_) { /* ignore */ } }
    return null;
  }
  return rec.v === undefined ? null : rec.v;
}

/** 写入：v 为任意可结构化克隆 / JSON 安全的值；ttl 毫秒 */
export async function cacheSet(key, v, ttl = DEFAULT_TTL) {
  if (!key) return false;
  const m = await mode();
  if (m === "off") return false;

  const rec = { k: key, v, exp: ttl > 0 ? Date.now() + ttl : 0, ts: Date.now() };

  if (m === "idb") {
    try {
      await idbRequest("put", rec);
      return true;
    } catch (err) {
      _reason = `indexedDB 写入失败 ${errText(err)} → 转 localStorage`;
      // 就地退化，至少保住一份
      return lsWrite(key, rec);
    }
  }
  return lsWrite(key, rec);
}

export async function cacheDel(key) {
  if (!key) return;
  const m = await mode();
  if (m === "idb") {
    idbRequest("delete", key).catch(() => {});
  }
  try { localStorage.removeItem(lsKeyOf(key)); } catch (_) { /* ignore */ }
}

/** 清空全部缓存（排查问题时用） */
export async function cacheClear() {
  const m = await mode();
  if (m === "idb") {
    try { await idbRequest("clear"); } catch (_) { /* ignore */ }
  }
  try {
    const drop = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith(LS_PREFIX)) drop.push(k);
    }
    drop.forEach((k) => localStorage.removeItem(k));
  } catch (_) { /* ignore */ }
}

function lsCount() {
  let entries = 0;
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith(LS_PREFIX)) entries += 1;
    }
  } catch (_) { /* ignore */ }
  return entries;
}

/** 概览（调试用）：后端、条目数、最近一次说明 */
export async function cacheInfo() {
  const m = await mode();
  let entries = 0;
  if (m === "idb") {
    try {
      entries = await idbRequest("count");
    } catch (_) {
      entries = -1;
    }
  }
  const backend = m === "idb" ? "indexedDB" : m === "ls" ? "localStorage" : "none";
  return { backend, reason: _reason, entries, lsEntries: lsCount() };
}

// 控制台调试入口：__solaraCache.info() 一眼看出当前到底写在哪儿
if (typeof window !== "undefined") {
  window.__solaraCache = {
    info: cacheInfo,
    clear: cacheClear,
    get: cacheGet,
    set: cacheSet,
    del: cacheDel,
  };
}
