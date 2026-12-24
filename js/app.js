/**
 * Solara H5 主应用：装配 UI、事件与播放引擎
 */

import { state, persist, currentListSongs } from "./state.js";
import { createPlayer } from "./player.js";
import * as api from "./api.js";
import { trackNode, emptyNode, formatTime, setCover, esc } from "./ui.js";
import { parseLyricText, renderLyrics, syncLyrics, bindLyricSeek } from "./lyrics.js";
import { songKey } from "./store.js";
import * as cloud from "./cloud.js";
import { ensureAuth } from "./auth.js";
import { cacheClear, cacheInfo } from "./cache.js";
import {
  SOURCE_OPTIONS, QUALITY_OPTIONS, RADAR_PLAYLISTS,
  sourceLabel, qualityLabel, normalizeQuality, normalizeSource,
} from "./config.js";

/* ============ DOM 引用 ============ */
const $ = (id) => document.getElementById(id);
const dom = {
  audio: $("audioPlayer"),
  brand: $("brandTitle"),

  searchInput: $("searchInput"),
  searchClearBtn: $("searchClearBtn"),
  searchInputMobile: $("searchInputMobile"),
  searchClearMobile: $("searchClearMobile"),
  sourceButton: $("sourceButton"),
  sourceLabel: $("sourceLabel"),
  radarButton: $("radarButton"),
  mobileSearchBtn: $("mobileSearchBtn"),
  queueBtn: $("queueBtn"),

  coverImg: $("coverImg"),
  coverPlaceholder: $("coverPlaceholder"),
  coverWrap: $("coverWrap"),
  lyricsBadge: $("lyricsBadge"),
  songTitle: $("songTitle"),
  songArtist: $("songArtist"),
  favHeart: $("favHeart"),
  qualityChip: $("qualityChip"),
  qualityLabel: $("qualityLabel"),
  sourceChip: $("sourceChip"),

  desktopLyricsScroll: $("desktopLyricsScroll"),
  desktopLyricsEmpty: $("desktopLyricsEmpty"),
  homeLyricScroll: $("homeLyricScroll"),

  rail: $("rail"),
  railList: $("railList"),
  queueCount: $("queueCount"),
  favCount: $("favCount"),
  exportBtn: $("exportBtn"),
  clearListBtn: $("clearListBtn"),
  importMenuBtn: $("importMenuBtn"),

  searchPage: $("searchPage"),
  searchResultsList: $("searchResultsList"),
  searchResultTitle: $("searchResultTitle"),
  searchBackBtn: $("searchBackBtn"),

  barTitle: $("barTitle"),
  barArtist: $("barArtist"),
  repeatBtn: $("repeatBtn"),
  prevBtn: $("prevBtn"),
  playPauseBtn: $("playPauseBtn"),
  nextBtn: $("nextBtn"),
  listBtn: $("listBtn"),
  progressBar: $("progressBar"),
  currentTime: $("currentTime"),
  durationTime: $("durationTime"),
  muteBtn: $("muteBtn"),
  volumeSlider: $("volumeSlider"),

  fullstage: $("fullstage"),
  fullTitle: $("fullTitle"),
  fullArtist: $("fullArtist"),
  fullFavBtn: $("fullFavBtn"),
  mobileLyricsScroll: $("mobileLyricsScroll"),
  mobileLyricsEmpty: $("mobileLyricsEmpty"),

  sheet: $("sheet"),
  sheetList: $("sheetList"),
  sheetClearBtn: $("sheetClearBtn"),

  popover: $("popover"),
  popoverMenu: $("popoverMenu"),
  toast: $("toast"),
};

/* ============ Toast ============ */
let _toastTimer = null;
function toast(msg, type = "info") {
  dom.toast.textContent = msg;
  dom.toast.classList.add("show");
  if (_toastTimer) clearTimeout(_toastTimer);
  _toastTimer = setTimeout(() => dom.toast.classList.remove("show"), 2200);
}

/* ============ 收藏判断 ============ */
function isFavorite(song) {
  const k = songKey(song);
  return state.favorites.some((f) => songKey(f) === k);
}

/* ============ 播放器 hooks ============ */
const hooks = {
  getList: () => currentListSongs(),
  getIndex: () => state.currentIndex,
  setIndex: (i) => { state.currentIndex = i; },
  getMode: () => state.playMode,
  getQuality: () => state.quality,
  getCurrentSong: () => state.currentSong,
  notify: toast,

  beforePlay: (song) => {
    const k = songKey(song);
    // 切歌第一时刻就整体切到新曲目：标题/封面/歌词全部换成新的，进度归零
    state.currentSong = song;
    state.currentAudioUrl = null;
    dom.songTitle.textContent = song.name;
    dom.songArtist.textContent = song.artist;
    dom.barTitle.textContent = song.name;
    dom.barArtist.textContent = song.artist;
    dom.fullTitle.textContent = song.name;
    dom.fullArtist.textContent = song.artist;
    dom.sourceChip.textContent = sourceLabel(song.source);
    dom.qualityLabel.textContent = qualityLabel(state.quality);
    if (dom.progressBar) dom.progressBar.value = "0";
    if (dom.currentTime) dom.currentTime.textContent = "00:00";
    if (dom.durationTime) dom.durationTime.textContent = "--:--";
    if (_lyricsKey !== k) {
      _lyricsKey = k;
      clearLyrics("歌词加载中…");
    }
    persist();
    // 封面与歌词立即开始加载，不等音频直链（上游限流时直链可能要等几十秒）
    updateNowPlaying(song);
  },

  setCurrentSong: (song, audioUrl) => {
    state.currentSong = song;
    state.currentAudioUrl = audioUrl;
    persist();
    // beforePlay 已经渲染过新曲目信息，这里只在确实换了曲目时补一次兜底
    if (_lyricsKey !== songKey(song)) updateNowPlaying(song);
  },

  onLoadingStart: () => {
    if (dom.playPauseBtn) dom.playPauseBtn.classList.add("is-loading");
  },

  onLoadingSlow: () => {
    toast("正在获取播放链接，上游限流时可能需要等待几十秒…", "info");
  },

  onLoadingEnd: () => {
    if (dom.playPauseBtn) dom.playPauseBtn.classList.remove("is-loading");
  },

  afterPlay: () => {
    syncMediaSession();
  },
};

