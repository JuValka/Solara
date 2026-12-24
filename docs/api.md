# 接口手册

站点对外只有三类接口：音乐代理 `/proxy`、会话 `/api/auth/*`、可选存储 `/api/storage`。全部为同源调用，前端不直连上游（失败时才降级直连）。

## 0. 通用约定

- 方法：`GET`（`/api/storage` 另有 `POST` / `DELETE`）；`/proxy` 其他方法返回 `405`。
- 白名单：`types` 只接受 `search`、`playlist`、`url`、`lyric`、`pic`。白名单外请求不转发上游，直接返回空态（`search`→`[]`，其余→`{}`）。
- 不重定向：任何未识别的静态/接口路径都不做跳转（门禁除外）。
- 上游协议：Meting 风格，`types` 作为动作分发；代理会把除 `target`、`callback`、`s`、`nocache` 之外的查询参数原样透传。

### 音源 `source`

| 值 | 说明 |
| --- | --- |
| `netease` | 网易云音乐（默认） |
| `kuwo` | 酷我音乐 |
| `joox` | JOOX 音乐 |
| `bilibili` | 哔哩哔哩 |

### 音质 `br`

| 值 | 说明 |
| --- | --- |
| `128` | 标准 128 kbps |
| `192` | 高品 192 kbps |
| `320` | 极高 320 kbps（默认） |
| `999` | 无损 FLAC |

### 榜单 ID（音乐雷达）

| 榜单 | ID |
| --- | --- |
| 热歌榜 | `3778678` |
| 飙升榜 | `19723756` |
| 新歌榜 | `3779629` |

## 1. `/proxy` · 音乐 API

### 1.1 `types=search` 搜索

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `source` | 是 | 音源 |
| `name` | 是 | 关键词 |
| `count` | 否 | 每页条数，默认 20 |
| `pages` | 否 | 页码，从 1 开始 |

返回歌曲数组，前端 `sanitizeSong` 归一为 `{ id, name, artist, album, source, pic_id, lyric_id, pic }`。

```
/proxy?types=search&source=netease&name=晴天&count=20&pages=1
```

### 1.2 `types=playlist` 榜单

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `id` | 是 | 榜单 ID |
| `limit` | 否 | 条数，音乐雷达用 50 |
| `offset` | 否 | 偏移 |

返回 `{ playlist: { tracks: [{ id, name, ar:[{name}], al:{ name, pic_str, pic, picUrl } }] } }`；前端把 `ar` 拼成歌手、`al` 取专辑与封面。

```
/proxy?types=playlist&id=3778678&limit=50&offset=0
```

### 1.3 `types=url` 音频直链

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `id` | 是 | 歌曲 ID |
| `source` | 是 | 音源 |
| `br` | 否 | 音质码率 |
| `nocache` | 否 | 仅前端使用，绕过内存缓存重取；代理不透传 |

返回 `{ url, br, size }`。`url` 可直接喂给 `<audio>`；酷我 http 直链会被前端改写成 `/proxy?target=…` 中继。网易云直链有效期有限，前端缓存 15 分钟。

```
/proxy?types=url&id=1813926402&source=netease&br=320
```

### 1.4 `types=lyric` 歌词

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `id` | 是 | 优先用歌曲的 `lyric_id`，缺省回退 `id` |
| `source` | 是 | 音源 |

返回 `{ lyric: "LRC 文本" }`（也可能在 `lrc.lyric` / `lyricContent` / `content` 里，前端多键兼容）。

```
/proxy?types=lyric&id=1813926402&source=netease
```

### 1.5 `types=pic` 封面

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `id` | 是 | 封面 ID（`pic_id`） |
| `source` | 是 | 音源 |
| `size` | 否 | 尺寸，默认 300 |

返回 `{ url }`。若歌曲本身已带 `pic` 完整 http 地址，前端直接用，不再请求本接口。

```
/proxy?types=pic&id=109951169331597923&source=netease&size=300
```

### 1.6 `target=` 酷我音频中继

酷我直链有防盗链，代理提供流式中继：

```
/proxy?target=<https://*.kuwo.cn/...>
```

- 自动补 `Referer: https://www.kuwo.cn/` 与浏览器 `User-Agent`；
- 透传 `Range`，支持拖动进度条断点续传；
- 只放行 `*.kuwo.cn` 主机，其他目标一律 `400 Invalid target`。

## 2. `/proxy` 缓存与请求策略

### 2.1 边缘缓存（`functions/proxy.ts`，Cache API）

