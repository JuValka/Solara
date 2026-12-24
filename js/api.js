/**
 * 远程 API 层。
 * 仅调用白名单内的已有接口；任何请求失败 / 接口缺失 / 返回异常，都按默认空态返回，
 * 不做重定向、不跳登录页。
 */

import { PROXY_BASE, API_ORIGIN, ALLOWED_TYPES } from "./config.js";
import { sanitizeSong } from "./store.js";
import { cacheGet, cacheSet, cacheDel } from "./cache.js";

/** 白名单校验：非已知接口类型直接返回默认值，不发起网络请求 */
function assertType(type) {
  return ALLOWED_TYPES.includes(type);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 全局并发限流：上游为共享接口，突发并发（批量封面等）会触发 429，
// 这里把并发压到 2，请求在队列内排队放行，避免限流风暴波及歌词/音频直链。
const CONCURRENCY = 2;
let _active = 0;
const _waitQueue = [];
function _acquire() {
  if (_active < CONCURRENCY) { _active += 1; return Promise.resolve(); }
  return new Promise((resolve) => _waitQueue.push(resolve));
}
function _release() {
  _active -= 1;
  const next = _waitQueue.shift();
  if (next) { _active += 1; next(); }
}

async function request(type, params, fallback) {
  if (!assertType(type)) return fallback;

  const url = new URL(PROXY_BASE, window.location.origin);
  url.searchParams.set("types", type);
  // 不再附加随机签名参数：代理端会忽略它，但随机参数会让同一条查询无法命中
  // 浏览器/边缘缓存（同一首歌的歌词、封面被反复回源）。去掉后相同的查询可直接复用缓存。
  Object.entries(params || {}).forEach(([k, v]) => {
    if (v == null || v === "") return;
    url.searchParams.set(k, String(v));
  });

  // 瞬时限流（429/CF 1015）、5xx 或网络抖动时指数退避重试。
  // 只有音频直链是用户正在等待的关键数据（重试 4 次），其余（歌词/封面/歌单/搜索）
  // 只试 2 次：限流时立刻放弃、交给上层延迟补偿，避免一个封面把并发槽占满 20 秒。
  const RETRYABLE = new Set([429, 1015, 500, 502, 503, 504]);
  const BACKOFF = [800, 2000, 5000, 12000, 20000];
  const ATTEMPTS = { url: 4 };
  const attempts = ATTEMPTS[type] || 2;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    // 已知处于上游冷却窗口：非关键数据直接返回空态，交给调用方稍后再要
    if (_cooldownUntil > Date.now() && type !== "url") return fallback;
    if (attempt > 0) await sleep(BACKOFF[Math.min(attempt - 1, BACKOFF.length - 1)]);
    await _waitCooldown();
    try {
      // 并发槽只在真正发fetch时占用，退避等待期间不占槽，避免队列被拖死
      const resp = await withConcurrency(() => fetch(url.toString(), { headers: { Accept: "application/json" } }));
      const text = await resp.text();
      const first = text.trim()[0] || "";
      const isJson = first === "{" || first === "[";
      if (resp.ok) {
        // 代理未部署 / 被重定向（返回 HTML 登录页等）时不是 JSON：
        // 立即放弃代理，交给直连兜底，避免在无意义的重试里长时间卡住
        if (!isJson) break;
        return JSON.parse(text);
      }
      // 4xx（含代理缺失的 404 / 405）不重试，直接降级
      const limited = RETRYABLE.has(resp.status) || /1015|Too Many Requests/i.test(text);
      if (!limited) break;
      // 上游是 Cloudflare 限流：优先按 retry_after 全局冷却，避免并发请求继续撞墙
      const ra = retryAfterOf(resp, text);
      if (ra) _cooldownUntil = Math.max(_cooldownUntil, Date.now() + ra);
      // 非关键数据不在限流上耗时间
      if (type !== "url") break;
    } catch (err) {
      console.warn(`[API] ${type} 请求失败，按默认空态处理:`, err.message);
    }
  }
  console.warn(`[API] ${type} 未从代理取到数据，转直连兜底`);
  return fallback;
}