const player = createPlayer(dom.audio, hooks);

/* ============ 渲染：当前播放信息 ============ */
async function updateNowPlaying(song) {
  if (!song) {
    dom.songTitle.textContent = "选择一首歌曲开始播放";
    dom.songArtist.textContent = "未知艺术家";
    dom.barTitle.textContent = "未播放";
    dom.barArtist.textContent = "—";
    setCover(dom.coverImg, dom.coverPlaceholder, "");
    if (dom.homeLyricScroll) dom.homeLyricScroll.innerHTML = "";
    if (dom.mobileLyricsEmpty) dom.mobileLyricsEmpty.style.display = "none";
    _lyricsKey = null;
    if (_lyricRetryTimer) { clearTimeout(_lyricRetryTimer); _lyricRetryTimer = null; }
    return;
  }

  dom.songTitle.textContent = song.name;
  dom.songArtist.textContent = song.artist;
  dom.barTitle.textContent = song.name;
  dom.barArtist.textContent = song.artist;
  dom.fullTitle.textContent = song.name;
  dom.fullArtist.textContent = song.artist;

  dom.sourceChip.textContent = sourceLabel(song.source);
  dom.qualityLabel.textContent = qualityLabel(state.quality);

  // 切歌第一时刻就清空旧歌词，不让上一首的歌词停留在任何一屏
  const newKey = songKey(song);
  if (_lyricsKey !== newKey) {
    _lyricsKey = newKey;
    clearLyrics("歌词加载中…");
  }

  const fav = isFavorite(song);
  dom.favHeart.classList.toggle("active", fav);
  dom.fullFavBtn.classList.toggle("active", fav);

  // 封面与歌词并行拉取，互不阻塞（上游限流时串行排队会明显变慢）
  void refreshCover(song);
  void loadLyrics(song);
}

/** 合并多次落盘：列表里几十行封面回填时不必每次都写 localStorage */
let _persistTimer = 0;
function persistSoon() {
  if (_persistTimer) return;
  _persistTimer = setTimeout(() => { _persistTimer = 0; persist(); }, 800);
}

/** 异步取封面；期间若已切歌则丢弃结果 */
async function refreshCover(song) {
  const key = songKey(song);
  const cover = await api.resolveCover(song);
  if (!cover) return;
  // 把取到的封面地址写回歌曲对象并随队列持久化：下次打开列表连封面接口都不用问
  if (!song.pic) {
    song.pic = cover;
    persistSoon();
  }
  if (!state.currentSong || songKey(state.currentSong) !== key) return;
  setCover(dom.coverImg, dom.coverPlaceholder, cover);
}

let _lyricsKey = null;

/** 清空三处歌词容器并显示占位文案（切歌时用，避免旧歌词残留） */
function clearLyrics(placeholder) {
  state.lyrics = [];
  state.currentLyricIdx = -1;
  if (dom.desktopLyricsScroll) dom.desktopLyricsScroll.innerHTML = "";
  if (dom.mobileLyricsScroll) dom.mobileLyricsScroll.innerHTML = "";
  if (dom.homeLyricScroll) {
    dom.homeLyricScroll.innerHTML = "";
    dom.homeLyricScroll.textContent = placeholder;
    dom.homeLyricScroll.classList.add("is-empty");
  }
  if (dom.desktopLyricsEmpty) {
    dom.desktopLyricsEmpty.textContent = placeholder;
    dom.desktopLyricsEmpty.style.display = "flex";
  }
  if (dom.mobileLyricsEmpty) {
    dom.mobileLyricsEmpty.textContent = placeholder;
    dom.mobileLyricsEmpty.style.display = "block";
  }
}

