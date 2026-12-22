/**
 * 远程 API 层。
 * 仅调用白名单内的已有接口；任何请求失败 / 接口缺失 / 返回异常，都按默认空态返回，
 * 不做重定向、不跳登录页。
 */

import { PROXY_BASE, ALLOWED_TYPES } from "./config.js";
import { sanitizeSong } from "./store.js";

function signature() {
  return Math.random().toString(36).slice(2, 15) + Math.random().toString(36).slice(2, 15);
}

/** 白名单校验：非已知接口类型直接返回默认值，不发起网络请求 */
function assertType(type) {
  return ALLOWED_TYPES.includes(type);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function request(type, params, fallback) {
  if (!assertType(type)) return fallback;

  const url = new URL(PROXY_BASE, window.location.origin);
  url.searchParams.set("types", type);
  url.searchParams.set("s", signature());
  Object.entries(params || {}).forEach(([k, v]) => {
    if (v == null || v === "") return;
    url.searchParams.set(k, String(v));
  });

  // 瞬时限流（429/1015）、5xx 或网络抖动时退避重试（最多 3 次）
  const RETRYABLE = new Set([429, 1015, 500, 502, 503, 504]);
  const BACKOFF = [1000, 1800];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const resp = await fetch(url.toString(), { headers: { Accept: "application/json" } });
      const text = await resp.text();
      if (resp.ok) {
        if (!text) return fallback;
        return JSON.parse(text);
      }
      // 上游限流/网关错误（含 body 内 1015）才重试；其余 5xx 直接降级
      const limited = RETRYABLE.has(resp.status) || /1015|Too Many Requests/i.test(text);
      if (!limited && resp.status >= 500) break;
      if (attempt < BACKOFF.length) await sleep(BACKOFF[attempt]);
    } catch (err) {
      console.warn(`[API] ${type} 请求失败，按默认空态处理:`, err.message);
      if (attempt < BACKOFF.length) await sleep(BACKOFF[attempt]);
    }
  }
  console.warn(`[API] ${type} 最终未获取到数据，按默认空态处理`);
  return fallback;
}

/* ---------- 搜索 ---------- */
export async function searchSongs(keyword, source, count = 20, page = 1) {
  const data = await request("search", { source, name: keyword, count, pages: page }, []);
  if (!Array.isArray(data)) return [];
  return data.map(sanitizeSong).filter(Boolean);
}

/* ---------- 官方榜单（音乐雷达） ---------- */
export async function getPlaylistTracks(playlistId, limit = 20) {
  const data = await request("playlist", { id: playlistId, limit, offset: 0 }, null);
  const tracks = data && data.playlist && Array.isArray(data.playlist.tracks) ? data.playlist.tracks : [];
  return tracks.map((t) => {
    const artist = Array.isArray(t.ar) ? t.ar.map((a) => a.name).join(" / ") : t.ar?.name || "未知艺术家";
    return sanitizeSong({
      id: t.id,
      name: t.name,
      artist,
      album: t.al?.name || "",
      source: "netease",
      lyric_id: t.id,
      pic_id: t.al?.pic_str || t.al?.pic || "",
      pic: t.al?.picUrl || "",
    });
  }).filter(Boolean);
}

/* ---------- 音频直链 ---------- */
const urlCache = new Map();
const URL_CACHE_TTL = 15 * 60 * 1000;

export async function resolveSongUrl(song, quality = "320", nocache = false) {
  const cacheKey = `${song.source || "netease"}_${song.id}_${quality}`;
  const cached = urlCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < URL_CACHE_TTL && cached.url) {
    return cached.url;
  }
  const params = { id: song.id, source: song.source || "netease", br: quality };
  if (nocache) params.nocache = "true";
  const data = await request("url", params, null);
  const url = data && data.url ? data.url : null;
  if (url) urlCache.set(cacheKey, { url, ts: Date.now() });
  return url;
}

/* ---------- 歌词 ---------- */
const lyricCache = new Map();

function extractLyric(data) {
  if (!data) return "";
  const raw =
    typeof data.lyric === "string" ? data.lyric :
    data.lrc && typeof data.lrc.lyric === "string" ? data.lrc.lyric :
    typeof data.lyricContent === "string" ? data.lyricContent :
    typeof data.content === "string" ? data.content : "";
  if (Array.isArray(raw)) return raw.join("\n");
  return typeof raw === "string" ? raw : "";
}

export async function resolveLyric(song) {
  const primaryId = song.lyric_id || song.id;
  const cacheKey = `${song.source || "netease"}_${primaryId}`;
  if (lyricCache.has(cacheKey)) return lyricCache.get(cacheKey);

  let data = await request("lyric", { id: primaryId, source: song.source || "netease" }, null);
  let lyric = extractLyric(data);

  // lyric_id 与歌曲 id 不一致时，用歌曲 id 再兜底请求一次
  if (!lyric && song.id && String(song.id) !== String(primaryId)) {
    data = await request("lyric", { id: song.id, source: song.source || "netease" }, null);
    lyric = extractLyric(data);
  }

  // 空 / 失败结果不缓存，便于稍后重播或重试时再次拉取
  if (lyric) lyricCache.set(cacheKey, lyric);
  return lyric;
}

/* ---------- 封面 ---------- */
const picCache = new Map();

export async function resolveCover(song) {
  if (!song) return "";
  if (song.pic && /^https?:/.test(song.pic)) return song.pic;
  if (!song.pic_id) return "";
  const cacheKey = `${song.source || "netease"}_${song.pic_id}`;
  if (picCache.has(cacheKey)) return picCache.get(cacheKey);

  const data = await request("pic", { id: song.pic_id, source: song.source || "netease", size: 300 }, null);
  const url = data && typeof data.url === "string" && data.url.startsWith("http") ? data.url : "";
  picCache.set(cacheKey, url);
  return url;
}