/** 同一个 key 的并发请求只发一次（多个容器/多次渲染共用同一份结果） */
const _inflight = new Map();
function once(key, fn) {
  const hit = _inflight.get(key);
  if (hit) return hit;
  const p = Promise.resolve().then(fn).finally(() => { _inflight.delete(key); });
  _inflight.set(key, p);
  return p;
}

/** 带 TTL 的简单缓存 */
const _ttlCache = new Map();
function ttlGet(key) {
  const hit = _ttlCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > hit.ttl) { _ttlCache.delete(key); return null; }
  return hit.value;
}
function ttlSet(key, value, ttl) {
  // 缓存条目上限，防止长时间浏览堆积
  if (_ttlCache.size > 200) _ttlCache.clear();
  _ttlCache.set(key, { value, ts: Date.now(), ttl });
}

/**
 * 落盘 TTL（IndexedDB / localStorage，跨刷新、跨会话生效）。
 * 目标：同一份结果只向上游要一次。歌词与封面几乎不变 → 长期保留；
 * 歌单 / 搜索按小时级；音频直链有时效性 → 只留很短，过期即重取。
 */
const DISK = {
  lyric: 30 * 24 * 60 * 60 * 1000,
  lyricEmpty: 12 * 60 * 60 * 1000,   // 已知取不到歌词：12 小时内不再回源
  pic: 7 * 24 * 60 * 60 * 1000,
  picEmpty: 6 * 60 * 60 * 1000,
  playlist: 6 * 60 * 60 * 1000,
  search: 60 * 60 * 1000,
  url: 10 * 60 * 1000,
};

// 上游 Cloudflare 1015 会带 retry_after（秒），据此设置全局冷却窗口
let _cooldownUntil = 0;
function retryAfterOf(resp, text) {
  const header = Number(resp.headers.get("retry-after"));
  if (Number.isFinite(header) && header > 0) return Math.min(45000, header * 1000);
  try {
    const body = JSON.parse(text);
    const sec = Number(body && body.retry_after);
    if (Number.isFinite(sec) && sec > 0) return Math.min(45000, sec * 1000);
  } catch { /* 非 JSON 忽略 */ }
  return 0;
}
async function _waitCooldown() {
  const wait = _cooldownUntil - Date.now();
  if (wait > 0) await sleep(Math.min(wait, 45000));
}

async function withConcurrency(fn) {
  await _acquire();
  try { return await fn(); } finally { _release(); }
}

/**
 * 直连上游兜底：代理返回空（Functions 未发布 / 边缘节点被限流）时，
 * 由浏览器自己请求上游（上游返回 ACAO: *，可跨域）。失败一律返回 null。
 */
async function requestDirect(type, params) {
  if (!assertType(type)) return null;
  // 冷却期内只有音频直链值得等，其余直接返回空，避免无意义的跨域请求
  if (_cooldownUntil > Date.now() && type !== "url") return null;
  try {
    await _waitCooldown();
    const url = new URL(API_ORIGIN);
    url.searchParams.set("types", type);
    Object.entries(params || {}).forEach(([k, v]) => {
      if (v == null || v === "") return;
      url.searchParams.set(k, String(v));
    });
    const resp = await fetch(url.toString(), { headers: { Accept: "application/json" }, mode: "cors" });
    const text = await resp.text();
    if (!resp.ok) {
      const ra = retryAfterOf(resp, text);
      if (ra) _cooldownUntil = Math.max(_cooldownUntil, Date.now() + ra);
      return null;
    }
    return text ? JSON.parse(text) : null;
  } catch (err) {
    console.warn(`[API] ${type} 直连兜底失败:`, err.message);
    return null;
  }
}