async function loadLyrics(song) {
  const myKey = songKey(song);
  // 切歌后旧歌词立即清空，避免新歌歌词未到达前全屏/主页仍显示上一首
  if (_lyricsKey !== myKey) {
    _lyricsKey = myKey;
    clearLyrics("歌词加载中…");
  }
  const lyricText = await api.resolveLyric(song);
  // 期间已切歌：丢弃过期结果，避免旧歌词覆盖当前曲目
  if (state.currentSong && songKey(state.currentSong) !== myKey) return;
  state.lyrics = parseLyricText(lyricText);
  state.currentLyricIdx = -1;
  renderLyrics(state.lyrics, dom.desktopLyricsScroll);
  renderLyrics(state.lyrics, dom.mobileLyricsScroll);
  renderLyrics(state.lyrics, dom.homeLyricScroll);
  const empty = !state.lyrics.length;
  dom.desktopLyricsEmpty.style.display = empty ? "flex" : "none";
  if (dom.mobileLyricsEmpty) dom.mobileLyricsEmpty.style.display = empty ? "block" : "none";
  if (dom.homeLyricScroll) {
    dom.homeLyricScroll.classList.toggle("is-empty", empty);
    if (empty) dom.homeLyricScroll.textContent = "暂无歌词，点击重试";
  }
  if (empty) dom.desktopLyricsEmpty.textContent = "暂无歌词，点击重试";
  let initIdx = -1;
  state.lyrics.forEach((l, i) => { if (l.time <= 0) initIdx = i; });
  if (dom.homeLyricScroll && state.lyrics.length) syncLyrics(state.lyrics, dom.homeLyricScroll, state.lyrics[initIdx] ? state.lyrics[initIdx].time : 0);

  // 播放瞬间若被上游限流（429）导致歌词为空，延迟重试一次，切歌即取消
  if (empty) scheduleLyricRetry(song, myKey);
}

let _lyricRetryTimer = null;
// 空歌词最多补拉 3 次（3s / 15s / 30s，跨越 CF 1015 的 30s 冷却窗口），切歌即取消
const _LYRIC_RETRY_DELAYS = [3000, 15000, 30000];
function scheduleLyricRetry(song, myKey, attempt = 0) {
  if (attempt >= _LYRIC_RETRY_DELAYS.length) return;
  if (_lyricRetryTimer) clearTimeout(_lyricRetryTimer);
  _lyricRetryTimer = setTimeout(async () => {
    if (state.currentSong && songKey(state.currentSong) !== myKey) return;
    const text = await api.resolveLyric(song);
    if (state.currentSong && songKey(state.currentSong) !== myKey) return;
    const lines = parseLyricText(text);
    if (!lines.length) { scheduleLyricRetry(song, myKey, attempt + 1); return; }
    state.lyrics = lines;
    state.currentLyricIdx = -1;
    renderLyrics(state.lyrics, dom.desktopLyricsScroll);
    renderLyrics(state.lyrics, dom.mobileLyricsScroll);
    renderLyrics(state.lyrics, dom.homeLyricScroll);
    dom.desktopLyricsEmpty.style.display = "none";
    if (dom.mobileLyricsEmpty) dom.mobileLyricsEmpty.style.display = "none";
    if (dom.homeLyricScroll) {
      dom.homeLyricScroll.classList.remove("is-empty");
    }
    syncProgress();
  }, _LYRIC_RETRY_DELAYS[attempt]);
}

/* ============ 渲染：队列 / 收藏 ============ */
let _activeTab = "queue"; // queue | favorite
let _selectedKey = null; // 单选选中（不播放）

function activeSongs() {
  return _activeTab === "favorite" ? state.favorites : state.playlist;
}

function renderActiveList() {
  const songs = activeSongs();
  const key = state.currentSong ? songKey(state.currentSong) : null;

  [dom.railList, dom.sheetList].forEach((container) => {
    container.innerHTML = "";
    if (!songs.length) {
      container.appendChild(emptyNode(_activeTab === "favorite" ? "还没有收藏歌曲" : "队列为空，搜索歌曲后加入播放"));
      return;
    }
    songs.forEach((song, i) => {
      const node = trackNode(song, i, {
        active: key === songKey(song),
        selected: _selectedKey === songKey(song),
        isFavorite: isFavorite(song),
        onPlay: () => playFromList(song, i),
        onSelect: () => selectTrack(song),
        onFav: () => toggleFav(song),
        onDownload: () => player.download(song, state.quality),
        onRemove: () => removeFromList(song),
      });
      container.appendChild(node);
    });
    hydrateCovers(container, songs);
  });

  dom.queueCount.textContent = state.playlist.length;
  dom.favCount.textContent = state.favorites.length;
}

function hydrateCovers(container, songs) {
  const list = songs || activeSongs();
  const placeholders = container.querySelectorAll(".track-item__cover--ph");
  if (!placeholders.length) return;

  const io = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (!entry.isIntersecting) return;
      const ph = entry.target;
      io.unobserve(ph);
      const node = ph.closest(".track-item");
      const song = list[Number(node?.dataset.index)];
      if (!song) return;
      api.resolveCover(song).then((url) => {
        if (!url || ph.isConnected === false) return;
        // 写回歌曲对象，随队列持久化，避免下次渲染再取一次封面
        if (!song.pic) { song.pic = url; persistSoon(); }
        const img = document.createElement("img");
        img.className = "track-item__cover";
        img.alt = "";
        img.loading = "lazy";
        img.src = url;
        ph.replaceWith(img);
      });
    });
  }, { root: null, rootMargin: "240px 0px" });

  placeholders.forEach((ph) => io.observe(ph));
}

