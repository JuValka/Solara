/**
 * 全局状态 + 本地持久化（localStorage，不依赖 D1/KV）
 */

import { store } from "./store.js";
import { DEFAULT_STATE, normalizeQuality, normalizeSource } from "./config.js";
import { scheduleSaveFavorites } from "./cloud.js";

export const state = {
  // 队列 / 收藏
  playlist: store.get("playlist", []),
  favorites: store.get("favorites", []),
  currentList: "playlist", // playlist | favorite
  currentIndex: -1,
  currentSong: null,

  // 播放偏好
  playMode: store.get("playMode", DEFAULT_STATE.playMode),
  quality: normalizeQuality(store.get("quality", DEFAULT_STATE.playbackQuality)),
  volume: (() => {
    const v = store.get("volume", DEFAULT_STATE.volume);
    return Number.isFinite(v) ? Math.min(Math.max(v, 0), 1) : DEFAULT_STATE.volume;
  })(),
  searchSource: normalizeSource(store.get("searchSource", DEFAULT_STATE.searchSource)),

  // 搜索
  searchResults: [],
  searchKeyword: "",
  searchPage: 1,
  hasMore: true,

  // 歌词
  lyrics: [],
  currentLyricIdx: -1,

  // 运行态
  isPlaying: false,
  currentAudioUrl: null,
  pendingSeek: null,
};

// 恢复上次搜索快照
const lastSearch = store.get("lastSearch", null);
if (lastSearch && Array.isArray(lastSearch.results) && lastSearch.results.length) {
  state.searchResults = lastSearch.results;
  state.searchKeyword = lastSearch.keyword || "";
  state.searchSource = normalizeSource(lastSearch.source || state.searchSource);
  state.searchPage = lastSearch.page || 1;
  state.hasMore = Boolean(lastSearch.hasMore);
}

// 恢复上次播放曲目
const savedSong = store.get("currentSong", null);
if (savedSong && Array.isArray(store.get("playlist", []))) {
  state.currentSong = savedSong;
  state.currentIndex = store.get("currentIndex", -1);
}

/* ---------- 持久化 ---------- */

const PERSIST_KEYS = ["playlist", "favorites", "currentSong", "currentIndex", "playMode", "quality", "volume", "searchSource"];

export function persist() {
  PERSIST_KEYS.forEach((k) => store.set(k, state[k]));
  scheduleSaveFavorites(state.favorites);
  store.set("lastSearch", {
    keyword: state.searchKeyword,
    source: state.searchSource,
    page: state.searchPage,
    hasMore: state.hasMore,
    results: state.searchResults,
  });
}

export function currentListSongs() {
  return state.currentList === "favorite" ? state.favorites : state.playlist;
}