/* ---------- 搜索 ---------- */
const SEARCH_TTL = 5 * 60 * 1000;
export async function searchSongs(keyword, source, count = 20, page = 1) {
  const params = { source, name: keyword, count, pages: page };
  const cacheKey = `search_${source}_${keyword}_${count}_${page}`;
  const hit = ttlGet(cacheKey);
  if (hit) return hit;
  // 落盘命中：同一次搜索不再回源
  const stored = await cacheGet(`search|${cacheKey}`);
  if (Array.isArray(stored) && stored.length) {
    ttlSet(cacheKey, stored, SEARCH_TTL);
    return stored;
  }

  return once(cacheKey, async () => {
    let data = await request("search", params, []);
    if (!Array.isArray(data) || !data.length) {
      const direct = await requestDirect("search", params);
      if (Array.isArray(direct)) data = direct;
    }
    if (!Array.isArray(data)) return [];
    const songs = data.map(sanitizeSong).filter(Boolean);
    if (songs.length) {
      ttlSet(cacheKey, songs, SEARCH_TTL);
      cacheSet(`search|${cacheKey}`, songs, DISK.search);
    }
    return songs;
  });
}

/* ---------- 官方榜单（音乐雷达） ---------- */
const PLAYLIST_TTL = 10 * 60 * 1000;
export async function getPlaylistTracks(playlistId, limit = 20) {
  const cacheKey = `playlist_${playlistId}_${limit}`;
  const hit = ttlGet(cacheKey);
  if (hit) return hit;
  // 榜单是低频变动数据：落盘 6 小时，连点雷达也不会重复回源
  const stored = await cacheGet(`playlist|${cacheKey}`);
  if (Array.isArray(stored) && stored.length) {
    ttlSet(cacheKey, stored, PLAYLIST_TTL);
    return stored;
  }

  return once(cacheKey, async () => {
    let data = await request("playlist", { id: playlistId, limit, offset: 0 }, null);
    const hasTracks = data && data.playlist && Array.isArray(data.playlist.tracks) && data.playlist.tracks.length;
    if (!hasTracks) {
      const direct = await requestDirect("playlist", { id: playlistId, limit, offset: 0 });
      if (direct && direct.playlist && Array.isArray(direct.playlist.tracks)) data = direct;
    }
    const tracks = data && data.playlist && Array.isArray(data.playlist.tracks) ? data.playlist.tracks : [];
    const songs = tracks.map((t) => {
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
    // 只有真拿到歌单才缓存，空结果下次还可以再试
    if (songs.length) {
      ttlSet(cacheKey, songs, PLAYLIST_TTL);
      cacheSet(`playlist|${cacheKey}`, songs, DISK.playlist);
    }
    return songs;
  });
}

/* ---------- 音频直链 ---------- */
const urlCache = new Map();
const URL_CACHE_TTL = 15 * 60 * 1000;

export async function resolveSongUrl(song, quality = "320", nocache = false) {
  const cacheKey = `${song.source || "netease"}_${song.id}_${quality}`;
  const diskKey = `url|${cacheKey}`;

  if (nocache) {
    // 播放失败重试：必须绕开缓存，否则会拿回同一条失效直链
    urlCache.delete(cacheKey);
    cacheDel(diskKey);
  } else {
    const cached = urlCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < URL_CACHE_TTL && cached.url) {
      return cached.url;
    }
    const stored = await cacheGet(diskKey);
    if (typeof stored === "string" && stored) {
      urlCache.set(cacheKey, { url: stored, ts: Date.now() });
      return stored;
    }
  }

  const params = { id: song.id, source: song.source || "netease", br: quality };
  if (nocache) params.nocache = "true";

  return once(`url_${cacheKey}_${nocache ? 1 : 0}`, async () => {
    // 同一首歌的并发取链（切歌抖动、连点）合并成一次请求
    if (!nocache) {
      const again = urlCache.get(cacheKey);
      if (again && Date.now() - again.ts < URL_CACHE_TTL && again.url) return again.url;
    }

    const data = await request("url", params, null);
    let url = data && data.url ? data.url : null;
    // 代理失败时直连上游兜底（netease 直链本身可被 <audio> 直接播放）
    if (!url) {
      const direct = await requestDirect("url", params);
      url = direct && direct.url ? direct.url : null;
    }
    if (url) {
      urlCache.set(cacheKey, { url, ts: Date.now() });
      cacheSet(diskKey, url, DISK.url);
    }
    return url;
  });
}

/* ---------- 歌词 ---------- */
const lyricCache = new Map();
const LYRIC_FAIL_TTL = 8 * 1000;
const _lyricFail = new Map();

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
  const diskKey = `lyric|${cacheKey}`;
  // 落盘命中：歌词一旦取到就不再回源；"" 表示已知这首歌没有歌词，也不回源
  const stored = await cacheGet(diskKey);
  if (stored !== null) {
    if (stored) {
      lyricCache.set(cacheKey, stored);
      return stored;
    }
    return "";
  }
  // 刚失败过的歌 20s 内不再重复打接口（上层本来就有 3s/15s/30s 的补拉节奏）
  const failAt = _lyricFail.get(cacheKey);
  if (failAt && Date.now() - failAt < LYRIC_FAIL_TTL) return "";

  return once(`lyric_${cacheKey}`, async () => {
    const src = song.source || "netease";
    const params = { id: primaryId, source: src };
    let data = await request("lyric", params, null);
    let lyric = extractLyric(data);

    // 代理拿不到（Functions 未发布 / 被限流）时直连上游兜底
    if (!lyric) {
      data = await requestDirect("lyric", params);
      lyric = extractLyric(data);
    }

    // lyric_id 与歌曲 id 不一致时才用歌曲 id 再兜底一次（省掉一半无谓请求）
    if (!lyric && song.id && String(song.id) !== String(primaryId)) {
      data = await request("lyric", { id: song.id, source: src }, null);
      lyric = extractLyric(data);
      if (!lyric) {
        data = await requestDirect("lyric", { id: song.id, source: src });
        lyric = extractLyric(data);
      }
    }

    if (lyric) {
      lyricCache.set(cacheKey, lyric);
      _lyricFail.delete(cacheKey);
      cacheSet(diskKey, lyric, DISK.lyric);
    } else {
      _lyricFail.set(cacheKey, Date.now());
      // 已知无歌词也落盘，避免同一首歌每次播放都白跑 2~4 次请求
      cacheSet(diskKey, "", DISK.lyricEmpty);
    }
    return lyric;
  });
}