/* ============ 渲染：搜索结果 ============ */
function renderSearchList() {
  const container = dom.searchResultsList;
  container.innerHTML = "";
  if (!state.searchResults.length) {
    container.appendChild(emptyNode("输入关键词，搜索全网音乐"));
    return;
  }
  state.searchResults.forEach((song, i) => {
    container.appendChild(trackNode(song, i, {
      active: state.currentSong && songKey(state.currentSong) === songKey(song),
      selected: _selectedKey === songKey(song),
      isFavorite: isFavorite(song),
      onPlay: () => playFromSearch(song, i),
      onSelect: () => selectTrack(song),
      onFav: () => toggleFav(song),
      onDownload: () => player.download(song, state.quality),
      onRemove: () => {},
    }));
  });
  hydrateCovers(container, state.searchResults);

  if (state.hasMore) {
    const more = document.createElement("button");
    more.className = "load-more-btn";
    more.textContent = "加载更多";
    more.onclick = loadMore;
    container.appendChild(more);
  }
  if (dom.importMenuBtn) dom.importMenuBtn.disabled = !state.searchResults.length;
}

/* ============ 播放行为 ============ */
function playFromList(song, index) {
  state.currentList = _activeTab === "favorite" ? "favorite" : "playlist";
  hooks.setIndex(index);
  player.play(song);
}

function playFromSearch(song, index) {
  // 若未在队列中则追加，保证上一首/下一首连贯
  const exist = state.playlist.find((s) => songKey(s) === songKey(song));
  let idx;
  if (exist) {
    idx = state.playlist.indexOf(exist);
  } else {
    state.playlist.push(song);
    idx = state.playlist.length - 1;
    persist();
  }
  state.currentList = "playlist";
  hooks.setIndex(idx);
  renderActiveList();
  setSearchView(false);
  player.play(song);
}

/* 单选选中（不播放）：仅高亮当前条目 */
function selectTrack(song) {
  _selectedKey = songKey(song);
  document.querySelectorAll(".track-item").forEach((n) => {
    n.classList.toggle("selected", n.dataset.key === _selectedKey);
  });
}

/* ============ 收藏 / 移除 ============ */
function toggleFav(song) {
  const k = songKey(song);
  const idx = state.favorites.findIndex((f) => songKey(f) === k);
  if (idx >= 0) {
    state.favorites.splice(idx, 1);
    toast("已取消收藏");
  } else {
    state.favorites.push(song);
    toast("已加入收藏");
  }
  persist();
  renderActiveList();
  // 只刷新爱心状态，不整条重拉封面/歌词（避免一次收藏触发多余请求）
  if (state.currentSong && songKey(state.currentSong) === k) {
    const favNow = isFavorite(state.currentSong);
    dom.favHeart.classList.toggle("active", favNow);
    dom.fullFavBtn.classList.toggle("active", favNow);
  }
}

function activeListRef() {
  return _activeTab === "favorite"
    ? { list: state.favorites, kind: "favorite" }
    : { list: state.playlist, kind: "playlist" };
}

function removeFromList(song) {
  const { list } = activeListRef();
  const idx = list.findIndex((s) => songKey(s) === songKey(song));
  if (idx < 0) return;
  list.splice(idx, 1);
  persist();

  if (state.currentSong && songKey(state.currentSong) === songKey(song)) {
    player.audio.pause();
    state.currentSong = null;
    state.currentIndex = -1;
    persist();
    updateNowPlaying(null);
  }
  renderActiveList();
}

/* ============ 搜索 ============ */
function _activeSearchInput() {
  return window.innerWidth < 1024 ? dom.searchInputMobile : dom.searchInput;
}

async function performSearch() {
  const query = _activeSearchInput().value.trim();
  if (!query) { toast("请输入搜索关键词", "error"); return; }

  state.searchKeyword = query;
  state.searchSource = normalizeSource(state.searchSource);
  state.searchPage = 1;
  state.hasMore = true;
  state.searchResults = [];
  renderSearchList();

  const results = await api.searchSongs(query, state.searchSource, 20, 1);
  state.searchResults = results;
  state.hasMore = results.length === 20;
  persist();
  setSearchView(true);
  if (!results.length) toast("未找到相关歌曲", "error");
}

async function loadMore() {
  if (!state.hasMore || !state.searchKeyword) return;
  state.searchPage += 1;
  const results = await api.searchSongs(state.searchKeyword, state.searchSource, 20, state.searchPage);
  if (results.length) {
    state.searchResults = [...state.searchResults, ...results];
    state.hasMore = results.length === 20;
  } else {
    state.hasMore = false;
    toast("没有更多结果了", "info");
  }
  persist();
  renderSearchList();
}

/* ============ 音乐雷达 ============ */
async function runRadar() {
  toast("正在从官方榜单抓取歌曲…", "info");
  const existing = new Set(state.playlist.map(songKey));
  const picked = [];
  for (const pl of RADAR_PLAYLISTS) {
    try {
      const tracks = await api.getPlaylistTracks(pl.id, 50);
      tracks.forEach((t) => {
        const k = songKey(t);
        if (!existing.has(k) && !picked.some((p) => songKey(p) === k)) picked.push(t);
      });
    } catch (_) { /* 单榜单失败忽略，不影响其余 */ }
  }
  // 随机注入 50 首
  picked.sort(() => Math.random() - 0.5);
  const inject = picked.slice(0, 50);
  state.playlist.push(...inject);
  persist();
  renderActiveList();
  toast(inject.length ? `雷达已加入 ${inject.length} 首榜单歌曲` : "榜单歌曲已在队列中", "success");
}

