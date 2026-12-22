/**
 * 浏览器本地持久化层（localStorage）。
 * 不绑定 D1 / KV / 远程数据库；所有状态仅保存在当前浏览器，离线可用。
 */

const PREFIX = "solara.h5.";

function read(key, fallback) {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    if (raw == null || raw === "") return fallback;
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

function write(key, value) {
  try {
    localStorage.setItem(PREFIX + key, JSON.stringify(value));
  } catch (err) {
    console.warn("本地写入失败:", key, err);
  }
}

function remove(key) {
  try {
    localStorage.removeItem(PREFIX + key);
  } catch (_) {}
}

export const store = {
  get: read,
  set: write,
  remove,
};

/* ---------- 歌曲规范化与唯一键 ---------- */

function resolveId(raw) {
  if (!raw || typeof raw !== "object") return undefined;
  const keys = ["id", "songId", "url_id", "mid", "bvid", "rid"];
  for (const k of keys) {
    const v = raw[k];
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  return undefined;
}

function normalizeArtist(value) {
  if (Array.isArray(value)) {
    return value
      .map((it) => (typeof it === "string" ? it.trim() : it && typeof it.name === "string" ? it.name.trim() : ""))
      .filter(Boolean)
      .join(", ");
  }
  if (value && typeof value === "object" && typeof value.name === "string") return value.name.trim();
  if (typeof value === "string") return value.trim();
  return undefined;
}

/** 清洗导入 / 搜索得到的歌曲，补齐字段 */
export function sanitizeSong(raw) {
  if (!raw || typeof raw !== "object") return null;
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name) return null;
  const id = resolveId(raw);
  const source = (raw.source || "netease").toString();
  return {
    id: id || name,
    name,
    artist: normalizeArtist(raw.artist) || "未知艺术家",
    album: typeof raw.album === "string" ? raw.album : "",
    pic_id: raw.pic_id || "",
    url_id: raw.url_id || id || "",
    lyric_id: raw.lyric_id || id || "",
    source,
    pic: raw.pic || "",
  };
}

/** 歌曲唯一键（源 + ID） */
export function songKey(song) {
  if (!song) return null;
  const source = (song.source || "netease").toLowerCase();
  if (song.id) return `${source}:${song.id}`;
  return `${source}:${song.name}::${song.artist || ""}`;
}
