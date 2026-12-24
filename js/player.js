/**
 * 播放引擎：HTML5 Audio 封装、切歌、播放模式、进度同步、下载
 */

import { resolveSongUrl } from "./api.js";

const KUWO_HOST = /(^|\.)kuwo\.cn$/i;

function preferHttps(url) {
  if (!url) return url;
  try {
    const u = new URL(url, window.location.href);
    if (u.protocol === "http:" && window.location.protocol === "https:") u.protocol = "https:";
    return u.toString();
  } catch (_) {
    return url.startsWith("http://") ? "https://" + url.slice(7) : url;
  }
}

function proxyUrlIfNeeded(url) {
  try {
    const u = new URL(url, window.location.href);
    if (u.protocol === "http:" && KUWO_HOST.test(u.hostname)) {
      return `/proxy?target=${encodeURIComponent(u.toString())}`;
    }
    return u.toString();
  } catch (_) {
    return url;
  }
}

function waitReady(audio) {
  if (audio.readyState >= 1) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      audio.removeEventListener("loadedmetadata", ok);
      audio.removeEventListener("error", fail);
    };
    const ok = () => { cleanup(); resolve(); };
    const fail = () => { cleanup(); reject(new Error("audio load failed")); };
    audio.addEventListener("loadedmetadata", ok, { once: true });
    audio.addEventListener("error", fail, { once: true });
  });
}

export function createPlayer(audio, hooks) {
  let _token = 0;
  let _lastError = null;
  let _loading = false; // 正在为当前曲目取直链 / 载入音频
  let _stale = false; // 上一首已停、当前还没有可用音频（等链接中或加载失败）
  let _slowTimer = null;

  function clearSlowTimer() {
    if (_slowTimer) { clearTimeout(_slowTimer); _slowTimer = null; }
  }

  function currentList() {
    return hooks.getList() || [];
  }

  async function play(song, opts = {}) {
    const token = ++_token;
    const { startTime = 0, isRetry = false } = opts;
    if (!song) return;

    if (!isRetry) {
      // 切歌第一时刻：立刻停掉上一首，不能等新直链回来（上游限流时可能要等 30~45s）
      try { audio.pause(); } catch (_) { /* 忽略 */ }
      try { audio.currentTime = 0; } catch (_) { /* 忽略 */ }
      _stale = true;
      _loading = true;
      clearSlowTimer();
      hooks.onLoadingStart?.(song);
      _slowTimer = setTimeout(() => {
        if (token === _token && _loading) hooks.onLoadingSlow?.(song);
      }, 1500);
    }

    hooks.beforePlay?.(song);

    let originalUrl = null;
    try {
      originalUrl = await resolveSongUrl(song, hooks.getQuality(), isRetry);
      if (token !== _token) return;
      if (!originalUrl) throw new Error("no audio url");

      const candidates = [...new Set([proxyUrlIfNeeded(originalUrl), preferHttps(originalUrl), originalUrl].filter(Boolean))];

      audio.pause();
      let selected = null;
      for (const candidate of candidates) {
        audio.src = candidate;
        audio.load();
        try {
          await waitReady(audio);
          selected = candidate;
          break;
        } catch (err) {
          _lastError = err;
        }
      }
      if (token !== _token) return;
      if (!selected) throw _lastError || new Error("audio load failed");

      _stale = false;
      hooks.setCurrentSong?.(song, selected);
      if (startTime > 0) audio.currentTime = startTime;

      // 此时已拿到可用音频，播放按钮恢复正常交互
      if (_loading) { _loading = false; clearSlowTimer(); hooks.onLoadingEnd?.(song); }

      const p = audio.play();
      if (p) p.catch((err) => {
        console.warn("自动播放被拦截:", err);
        if (!isRetry) play(song, { startTime, isRetry: true });
        else hooks.notify?.("播放失败，请检查网络连接", "error");
      });
      hooks.afterPlay?.(song);
    } catch (err) {
      console.error("播放失败:", err);
      if (!isRetry) {
        await play(song, { startTime, isRetry: true });
      } else {
        hooks.notify?.("播放失败，请稍后重试", "error");
      }
    } finally {
      // 只有最新一次请求负责收尾，避免旧请求把新曲目的加载态清掉
      if (token === _token) {
        _loading = false;
        clearSlowTimer();
        hooks.onLoadingEnd?.(song);
      }
    }
  }

  function toggle() {
    if (!hooks.getCurrentSong()) return;
    if (_loading) {
      hooks.notify?.("正在获取播放链接，请稍候…", "info");
      return;
    }
    // 上一首已停下但还没换上新音频，或刷新页面后 <audio> 还是空的：
    // 这里重新加载当前曲目，而不是对一个没有 src 的 audio 调 play()
    //（那只会得到一个 paused=false 但不出声的假播放态）
    if (_stale || !audio.currentSrc) { play(hooks.getCurrentSong()); return; }
    if (audio.paused) {
      const p = audio.play();
      if (p) p.catch(() => hooks.notify?.("播放失败，请检查网络连接", "error"));
    } else {
      audio.pause();
    }
  }

  function mode() {
    return hooks.getMode();
  }

  function next() {
    const list = currentList();
    if (!list.length) return;
    let idx = hooks.getIndex();
    const m = mode();
    if (m === "random") idx = Math.floor(Math.random() * list.length);
    else if (m === "list") idx = (idx + 1) % list.length;
    else idx = Math.max(0, idx);
    hooks.setIndex(idx);
    play(list[idx]);
  }

  function prev() {
    const list = currentList();
    if (!list.length) return;
    let idx = hooks.getIndex();
    const m = mode();
    if (m === "random") idx = Math.floor(Math.random() * list.length);
    else {
      idx -= 1;
      if (idx < 0) idx = list.length - 1;
    }
    hooks.setIndex(idx);
    play(list[idx]);
  }

  function ended() {
    const m = mode();
    if (m === "single") {
      audio.currentTime = 0;
      audio.play().catch(() => {});
      return;
    }
    next();
  }

  function seek(time) {
    if (!Number.isFinite(time)) return;
    audio.currentTime = time;
  }

  function setVolume(v) {
    audio.volume = Math.min(Math.max(v, 0), 1);
    audio.muted = v === 0;
  }

  async function download(song, quality) {
    hooks.notify?.("正在准备下载…", "info");
    try {
      const url = await resolveSongUrl(song, quality);
      if (!url) throw new Error("no url");
      const proxied = proxyUrlIfNeeded(url);
      const href = preferHttps(proxied) || proxied;

      const ext = quality === "999" ? "flac" : "mp3";
      const a = document.createElement("a");
      a.href = href;
      a.target = "_blank";
      a.download = `${song.name} - ${song.artist}.${ext}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      hooks.notify?.("下载已开始", "success");
    } catch (err) {
      console.error("下载失败:", err);
      hooks.notify?.("下载失败，请稍后重试", "error");
    }
  }

  return { play, toggle, next, prev, ended, seek, setVolume, download, isLoading: () => _loading, get audio() { return audio; } };
}
