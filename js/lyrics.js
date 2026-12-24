/**
 * 歌词解析、高亮同步与点击seek
 */

// 匹配 [mm:ss]、[mm:ss.xx]、[mm:ss,xxx]、分钟最多三位；一行可含多个时间戳
const TIME_RE = /\[(\d{1,3}):(\d{2})(?:[.,](\d{1,3}))?\]/g;
const TAG_RE = /\[[a-z]+:[^\]]*\]/gi; // 元信息标签 [ti:] [ar:] [al:] [by:] [offset:] 等

export function parseLyricText(text) {
  if (!text || typeof text !== "string") return [];
  const lines = [];
  text.split("\n").forEach((line) => {
    const stamps = [...line.matchAll(TIME_RE)];
    if (!stamps.length) return;
    const first = stamps[0];
    const min = parseInt(first[1], 10);
    const sec = parseInt(first[2], 10);
    const ms = first[3] ? parseInt(first[3].padEnd(3, "0"), 10) : 0;
    const time = min * 60 + sec + ms / 1000;
    // 去掉所有时间戳与元信息标签，保留歌词正文
    const content = line.replace(TIME_RE, "").replace(TAG_RE, "").trim();
    if (content) lines.push({ time, text: content });
  });
  return lines.sort((a, b) => a.time - b.time);
}

/** 渲染歌词到指定容器 */
export function renderLyrics(lines, container) {
  if (!container) return;
  container.innerHTML = lines
    .map((l, i) => `<div data-time="${l.time}" data-index="${i}">${escapeHtml(l.text)}</div>`)
    .join("");
}

function escapeHtml(str) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** 根据当前时间同步高亮，返回当前行索引 */
export function syncLyrics(lines, container, currentTime) {
  if (!container || !lines.length) return -1;
  let idx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (currentTime >= lines[i].time) idx = i;
    else break;
  }
  const nodes = container.querySelectorAll("div[data-index]");
  nodes.forEach((node, i) => {
    const active = i === idx;
    node.classList.toggle("current", active);
    if (active) centerLine(node, container);
  });
  return idx;
}

function centerLine(node, container) {
  const ch = container.clientHeight;
  if (ch <= 0) return;
  // 用视口坐标差值计算，避免容器未定位（static）时 offsetParent 链断裂
  const nRect = node.getBoundingClientRect();
  const cRect = container.getBoundingClientRect();
  const delta = nRect.top - cRect.top;
  const target = container.scrollTop + delta - (ch - nRect.height) / 2;
  const max = Math.max(0, container.scrollHeight - ch);
  container.scrollTop = Math.max(0, Math.min(target, max));
}

/** 绑定点击歌词跳转 */
export function bindLyricSeek(container, onSeek) {
  if (!container) return;
  container.onclick = (e) => {
    const line = e.target.closest("div[data-time]");
    if (!line) return;
    const time = parseFloat(line.dataset.time);
    if (Number.isFinite(time)) onSeek(time);
  };
}
