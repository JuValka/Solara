/**
 * Solara H5 配置常量
 * 仅保留已实现并在使用的接口；未知 / 无效接口一律不处理。
 */

// 本地代理前缀（由内置 server/proxy-server.js 或 CF Pages functions/proxy.ts 转发到上游）
export const PROXY_BASE = "/proxy";

// 上游基址：代理不可用（如 Pages Functions 未发布 / 被限流）时，前端直连兜底
export const API_ORIGIN = "https://music-api.gdstudio.xyz/api.php";

// 已支持的音源
export const SOURCE_OPTIONS = [
  { value: "netease", label: "网易云音乐" },
  { value: "kuwo", label: "酷我音乐" },
  { value: "joox", label: "JOOX音乐" },
  { value: "bilibili", label: "哔哩哔哩" },
];

// 音质档位
export const QUALITY_OPTIONS = [
  { value: "128", label: "标准音质", description: "128 kbps" },
  { value: "192", label: "高品音质", description: "192 kbps" },
  { value: "320", label: "极高音质", description: "320 kbps" },
  { value: "999", label: "无损音质", description: "FLAC" },
];

// 音乐雷达：网易云官方榜单
export const RADAR_PLAYLISTS = [
  { id: "3778678", name: "热歌榜" },
  { id: "19723756", name: "飙升榜" },
  { id: "3779629", name: "新歌榜" },
];

// 允许经过代理的接口类型（白名单）。不在此列表内的请求前端不会发起，服务端也不转发。
export const ALLOWED_TYPES = ["search", "playlist", "url", "lyric", "pic"];

export const DEFAULT_STATE = {
  playMode: "list",        // list | single | random
  playbackQuality: "320",
  volume: 0.8,
  searchSource: "netease",
};

export function normalizeSource(value) {
  const hit = SOURCE_OPTIONS.find((o) => o.value === value);
  return hit ? hit.value : SOURCE_OPTIONS[0].value;
}

export function normalizeQuality(value) {
  const hit = QUALITY_OPTIONS.find((o) => o.value === value);
  return hit ? hit.value : DEFAULT_STATE.playbackQuality;
}

export function sourceLabel(value) {
  const hit = SOURCE_OPTIONS.find((o) => o.value === value);
  return hit ? hit.label : value;
}

export function qualityLabel(value) {
  const hit = QUALITY_OPTIONS.find((o) => o.value === value);
  return hit ? hit.label : value;
}
