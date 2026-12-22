/**
 * 歌词解析、高亮同步与点击seek
 */

const TIME_RE = /\[(\d{2}):(\d{2})\.(\d{2,3})\](.*)/;

export function parseLyricText(text) {
  if (!text || typeof text !== "string") return [];
  const lines = [];
  text.split("\n").forEach((line) => {
    const m = line.match(TIME_RE);
    if (!m) return;
    const min = parseInt(m[1], 10);
    const sec = parseInt(m[2], 10);
    const ms = parseInt(m[3].padEnd(3, "0"), 10);
    const time = min * 60 + sec + ms / 1000;
    const content = m[4].trim();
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
  let top = 0;
  let cur = node;
  while (cur && cur !== container) {
    top += cur.offsetTop;
    cur = cur.offsetParent;
  }
  const target = top - ch * 0.5 + node.offsetHeight / 2;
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
