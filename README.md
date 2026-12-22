# Solara H5 · 双端自适应音乐播放器

基于现有音乐 API 重新实现的 H5 播放器，PC 与移动端自适应布局，支持音乐搜索、在线试听、下载、收藏、队列管理、歌词同步、音乐雷达（官方榜单）与本地持久化。

## 功能

- 🔍 **多音源搜索**：网易云 / 酷我 / JOOX / 哔哩哔哩，分页加载、记忆上次搜索
- 🎶 **在线播放**：HTML5 Audio，标准 / 高品 / 极高 / 无损四档音质切换，列表循环 / 单曲循环 / 随机播放
- ❤️ **收藏与队列**：独立收藏夹、播放队列、批量导入搜索结果、列表导入 / 导出 JSON
- 📝 **动态歌词**：LRC 逐行高亮、自动居中、点击歌词跳转
- 📡 **音乐雷达**：抓取网易云热歌榜 / 飙升榜 / 新歌榜，去重后随机注入 50 首到队列
- 📥 **下载**：解析音频直链后唤起下载（MP3 / FLAC）
- 💾 **本地持久化**：队列、收藏、当前曲目、播放模式、音质、音量、搜索记录默认保存在浏览器 `localStorage`，**不绑定 D1 / Hyperdrive / KV / 远程数据库即可使用**；可选绑定数据库后仅将收藏同步到云端
- 📱 **双端自适应**：桌面三栏式舞台 + 右侧栏；移动端顶部栏 + 全屏歌词舞台 + 底部抽屉队列
- 🔒 **锁屏控制**：遵循 MediaSession 标准，同步封面与曲目信息

## 上游音乐接口

### 基本信息

- **提供方**：GD音乐台（`music.gdstudio.xyz`）免费公共音乐 API，感谢其提供曲库与直链服务。
- **默认基址**：`https://music-api.gdstudio.xyz/api.php`，可用环境变量 `API_BASE_URL` 覆盖（自建接口可替换为自己的域名）。
- **访问方式**：前端不直连上游，统一经本站代理 `/proxy`（`functions/proxy.ts` / `server/proxy-server.js`）转发；代理只放行下方白名单内的 `types`。
- **请求方法**：`GET`；公共参数 `types` 标识接口类型。`s`（随机签名）、`nocache` 为前端 / 代理内部参数，不会向上游透传。
- **上游协议**：Meting 风格接口，以 `types` 作为动作分发，各音源参数与返回结构如下。

#### 音源枚举（`source`）

| 值         | 说明       |
| ---------- | ---------- |
| `netease`  | 网易云音乐 |
| `kuwo`     | 酷我音乐   |
| `joox`     | JOOX 音乐  |
| `bilibili` | 哔哩哔哩   |

#### 音质码率（`br`）

| 值    | 说明            |
| ----- | --------------- |
| `128` | 标准 128 kbps   |
| `192` | 高品 192 kbps   |
| `320` | 极高 320 kbps   |
| `999` | 无损 FLAC       |

#### 音乐雷达榜单 ID（网易云官方榜）

| 榜单   | ID        |
| ------ | --------- |
| 热歌榜 | `3778678` |
| 飙升榜 | `19723756` |
| 新歌榜 | `3779629` |

### 白名单接口（5 类）

#### 1. `search` — 歌曲搜索

- **入参**：`source`（音源）、`name`（关键词）、`count`（每页条数）、`pages`（页码）。
- **返回**：歌曲数组；前端规范化后的字段为 `{ id, name, artist, album, pic_id, url_id, lyric_id, source, pic }`。不同音源原始字段名可能不同，`sanitizeSong` 会做别名归一（如 `songId / url_id / mid / bvid / rid` 映射到 `id`）。
- **示例**：

```
/proxy?types=search&source=netease&name=褪色&count=20&pages=1
```

#### 2. `playlist` — 官方榜单（音乐雷达）