/* ---------- 封面 ---------- */
const picCache = new Map();
const PIC_FAIL_TTL = 5 * 60 * 1000;
const _picFail = new Map();

export async function resolveCover(song) {
  if (!song) return "";
  if (song.pic && /^https?:/.test(song.pic)) return song.pic;
  if (!song.pic_id) return "";
  const cacheKey = `${song.source || "netease"}_${song.pic_id}`;
  if (picCache.has(cacheKey)) return picCache.get(cacheKey);
  const diskKey = `pic|${cacheKey}`;
  const stored = await cacheGet(diskKey);
  if (stored !== null) {
    if (stored) {
      picCache.set(cacheKey, stored);
      return stored;
    }
    return "";
  }
  const failAt = _picFail.get(cacheKey);
  if (failAt && Date.now() - failAt < PIC_FAIL_TTL) return "";

  return once(`pic_${cacheKey}`, async () => {
    // 列表两处容器（桌面栏 + 移动抽屉）会同时请求同一张封面，这里合并
    if (picCache.has(cacheKey)) return picCache.get(cacheKey);
    const params = { id: song.pic_id, source: song.source || "netease", size: 300 };
    const data = await request("pic", params, null);
    let url = data && typeof data.url === "string" && data.url.startsWith("http") ? data.url : "";
    if (!url) {
      const direct = await requestDirect("pic", params);
      url = direct && typeof direct.url === "string" && direct.url.startsWith("http") ? direct.url : "";
    }
    if (url) {
      picCache.set(cacheKey, url);
      _picFail.delete(cacheKey);
      cacheSet(diskKey, url, DISK.pic);
    } else {
      _picFail.set(cacheKey, Date.now());
      cacheSet(diskKey, "", DISK.picEmpty);
    }
    return url;
  });
}

/**
 * 清空进程内（内存）缓存。
 * 清理本地缓存时必须一并调用，否则刚清完会被内存里的旧结果立刻填回去。
 * 不重置上游冷却，避免清缓存变成对上游的连续重试。
 */
export function clearMemoryCache() {
  _ttlCache.clear();
  _inflight.clear();
  urlCache.clear();
  lyricCache.clear();
  picCache.clear();
  _lyricFail.clear();
  _picFail.clear();
}