| `types` | 缓存时长 | 备注 |
| --- | --- | --- |
| `lyric` | 24 小时 | 歌词几乎不变 |
| `pic` | 24 小时 | 封面几乎不变 |
| `playlist` | 15 分钟 | 榜单会更新 |
| `search` | 3 分钟 | 同词复用 |
| `url` | 60 秒 | 直链有效期有限，不长期缓存 |

- 缓存键是**去掉 `s`、`nocache` 后的上游 URL**，因此同一首歌的歌词/封面会被多设备、多用户共享；
- 上游返回错误、空搜索、`{"error"}` 时不写缓存；
- 浏览器侧同时收到 `Cache-Control: public, s-maxage=<ttl>, max-age=<min(ttl,600)>`。

> 前端**不再**发送随机签名参数 `s`（代理本来就会忽略它），随机参数只会让同一条查询永远无法命中缓存。

### 2.2 前端请求策略（`js/api.js`）

| 机制 | 说明 |
| --- | --- |
| 并发闸门 | 全局并发 2，其余排队；只有真正 fetch 时占槽，退避等待期间不占槽 |
| 并发合并 | `once(key)`：同一份数据被多个容器/多次渲染同时要时共用一个 Promise |
| 分级重试 | `url` 4 次（0.8s/2s/5s 退避），其余 2 次 |
| 全局冷却 | 命中 429 / 1015 后按 `retry_after` 设置冷却窗口（≤45s），冷却期内非关键请求直接返回空态 |
| 内存缓存 | 直链 15 分钟、歌单 10 分钟、搜索 5 分钟、封面（含失败）5 分钟、歌词失败 8 秒内不重试 |
| 本地持久缓存 | `js/cache.js`（IndexedDB，失败退 `localStorage`）：**歌词 30 天、封面 7 天、歌单 6 小时、搜索 1 小时、直链 10 分钟**；已知取不到歌词/封面也记 12h / 6h，避免同一首歌反复白跑 |
| 直连兜底 | 代理 404/重定向到 HTML/空结果时，浏览器直连 `API_ORIGIN` 再取一次 |

本地持久缓存的存在意义：同一份结果只向上游要**一次**。刷新页面、切回听过的歌、重复搜索、重复点音乐雷达都直接读本地，请求数为 0；缓存条目的过期时间到期后才会重新回源，且回源成功后立刻写回。

`nocache` 参数（播放失败重试）会同时绕过内存缓存与本地缓存，并删除对应的落盘直链，避免反复拿回同一条失效链接。

`js/api.js` 导出：

```js
searchSongs(keyword, source, count, page)   // → Song[]
getPlaylistTracks(playlistId, limit)        // → Song[]
resolveSongUrl(song, quality, nocache)      // → string | null
resolveLyric(song)                          // → LRC 文本（可能为空串）
resolveCover(song)                          // → 封面 URL 或 ""
```

歌词为空时 `app.js` 会按 3s / 15s / 30s 补拉三次（切歌即取消），用于跨上游限流窗口。

## 3. `/api/auth/*` 会话与门禁

仅当 `LOGIN_PASSWORD` 非空时生效。

| 接口 | 方法 | 返回 |
| --- | --- | --- |
| `/api/auth/session` | GET | `{ required: boolean, path: string, authed: boolean }`，`Cache-Control: no-store` |
| `/api/auth/login` | POST | body `{ "password": "…" }`；成功 `200 { ok: true }` + `Set-Cookie`；错误 `401 { error }`；超限 `429` + `Retry-After` |
| `/api/auth/logout` | GET | 清 Cookie 并 `302` 回站内首页 |

- Cookie：`solara_auth=<stamp>.<HMAC>`，`HttpOnly; SameSite=Lax; Path=/; Max-Age=30d`，https 下带 `Secure`；
- 签名密钥派生：`LOGIN_PASSWORD + "|" + (LOGIN_SECRET || "solara-auth-v1")`，改密码/改密钥后旧 Cookie 自动失效；
- 设备 Cookie：`solara_did`（随机 16 字节 hex，`HttpOnly; SameSite=Lax; Path=/; Max-Age=1y`），首次访问登录页或登录接口时下发；
- 限流键：`rl:d:sha256(password \0 loginPath \0 device)` 与 `rl:i:sha256(password \0 loginPath \0 ip)`（各取前 32 位）；无设备 Cookie 时只统计 IP 维度；
- 封禁规则：任一维度**连续失败** >10 次 → 禁止登录 10 分钟（`429` + `Retry-After`）；成功登录清零两个维度；距上次失败超过 1 小时视为断档、从 1 重新计数；封禁到期后计数保留，再失败即刻重新封禁；
- 改密码或改 `LOGIN_PATH` 即解封（键由二者派生）；
- 存储：优先 `AUTH_KV`（`expirationTtl: 7200`），未绑定时退化为进程内存（`>2000` 条清空）。

