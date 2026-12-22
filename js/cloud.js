/**
 * 可选云端收藏同步（D1 / Hyperdrive Postgres，后端自动探测）：
 * - 绑定数据库（Pages Function `/api/storage`）时，把收藏写入云端；
 * - 未绑定 / 接口不可用 / 写入失败时静默回退浏览器 localStorage，不影响使用。
 * - 仅同步收藏（favorites），队列与播放状态仍以本地为准。
 */

const STORAGE_URL = "/api/storage";

let _available = null; // null=未探测，true/false=探测结果
let _saveTimer = null;

/** 探测当前运行环境是否绑定了 D1 */
export async function detectD1() {
  if (_available !== null) return _available;
  try {
    const res = await fetch(`${STORAGE_URL}?status=1`, { headers: { Accept: "application/json" } });
    const data = await res.json();
    _available = Boolean(data && data.d1Available);
  } catch {
    _available = false;
  }
  return _available;
}

/** 从 D1 读取收藏；不可用或无数据时返回 null */
export async function loadFavorites() {
  if (!(await detectD1())) return null;
  try {
    const res = await fetch(`${STORAGE_URL}?keys=favorites`);
    const data = await res.json();
    const raw = data && data.data ? data.data.favorites : null;
    if (raw == null || raw === "") return null;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** 防抖保存收藏到 D1（仅在 D1 可用时触发；其余情况忽略） */
export function scheduleSaveFavorites(favs) {
  if (_available === false) return;
  if (_saveTimer) clearTimeout(_saveTimer);
  _saveTimer = setTimeout(() => persistFavorites(favs), 400);
}

async function persistFavorites(favs) {
  if (!(await detectD1())) return;
  try {
    await fetch(STORAGE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data: { favorites: JSON.stringify(favs || []) } }),
    });
  } catch {
    /* 忽略：本地 localStorage 仍为持久化兜底 */
  }
}