- **入参**：`id`（榜单 ID）、`limit`（条数）、`offset`（偏移）。
- **返回**：`{ playlist: { tracks: [ { id, name, ar: [{ name }], al: { name, pic_str, pic } } ] } }`，前端将 `ar` 拼接为艺术家名、`al` 解析为专辑与封面。
- **示例**：

```
/proxy?types=playlist&id=3778678&limit=20&offset=0
```

#### 3. `url` — 音频直链

- **入参**：`id`（歌曲 ID）、`source`（音源）、`br`（音质码率），可选 `nocache=true` 绕过内存缓存。
- **返回**：`{ url, br, size }`，`url` 为可播放 / 下载的音频直链。
- **示例**：

```
/proxy?types=url&id=<歌曲ID>&source=netease&br=320
```

#### 4. `lyric` — 歌词

- **入参**：`id`（歌词 ID，优先 `lyric_id`，缺省回退歌曲 `id`）、`source`（音源）。
- **返回**：`{ lyric: LRC 文本 }`，`lyric` 为标准 LRC 字符串，前端按时间轴解析逐行高亮。
- **示例**：

```
/proxy?types=lyric&id=<歌词ID>&source=netease
```

#### 5. `pic` — 专辑封面

- **入参**：`id`（封面 ID，`pic_id`）、`source`（音源）、`size`（尺寸，默认 300）。
- **返回**：`{ url: 封面地址 }`；若歌曲本身已带 `pic` 完整 http 地址，则直接使用，不再请求本接口。
- **示例**：

```
/proxy?types=pic&id=<封面ID>&source=netease&size=300
```

### 酷我音频流中继

酷我直链存在防盗链，代理额外提供流式中继：`/proxy?target=<kuwo 音频直链>`，会自动补齐 `Referer: https://www.kuwo.cn/` 与浏览器 `User-Agent`，并透传 `Range` 请求支持断点续传。仅放行 `*.kuwo.cn` 主机，其余直链拒绝代理。

### 未知 / 无效接口处理规则

- 代理层与前端均**只转发白名单内的 `types`**；不在白名单内的请求直接返回默认空态（搜索返回 `[]`，其余返回 `{}`），**不转发、不鉴权、不跳转登录页**。
- 未识别的静态 / 接口路径返回空态或 404 JSON，**不做任何重定向**。
- 任何网络失败、接口异常、空结果都静默降级到占位 / 空列表，不影响页面其余功能。

> 说明：上游为免费公共音乐接口，存在按 IP 的突发频率限制（偶发 429）。前端已对瞬时 429 / 5xx 做最多 3 次退避重试（1s、1.8s），失败时降级为空态 / 占位，稍后重试即可；本项目代码与本地存储均不依赖任何登录态或云端数据库。

## 可选云端收藏同步（D1 / Hyperdrive）

- 默认（未绑定任何数据库）：全部状态落在浏览器 `localStorage`，无任何云端依赖。
- 后端按绑定自动探测，二选一即可：
  - **Cloudflare D1**：绑定名 `DB`，内置 prepared statement，无需额外依赖。
  - **Hyperdrive（Postgres 连接池）**：绑定名 `HYPERDRIVE`（或环境变量 `DATABASE_URL` 提供连接串），通过 `postgres.js` 访问。驱动的 Cloudflare 入口已随仓库内置到 `functions/vendor/postgres/`，Pages 自动部署无额外构建安装步骤即可打包。
- 绑定后 `functions/api/storage.ts` 自动建表并把收藏（`favorites`）读写到云端；未绑定 / 接口异常 / 写入失败时前端静默回退本地存储，不影响使用。
- 仅同步收藏；播放队列、当前曲目、播放偏好等仍以本地为准。
- 表结构（首次访问自动创建，D1 与 Postgres 同构）：

```sql
CREATE TABLE IF NOT EXISTS favorites_store (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS playback_store  (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
```