/* ============ 导入 / 导出 ============ */
function importSearchToQueue() {
  if (!state.searchResults.length) { toast("暂无可导入的搜索结果", "warning"); return; }
  const existing = new Set(state.playlist.map(songKey));
  let added = 0;
  state.searchResults.forEach((song) => {
    const k = songKey(song);
    if (!existing.has(k)) { state.playlist.push(song); existing.add(k); added++; }
  });
  persist();
  renderActiveList();
  toast(added ? `已导入 ${added} 首歌曲到队列` : "结果已在队列中", "success");
}

function exportList() {
  const songs = activeSongs();
  if (!songs.length) { toast("当前列表为空", "warning"); return; }
  const blob = new Blob([JSON.stringify(songs, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `solara-${_activeTab}-${Date.now()}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
}

function clearActiveList() {
  const { list, kind } = activeListRef();
  if (!list.length) return;
  if (!confirm("确定清空当前列表？")) return;
  if (kind === "favorite") state.favorites = [];
  else state.playlist = [];

  if (state.currentSong) {
    const still = (kind === "favorite" ? state.favorites : state.playlist)
      .some((s) => songKey(s) === songKey(state.currentSong));
    if (!still) {
      player.audio.pause();
      state.currentSong = null;
      state.currentIndex = -1;
      updateNowPlaying(null);
    }
  }
  persist();
  renderActiveList();
  toast("列表已清空", "info");
}

/* ============ 播放模式 / 音质 ============ */
const MODE_ORDER = ["list", "single", "random"];
const MODE_TEXT = { list: "列表循环", single: "单曲循环", random: "随机播放" };

function cycleMode() {
  const idx = MODE_ORDER.indexOf(state.playMode);
  state.playMode = MODE_ORDER[(idx + 1) % MODE_ORDER.length];
  persist();
  updateModeUI();
  toast(`播放模式：${MODE_TEXT[state.playMode]}`, "info");
}

function updateModeUI() {
  const active = state.playMode !== "list";
  dom.repeatBtn.classList.toggle("active", active);
  const icon = state.playMode === "single"
    ? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/><text x="12" y="15.5" font-size="9" font-weight="900" text-anchor="middle" fill="currentColor" stroke="none">1</text></svg>`
    : state.playMode === "random"
      ? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 18h1.4c1.3 0 2.5-.6 3.3-1.7l6.6-8.6c.8-1.1 2-1.7 3.3-1.7H22"/><path d="m18 2 4 4-4 4"/><path d="M2 6h1.4c1.3 0 2.5.6 3.3 1.7l1.8 2.3"/><path d="m14.9 14.7 1.8 2.3c.8 1.1 2 1.7 3.3 1.7H22"/><path d="m18 22 4-4-4-4"/></svg>`
      : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/></svg>`;
  dom.repeatBtn.innerHTML = icon;
}

function openPopover(anchor, options, onSelect) {
  dom.popoverMenu.innerHTML = "";
  options.forEach((opt) => {
    const b = document.createElement("button");
    b.className = "popover__option" + (opt.active ? " active" : "");
    b.innerHTML = `<span>${esc(opt.label)}</span>${opt.desc ? `<small>${esc(opt.desc)}</small>` : ""}`;
    b.onclick = (e) => { e.stopPropagation(); onSelect(opt.value); closePopover(); };
    dom.popoverMenu.appendChild(b);
  });
  dom.popover.hidden = false;
  const rect = anchor.getBoundingClientRect();
  const menu = dom.popoverMenu;
  menu.style.top = "auto";
  menu.style.bottom = "auto";
  menu.style.left = Math.min(rect.left, window.innerWidth - 200) + "px";
  const openUp = rect.top > window.innerHeight / 2;
  if (openUp) menu.style.bottom = `${window.innerHeight - rect.top + 8}px`;
  else menu.style.top = `${rect.bottom + 8}px`;
}

function closePopover() { dom.popover.hidden = true; }

function openSourceMenu(anchor) {
  openPopover(anchor, SOURCE_OPTIONS.map((o) => ({ ...o, active: o.value === state.searchSource })), (v) => {
    state.searchSource = normalizeSource(v);
    persist();
    dom.sourceLabel.textContent = sourceLabel(v);
  });
}

function openQualityMenu(anchor) {
  openPopover(anchor, QUALITY_OPTIONS.map((o) => ({ ...o, active: o.value === state.quality })), async (v) => {
    state.quality = normalizeQuality(v);
    persist();
    dom.qualityLabel.textContent = qualityLabel(v);
    if (state.currentSong) {
      // 切换音质：保留当前进度重新取直链；拿到新链接后才落位播放
      const at = player.audio.currentTime || 0;
      await player.play(state.currentSong, { startTime: at > 0 ? at : 0 });
    }
  });
}

/* ============ 媒体会话（锁屏控制） ============ */
function syncMediaSession() {
  if (!("mediaSession" in navigator) || !state.currentSong) return;
  const s = state.currentSong;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: s.name, artist: s.artist, album: s.album || "",
  });
  navigator.mediaSession.setActionHandler("play", () => player.toggle());
  navigator.mediaSession.setActionHandler("pause", () => player.toggle());
  navigator.mediaSession.setActionHandler("previoustrack", () => player.prev());
  navigator.mediaSession.setActionHandler("nexttrack", () => player.next());
}

/* ============ 视图切换 ============ */
function openSheet() {
  dom.sheet.hidden = false;
  void dom.sheet.offsetHeight; // 强制重排，确保面板先以 translateY(100%) 落位
  // 下一帧再加 open 类，触发面板从底部上滑与遮罩淡入过渡
  requestAnimationFrame(() => dom.sheet.classList.add("open"));
}
function closeSheet() {
  dom.sheet.classList.remove("open");
  const panel = dom.sheet.querySelector(".sheet__panel");
  let done = false;
  const finish = () => { if (done) return; done = true; dom.sheet.hidden = true; };
  if (panel) panel.addEventListener("transitionend", finish, { once: true });
  setTimeout(finish, 320); // 兜底，避免过渡未触发时抽屉不收起
}
// 移动端：底部抽屉；桌面端：切换右侧队列/收藏栏
function toggleQueuePanel() {
  if (window.innerWidth < 1024) { openSheet(); return; }
  const shown = getComputedStyle(dom.rail).display !== "none";
  dom.rail.style.display = shown ? "none" : "flex";
}
function openFullstage() {
  dom.fullstage.hidden = false;
  // 打开瞬间按当前播放时间定位歌词，避免沿用上次遗留的滚动位置
  if (state.lyrics.length) syncLyrics(state.lyrics, dom.mobileLyricsScroll, dom.audio.currentTime || 0);
}
function closeFullstage() { dom.fullstage.hidden = true; }

function switchTab(tab) {
  _activeTab = tab;
  document.querySelectorAll(".rail__tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  document.querySelectorAll(".sheet__tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  if (window.innerWidth >= 1024) setSearchView(false);
  renderActiveList();
}

// 桌面端：搜索结果栏与队列/收藏栏互斥；移动端为覆盖层，侧栏始终隐藏
function setSearchView(on) {
  const isMobile = window.innerWidth < 1024;
  dom.rail.style.display = isMobile ? "none" : (on ? "none" : "flex");
  dom.searchPage.hidden = !on;
  if (on) renderSearchList();
}

function exitSearchView() {
  setSearchView(false);
}

/* ============ 进度 / 音量 UI 同步 ============ */
function syncProgress() {
  const a = dom.audio;
  const dur = a.duration || 0;
  const cur = a.currentTime || 0;
  const pct = dur > 0 ? (cur / dur) * 1000 : 0;
  dom.progressBar.value = pct;
  dom.progressBar.style.setProperty("--fill", `${(pct / 1000) * 100}%`);
  dom.currentTime.textContent = formatTime(cur);
  dom.durationTime.textContent = formatTime(dur);

  // 歌词同步（桌面 / 全屏 / 移动端主页预览）
  if (state.lyrics.length) {
    syncLyrics(state.lyrics, dom.desktopLyricsScroll, cur);
    syncLyrics(state.lyrics, dom.mobileLyricsScroll, cur);
    syncLyrics(state.lyrics, dom.homeLyricScroll, cur);
  }
}

const ICON_PLAY = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 5.5v13a1.5 1.5 0 0 0 2.3 1.28l10.5-6.5a1.5 1.5 0 0 0 0-2.56L9.3 4.22A1.5 1.5 0 0 0 7 5.5z"/></svg>`;
const ICON_PAUSE = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 5a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h1zm11 0a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h1z"/></svg>`;

function syncPlayState() {
  const playing = !dom.audio.paused && !dom.audio.ended;
  state.isPlaying = playing;
  document.body.classList.toggle("is-playing", playing);
  const html = playing ? ICON_PAUSE : ICON_PLAY;
  dom.playPauseBtn.innerHTML = html;
}

function syncVolume() {
  const v = dom.audio.volume;
  state.volume = v;
  persist();
  dom.volumeSlider.value = Math.round(v * 100);
  dom.volumeSlider.style.setProperty("--fill", `${v * 100}%`);
}

/* ============ 本地缓存清理 ============ */
/**
 * 清理本地缓存（IndexedDB + localStorage 里的缓存条目 + 内存缓存）。
 * 不影响：播放队列/音量/音质/收藏等应用状态，也不打断正在播放的音频。
 * 对外接口：window.Solara.clearCache() / window.__solaraCache.clear()
 * UI 入口：点击左上角 Solara Logo。
 */
async function clearLocalCache({ silent = false } = {}) {
  let before = { entries: 0, lsEntries: 0 };
  try { before = await cacheInfo(); } catch (_) { /* ignore */ }
  try { await cacheClear(); } catch (_) { /* ignore */ }
  try { api.clearMemoryCache(); } catch (_) { /* ignore */ }
  const total = Math.max(0, before.entries || 0) + Math.max(0, before.lsEntries || 0);
  if (!silent) toast(total ? `本地缓存已清理（${total} 条）` : "本地缓存已是空的", "success");
  return total;
}

/* ============ 事件绑定 ============ */
function bindEvents() {
  // 搜索（桌面顶栏输入框 + 移动端搜索页输入框，共用同一套逻辑）
  const searchInputs = [dom.searchInput, dom.searchInputMobile].filter(Boolean);
  const syncClear = () => {
    const active = _activeSearchInput();
    const show = !!active.value;
    dom.searchClearBtn.style.display = show ? "flex" : "none";
    if (dom.searchClearMobile) dom.searchClearMobile.style.display = show ? "flex" : "none";
  };
  searchInputs.forEach((inp) => {
    inp.addEventListener("keydown", (e) => { if (e.key === "Enter") performSearch(); });
    inp.addEventListener("input", () => {
      // 双框保持一致，避免切换视口后串词
      searchInputs.forEach((o) => { if (o !== inp) o.value = inp.value; });
      syncClear();
    });
  });
  const clearSearch = () => {
    searchInputs.forEach((o) => { o.value = ""; });
    syncClear();
    state.searchResults = [];
    state.searchKeyword = "";
    state.hasMore = false;
    persist();
    renderSearchList();
    _activeSearchInput().focus();
  };
  dom.searchClearBtn.onclick = clearSearch;
  if (dom.searchClearMobile) dom.searchClearMobile.onclick = clearSearch;

  dom.sourceButton.onclick = (e) => { e.stopPropagation(); openSourceMenu(dom.sourceButton); };
  dom.radarButton.onclick = runRadar;

  // 移动端搜索页
  dom.mobileSearchBtn.onclick = () => {
    setSearchView(true);
    setTimeout(() => dom.searchInputMobile && dom.searchInputMobile.focus(), 100);
  };
  dom.searchBackBtn.onclick = exitSearchView;

  // 列表抽屉
  if (dom.queueBtn) dom.queueBtn.onclick = openSheet;
  dom.listBtn.onclick = toggleQueuePanel;
  dom.sheet.querySelector(".sheet__mask").onclick = closeSheet;
  document.querySelectorAll(".sheet__tab").forEach((b) => b.onclick = () => switchTab(b.dataset.tab));
  document.querySelectorAll(".rail__tab").forEach((b) => b.onclick = () => switchTab(b.dataset.tab));

  // 抽屉面板高度拖拽（移动端）
  const grip = dom.sheet.querySelector(".sheet__grip");
  const panel = dom.sheet.querySelector(".sheet__panel");
  if (grip && panel) {
    let drag = null;
    grip.addEventListener("pointerdown", (e) => {
      grip.setPointerCapture(e.pointerId);
      drag = { startY: e.clientY, startH: panel.getBoundingClientRect().height };
      grip.style.cursor = "grabbing";
    });
    grip.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const h = drag.startH - (e.clientY - drag.startY);
      const minH = window.innerHeight * 0.35;
      const maxH = window.innerHeight * 0.92;
      panel.style.height = `${Math.max(minH, Math.min(maxH, h))}px`;
    });
    const endDrag = () => { drag = null; grip.style.cursor = "grab"; };
    grip.addEventListener("pointerup", endDrag);
    grip.addEventListener("pointercancel", endDrag);
  }

  // 工具栏（桌面右栏 / 移动端抽屉）
  dom.importMenuBtn.onclick = importSearchToQueue;
  dom.exportBtn.onclick = exportList;
  dom.clearListBtn.onclick = clearActiveList;
  if (dom.sheetClearBtn) dom.sheetClearBtn.onclick = clearActiveList;

  // 底部播放栏
  dom.playPauseBtn.onclick = () => player.toggle();
  dom.prevBtn.onclick = () => player.prev();
  dom.nextBtn.onclick = () => player.next();
  dom.repeatBtn.onclick = cycleMode;
  dom.qualityChip.onclick = (e) => { e.stopPropagation(); openQualityMenu(dom.qualityChip); };
  dom.favHeart.onclick = () => state.currentSong && toggleFav(state.currentSong);
  dom.fullFavBtn.onclick = () => state.currentSong && toggleFav(state.currentSong);

  // 进度拖拽
  const seek = (bar) => {
    const dur = dom.audio.duration || 0;
    if (dur > 0) player.seek((bar.value / 1000) * dur);
  };
  dom.progressBar.addEventListener("input", () => seek(dom.progressBar));

  // 音量
  dom.volumeSlider.addEventListener("input", () => {
    player.setVolume(Number(dom.volumeSlider.value) / 100);
  });
  dom.muteBtn.onclick = () => {
    player.setVolume(state.volume > 0 ? 0 : 0.8);
  };

  // 全屏歌词（桌面 / 移动端共用）
  dom.lyricsBadge.onclick = openFullstage;
  if (dom.coverWrap) dom.coverWrap.onclick = () => { if (window.innerWidth < 1024) openFullstage(); };
  // 歌词为空时点击歌词区重新拉取；有歌词则按端行为打开全屏
  const retryLyricsIfEmpty = () => {
    if (!state.lyrics.length && state.currentSong) { loadLyrics(state.currentSong); return true; }
    return false;
  };
  if (dom.homeLyricScroll) dom.homeLyricScroll.onclick = () => {
    if (retryLyricsIfEmpty()) return;
    if (window.innerWidth < 1024) openFullstage();
  };
  if (dom.desktopLyricsEmpty) dom.desktopLyricsEmpty.onclick = () => { retryLyricsIfEmpty(); };
  if (dom.mobileLyricsEmpty) {
    dom.mobileLyricsEmpty.style.pointerEvents = "auto";
    dom.mobileLyricsEmpty.onclick = () => { retryLyricsIfEmpty(); };
  }
  // Esc 关闭全屏歌词
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !dom.fullstage.hidden) closeFullstage();
  });

  // 全屏歌词：左右各 30% 边带点击退出（捕获阶段拦截，避免同时触发歌词 seek）；中间 40% 保持 seek，头部按钮不退出
  dom.fullstage.addEventListener("click", (e) => {
    if (e.target.closest(".fullstage__head")) return;
    const rect = dom.fullstage.getBoundingClientRect();
    const ratio = rect.width > 0 ? (e.clientX - rect.left) / rect.width : 0.5;
    if (ratio <= 0.3 || ratio >= 0.7) {
      e.preventDefault();
      e.stopPropagation();
      closeFullstage();
    }
  }, true);

  // 歌词点击 seek（桌面 / 全屏）
  bindLyricSeek(dom.desktopLyricsScroll, (t) => player.seek(t));
  bindLyricSeek(dom.mobileLyricsScroll, (t) => player.seek(t));

  // 音频事件
  dom.audio.addEventListener("timeupdate", syncProgress);
  dom.audio.addEventListener("loadedmetadata", syncProgress);
  dom.audio.addEventListener("play", syncPlayState);
  dom.audio.addEventListener("pause", syncPlayState);
  dom.audio.addEventListener("ended", () => player.ended());
  dom.audio.addEventListener("volumechange", syncVolume);
  dom.audio.addEventListener("error", () => toast("音频加载失败，请切换音源或稍后重试", "error"));

  // 弹层外部点击关闭
  dom.popover.addEventListener("click", (e) => { if (!dom.popoverMenu.contains(e.target)) closePopover(); });
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".chip") && !e.target.closest(".track-action")) closePopover();
  });

  // 键盘快捷键（桌面）
  document.addEventListener("keydown", (e) => {
    if (e.target.tagName === "INPUT") return;
    if (e.code === "Space") { e.preventDefault(); player.toggle(); }
    else if (e.code === "ArrowRight") player.next();
    else if (e.code === "ArrowLeft") player.prev();
  });
}

