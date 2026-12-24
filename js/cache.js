/**
 * 持久化缓存（IndexedDB 优先，失败退化 localStorage）。
 *
 * 目的：上游接口是共享资源、有请求限制，歌词 / 封面 / 歌单 / 搜索 / 直链
 * 这些「同一份结果」应当长期落盘，重开页面、切回已听过的歌都直接读本地，
 * 完全不发请求。
 *
 * 接口：
 *   cacheGet(key)       → 值；未命中或已过期返回 null（注意 "" 是合法值，表示「已知为空」）
 *   cacheSet(key, v, ttl) → 写入并设置过期时间（ttl 毫秒，缺省 30 天）
 *   cacheDel(key)
 *   cacheClear()        → 清空全部缓存
 */

const DB_NAME = "solara-cache";
const STORE = "kv";
const DB_VERSION = 1;
const LS_PREFIX = "solara.c:";
const DEFAULT_TTL = 30 * 24 * 60 * 60 * 1000;

let _mode = null;      // "idb" | "ls" | "off"
let _db = null;
let _opening = null;

function openDb() {
  if (_opening) return _opening;
  _opening = new Promise((resolve) => {
    if (typeof indexedDB === "undefined") return resolve(null);
    let req;
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (_) {
      return resolve(null);
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "k" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
    req.onblocked = () => resolve(null);
  });
  return _opening;
}

async function mode() {
  if (_mode) return _mode;
  _db = await openDb();
  if (_db) _mode = "idb";
  else {
    try {
      localStorage.setItem(`${LS_PREFIX}probe`, "1");
      localStorage.removeItem(`${LS_PREFIX}probe`);
      _mode = "ls";
    } catch (_) {
      _mode = "off";
    }
  }
  return _mode;
}

function idbRequest(method, arg) {
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = _db.transaction(STORE, method === "get" ? "readonly" : "readwrite");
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
    // 配额不足：先清掉已过期条目再试一次
    pruneLocalStorage();
    try {
      localStorage.setItem(LS_PREFIX + key, JSON.stringify(rec));
      return true;
    } catch (__) {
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

/** 读取：未命中 / 过期 → null；注意 "" 表示「已知为空结果」也是有效命中 */
export async function cacheGet(key) {
  if (!key) return null;
  const m = await mode();
  if (m === "off") return null;

  if (m === "idb") {
    try {
      const rec = await idbRequest("get", key);
      if (!rec) return null;
      if (rec.exp && Date.now() > rec.exp) {
        idbRequest("delete", key).catch(() => {});
        return null;
      }
      return rec.v === undefined ? null : rec.v;
    } catch (_) {
      return null;
    }
  }

  const rec = lsRead(key);
  if (!rec) return null;
  if (rec.exp && Date.now() > rec.exp) {
    try { localStorage.removeItem(lsKeyOf(key)); } catch (_) { /* ignore */ }
    return null;
  }
  return rec.v === undefined ? null : rec.v;
}

/** 写入：v 可以是任意可结构化克隆 / JSON 安全的值；ttl 毫秒 */
export async function cacheSet(key, v, ttl = DEFAULT_TTL) {
  if (!key) return false;
  const m = await mode();
  if (m === "off") return false;

  const rec = { k: key, v, exp: ttl > 0 ? Date.now() + ttl : 0, ts: Date.now() };

  if (m === "idb") {
    try {
      await idbRequest("put", rec);
      return true;
    } catch (_) {
      return false;
    }
  }
  return lsWrite(key, rec);
}

export async function cacheDel(key) {
  if (!key) return;
  const m = await mode();
  if (m === "off") return;
  if (m === "idb") {
    idbRequest("delete", key).catch(() => {});
    return;
  }
  try { localStorage.removeItem(lsKeyOf(key)); } catch (_) { /* ignore */ }
}

/** 清空全部缓存（设置面板 / 排查问题时用） */
export async function cacheClear() {
  const m = await mode();
  if (m === "idb") {
    try { await idbRequest("clear"); } catch (_) { /* ignore */ }
    return;
  }
  pruneLocalStorage();
  try {
    const drop = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith(LS_PREFIX)) drop.push(k);
    }
    drop.forEach((k) => localStorage.removeItem(k));
  } catch (_) { /* ignore */ }
}

/** 概览（调试用）：返回条目数与后端类型 */
export async function cacheInfo() {
  const m = await mode();
  if (m === "idb") {
    try {
      const db = _db;
      const count = await new Promise((resolve) => {
        const tx = db.transaction(STORE, "readonly");
        const req = tx.objectStore(STORE).count();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(-1);
      });
      return { backend: "indexedDB", entries: count };
    } catch (_) {
      return { backend: "indexedDB", entries: -1 };
    }
  }
  if (m === "ls") {
    let entries = 0;
    try {
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i);
        if (k && k.startsWith(LS_PREFIX)) entries += 1;
      }
    } catch (_) { /* ignore */ }
    return { backend: "localStorage", entries };
  }
  return { backend: "none", entries: 0 };
}