- 接口：`GET /api/storage?status=1` 探测绑定（返回后端类型 `d1 | hyperdrive`）；`GET /api/storage?keys=favorites` 读取；`POST /api/storage` 写入（`{ data: { favorites: "<JSON>" } }`）；`DELETE /api/storage` 删除。

## 本地运行

无需安装依赖（Node ≥ 18）：

```bash
cd server
node proxy-server.js
# 打开 http://localhost:8787
```

环境变量：

- `PORT`：监听端口，默认 `8787`
- `API_BASE_URL`：上游音乐 API 地址

## 部署

### Cloudflare Pages

- 静态资源发布到站点根目录；`functions/proxy.ts` 接管 `/proxy`，`functions/api/storage.ts` 接管可选云端收藏持久化（D1 / Hyperdrive）。
- Hyperdrive 所需的 `postgres.js` 已内置到 `functions/vendor/postgres/`，无需在 Pages 配置构建命令或安装依赖；D1 与本地存储路径不依赖该包。
- 根目录 `wrangler.toml` 已声明 `compatibility_flags = ["nodejs_compat"]`，供 postgres.js 解析 Node 内置模块；未绑定数据库时该驱动不会被加载。
- 可选在站点环境变量中配置 `API_BASE_URL`；可选绑定 D1（`DB`）或 Hyperdrive（`HYPERDRIVE`），不绑定也能正常使用。
- **不需要绑定数据库 / KV**：未绑定时状态全部落在浏览器本地存储。

### 自有服务器 / Docker

使用 `server/proxy-server.js` 启动静态服务与代理，反向代理到 `8787` 端口即可。

## 目录结构

```
solara-h5/
├── index.html              # 主应用入口
├── manifest.json           # PWA 清单
├── wrangler.toml           # Pages 配置（compatibility_date / nodejs_compat）
├── assets/favicon.svg
├── css/
│   ├── tokens.css          # 设计令牌（色彩 / 圆角 / 间距 / 字体）
│   ├── base.css            # 重置、通用按钮、滑块、Toast
│   ├── app.css             # 桌面端布局与组件
│   └── mobile.css          # 移动端 / 平板 (<1024px) 适配
├── js/
│   ├── config.js           # 音源 / 音质 / 榜单 / 接口白名单
│   ├── api.js              # 远程 API 层（含内存缓存与降级）
│   ├── store.js            # localStorage 封装、歌曲规范化与唯一键
│   ├── state.js            # 全局状态与持久化
│   ├── cloud.js            # 可选云端收藏同步（D1 / Hyperdrive，未绑定回退本地）
│   ├── player.js           # 播放引擎、切歌、模式、下载
│   ├── lyrics.js           # LRC 解析、高亮同步、点击 seek
│   ├── ui.js               # 列表 / 封面等纯渲染辅助
│   └── app.js              # 装配、事件绑定、视图切换
├── server/proxy-server.js  # 零依赖静态服务 + API 代理（白名单）
├── server/package.json     # 本地 standalone 服务清单（无运行依赖）
├── functions/proxy.ts      # Cloudflare Pages Function 音乐 API 代理（同逻辑）
├── functions/api/storage.ts # 可选云端收藏持久化（D1 / Hyperdrive 双适配器）
└── functions/vendor/postgres/ # 内置 postgres.js Cloudflare 入口（Hyperdrive 使用）
```

## 本地存储键（`localStorage`，前缀 `solara.h5.`）

`playlist` 队列、`favorites` 收藏、`currentSong`、`currentIndex`、`playMode`、`quality`、`volume`、`searchSource`、`lastSearch`（最近搜索快照）。

## 📄 许可证

本项目采用 **CC BY-NC-SA 4.0**（署名-非商业性使用-相同方式共享）协议：

- 禁止任何商业化行为；
- 任何衍生项目必须保留本项目地址，并以相同协议开源；
- 使用、转载或二次开发时须署名原作者与来源。