/* ============ 启动 ============ */
function init() {
  // 服务端已门禁；这里再核对会话，未登录则跳转登录入口
  ensureAuth();

  // 左上角 Logo 图标：双击清理本地缓存（点文字不清理，单击只提示，第二次点击才执行）
  if (dom.brand) {
    dom.brand.setAttribute("title", "双击左上角图标清除本地缓存");
    let _lastTap = 0;
    // 绑在图标 span 上（捕获阶段）：svg/path 的点击会冒泡到 span，命中稳定。
    const logoSpan = dom.brand.querySelector(".topbar__logo");
    const onLogoTap = () => {
      const now = Date.now();
      if (now - _lastTap < 500) {
        _lastTap = 0;
        clearLocalCache();
      } else {
        _lastTap = now;
        toast("再点一次即可清除本地缓存", "info");
      }
    };
    if (logoSpan) {
      logoSpan.setAttribute("role", "button");
      logoSpan.setAttribute("tabindex", "0");
      logoSpan.setAttribute("aria-label", "双击清除本地缓存");
      logoSpan.addEventListener("click", onLogoTap, true);
      logoSpan.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); clearLocalCache(); }
      });
    }
  }
  const expose = { clearCache: clearLocalCache, cacheInfo, build: "2026-12-24.3" };
  window.Solara = Object.assign(window.Solara || {}, expose);
  if (window.__solaraCache) window.__solaraCache.clear = clearLocalCache;

  dom.sourceLabel.textContent = sourceLabel(state.searchSource);
  dom.qualityLabel.textContent = qualityLabel(state.quality);
  dom.volumeSlider.value = Math.round(state.volume * 100);
  player.setVolume(state.volume);
  updateModeUI();
  renderActiveList();

  updateNowPlaying(state.currentSong);

  bindEvents();
  syncPlayState();

  // 恢复上次搜索结果到搜索页
  if (state.searchKeyword) renderSearchList();

  // D1 绑定可用时，从云端拉取收藏并与本地合并去重；未绑定则静默回退本地
  cloud.loadFavorites().then((favs) => {
    if (!Array.isArray(favs)) return;
    const merged = [...favs];
    state.favorites.forEach((f) => {
      if (!merged.some((m) => songKey(m) === songKey(f))) merged.push(f);
    });
    state.favorites = merged;
    persist();
    renderActiveList();
    // 收藏合并后只需刷新爱心状态，不重复拉封面/歌词
    if (state.currentSong) {
      const favNow = isFavorite(state.currentSong);
      dom.favHeart.classList.toggle("active", favNow);
      dom.fullFavBtn.classList.toggle("active", favNow);
    }
  });
}

init();