## 4. `/api/storage` 收藏存储（可选）

未绑定数据库时统一下降级：`{ d1Available: false, backend: "none" }`，前端静默回退 `localStorage`。

| 接口 | 方法 | 说明 |
| --- | --- | --- |
| `/api/storage?status=1` | GET | 探测绑定，返回 `{ d1Available, backend: "d1" \| "hyperdrive" \| "none" }` |
| `/api/storage?keys=favorites` | GET | 读取指定键，返回 `{ d1Available, backend, data: { favorites: "<JSON>" } }` |
| `/api/storage` | POST | body `{ data: { favorites: "<JSON>" } }`，upsert，返回 `{ updated: n }` |
| `/api/storage` | DELETE | body `{ keys: ["favorites"] }`，返回 `{ deleted: n }` |

表结构（首次访问自动建表，D1 与 Postgres 同构）：

```sql
CREATE TABLE IF NOT EXISTS favorites_store (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS playback_store  (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
```

## 5. 前端内部事件与 DOM 契约

便于二次开发定位，主要标识：

- 舞台：`#fullstage`、`#coverWrap`、`#homeLyricScroll`、`#desktopLyrics`、`#mobileLyricsScroll`
- 列表：`#railList`、`#sheetList`、`#searchResultsList`
- 播放栏：`#playerbar`、`#barTitle`、`#barArtist`、`#progressBar`、`#currentTime`、`#durationTime`、`#playPauseBtn`、`#prevBtn`、`#nextBtn`、`#repeatBtn`、`#muteBtn`、`#volumeSlider`
- 交互约定：歌名/歌手点击播放、条目空白选中断、封面悬浮显示播放三角、全屏歌词左右 30% 边带退出、中间 40% seek
- `player.js` 对外：`play(song, {startTime, isRetry})`、`toggle()`、`next()`、`prev()`、`ended()`、`seek(t)`、`setVolume(v)`、`download(song, quality)`、`isLoading()`

### 5.1 清理本地缓存（前端接口，无 UI 入口）

```js
// 两种写法等价，返回清理掉的条目条数
await window.Solara.clearCache();          // { silent: true } 可不弹 Toast
await window.__solaraCache.clear();        // 控制台调试入口
```

- 清理内容：IndexedDB（库 `solara-cache`）全部条目 + localStorage 里 `solara.c:` 前缀条目 + 进程内内存缓存（`_ttlCache`/`urlCache`/`lyricCache`/`picCache`/失败计数）。
- **不动**应用状态：播放队列、当前曲目、音量、音质、搜索音源、收藏（`solara.h5.*`），也不打断正在播放的音频。
- 不重置上游请求冷却，避免“清缓存”被当成连续重试触发限流。
- UI 入口：**双击**左上角的 **Solara 图标**（两次间隔 500ms 内；首次点击只提示「再点一次图标即可清除本地缓存」，不做清理）。点右侧的 Solara **文字**没有任何反应。
- 优先用接口触发：页面部署后若控制台 `typeof window.Solara` 不是 `object`，说明拿到的还是旧版本 `app.js`（Pages 构建未完成或浏览器/CDN 缓存），强刷即可。
- 查询缓存现状：`await window.__solaraCache.info()` → `{ backend, reason, entries, lsEntries }`。

## 6. 错误码与降级

| 场景 | 表现 | 前端行为 |
| --- | --- | --- |
| 代理未部署 / 404 / 返回 HTML | 非 JSON | 立即放弃代理，直连上游兜底 |
| 上游 429 / 1015 | 带 `retry_after` | 全局冷却 + 分级重试；仍失败则空态 + 稍后补拉 |
| 上游 5xx / 网络错误 | `502` 或抛出 | 退避后直连兜底，最终空态 |
| 无直链 | `{ url: null }` | 播放失败提示"请稍后重试"，播放键可再次触发重取 |
| 无歌词 | `{ lyric: "" }` | "暂无歌词，点击重试" + 3s/15s/30s 补拉 |
| 无封面 | `{ url: "" }` | 保留占位图，5 分钟内不再请求 |
