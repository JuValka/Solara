/**
 * 纯 UI 渲染辅助
 */

import { songKey } from "./store.js";

export function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return "00:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** 构造一条歌曲条目节点
 * 交互：点头像/封面直接播放；点歌名/歌手仅选中；双击歌名/歌手播放。
 */
export function trackNode(song, index, ctx) {
  const node = document.createElement("div");
  node.className = "track-item";
  node.dataset.key = songKey(song) || "";
  node.dataset.index = String(index);
  if (ctx.active) node.classList.add("active");
  if (ctx.selected) node.classList.add("selected");

  let coverEl;
  if (ctx.coverUrl) {
    coverEl = document.createElement("img");
    coverEl.className = "track-item__cover";
    coverEl.alt = "";
    coverEl.loading = "lazy";
    coverEl.src = ctx.coverUrl;
  } else {
    coverEl = document.createElement("div");
    coverEl.className = "track-item__cover track-item__cover--ph";
    coverEl.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M9 18V6l10-2v11"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="15" r="2.5"/></svg>`;
  }
  coverEl.style.cursor = "pointer";
  coverEl.addEventListener("click", (e) => { e.stopPropagation(); ctx.onPlay?.(song, index); });

  const info = document.createElement("div");
  info.className = "track-item__info";
  info.innerHTML = `<div class="track-item__title">${esc(song.name)}</div>
    <div class="track-item__artist">${esc(song.artist)}${song.album ? ` · ${esc(song.album)}` : ""}</div>`;
  info.style.cursor = "pointer";
  info.addEventListener("click", (e) => { e.stopPropagation(); ctx.onSelect?.(song, index); });
  info.addEventListener("dblclick", (e) => { e.stopPropagation(); ctx.onPlay?.(song, index); });

  const actions = document.createElement("div");
  actions.className = "track-item__actions";

  const favActive = ctx.isFavorite;
  actions.innerHTML = `
    <button class="track-action fav ${favActive ? "active" : ""}" title="${favActive ? "取消收藏" : "收藏"}" aria-label="收藏">
      <svg viewBox="0 0 24 24" fill="${favActive ? "currentColor" : "none"}" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M19.5 12.6 12 20l-7.5-7.4A5 5 0 1 1 12 6.3a5 5 0 1 1 7.5 6.3Z"/></svg>
    </button>
    <button class="track-action dl" title="下载" aria-label="下载">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="m7 11 5 5 5-5"/><path d="M5 21h14"/></svg>
    </button>
    <button class="track-action rm" title="移除" aria-label="移除">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>
    </button>`;

  actions.querySelector(".fav").onclick = (e) => { e.stopPropagation(); ctx.onFav?.(song, index); };
  actions.querySelector(".dl").onclick = (e) => { e.stopPropagation(); ctx.onDownload?.(song, index); };
  actions.querySelector(".rm").onclick = (e) => { e.stopPropagation(); ctx.onRemove?.(song, index); };

  node.appendChild(coverEl);
  node.appendChild(info);
  node.appendChild(actions);
  return node;
}

/** 空态 */
export function emptyNode(text) {
  const n = document.createElement("div");
  n.className = "list-empty";
  n.textContent = text;
  return n;
}

/** 更新封面（含占位） */
export function setCover(imgEl, placeholderEl, url) {
  if (url) {
    imgEl.src = url;
    imgEl.style.display = "block";
    if (placeholderEl) placeholderEl.style.display = "none";
  } else {
    imgEl.removeAttribute("src");
    imgEl.style.display = "none";
    if (placeholderEl) placeholderEl.style.display = "flex";
  }
}
