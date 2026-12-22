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

  function currentList() {
    return hooks.getList() || [];
  }

  async function play(song, opts = {}) {
    const token = ++_token;
    const { startTime = 0, isRetry = false } = opts;
    if (!song) return;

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

      hooks.setCurrentSong?.(song, selected);
      if (startTime > 0) audio.currentTime = startTime;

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
    }
  }

  function toggle() {
    if (!hooks.getCurrentSong()) return;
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

  return { play, toggle, next, prev, ended, seek, setVolume, download, get audio() { return audio; } };
}
