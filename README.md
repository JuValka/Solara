# Solara H5 · 双端自适应音乐播放器

基于现有音乐 API 重新实现的 H5 播放器，PC 与移动端自适应布局，支持音乐搜索、在线试听、下载、收藏、队列管理、歌词同步、音乐雷达（官方榜单）与本地持久化。

## 功能

- 🔍 **多音源搜索**：网易云 / 酷我 / JOOX / 哔哩哔哩，分页加载、记忆上次搜索
- 🎶 **在线播放**：HTML5 Audio，标准 / 高品 / 极高 / 无损四档音质切换，列表循环 / 单曲循环 / 随机播放
- ❤️ **收藏与队列**：独立收藏夹、播放队列、批量导入搜索结果、列表导入 / 导出 JSON
- 📝 **动态歌词**：LRC 逐行高亮、自动居中、点击歌词跳转
- 📡 **音乐雷达**：抓取网易云热歌榜 / 飙升榜 / 新歌榜 Top，去重后随机注入队列
- 📥 **下载**：解析音频直链后唤起下载（MP3 / FLAC）
- 💾 **本地持久化**：队列、收藏、当前曲目、播放模式、音质、音量、搜索记录全部保存在浏览器 `localStorage`，**不绑定 D1 / KV / 远程数据库即可使用**
- 📱 **双端自适应**：桌面三栏式舞台 + 右侧栏；移动端顶部栏 + 全屏歌词舞台 + 底部抽屉队列
- 🔒 **锁屏控制**：遵循 MediaSession 标准，同步封面与曲目信息

## 接口约定（仅处理已有接口）

前端只通过本地代理 `/proxy` 访问以下白名单接口，上游默认 `https://music-api.gdstudio.xyz/api.php`，可用环境变量 `API_BASE_URL` 覆盖。

| types    | 用途       | 主要参数                                         | 返回结构                                   |
| -------- | ---------- | ------------------------------------------------ | ------------------------------------------ |
| `search` | 歌曲搜索   | `source` `name` `count` `pages`                  | `[{id,name,artist,album,pic_id,lyric_id,url_id,source}]` |
| `playlist` | 官方榜单 | `id` `limit` `offset`                           | `{playlist:{tracks:[{id,name,ar,al}]}}`    |
| `url`    | 音频直链   | `id` `source` `br`                               | `{url,br,size}`                           |
| `lyric`  | 歌词       | `id` `source`                                    | `{lyric: LRC 文本}`                        |
| `pic`    | 专辑封面   | `id` `source` `size`                             | `{url: 封面地址}`                          |

### 未知 / 无效接口处理规则

- 代理层与前端均**只转发白名单内的 `types`**；不在白名单内的请求直接返回默认空态（搜索返回 `[]`，其余返回 `{}`），**不转发、不鉴权、不跳转登录页**。
- 未识别的静态 / 接口路径返回空态或 404 JSON，**不做任何重定向**。
- 任何网络失败、接口异常、空结果都静默降级到占位 / 空列表，不影响页面其余功能。

> 说明：上游为免费公共音乐接口，存在按 IP 的突发频率限制（偶发 429）。前端已对瞬时 429 做一次退避重试，失败时降级为空态 / 占位，稍后重试即可；本项目代码与本地存储均不依赖任何登录态或云端数据库。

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

- 静态资源发布到站点根目录；`functions/proxy.ts` 作为 Pages Function 自动接管 `/proxy`。
- 可选在站点环境变量中配置 `API_BASE_URL`。
- **不需要绑定 D1 / KV**：本版本状态全部落在浏览器本地存储。

### 自有服务器 / Docker

使用 `server/proxy-server.js` 启动静态服务与代理，反向代理到 `8787` 端口即可。

## 目录结构

```
solara-h5/
├── index.html              # 主应用入口
├── manifest.json           # PWA 清单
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
│   ├── player.js           # 播放引擎、切歌、模式、下载
│   ├── lyrics.js           # LRC 解析、高亮同步、点击 seek
│   ├── ui.js               # 列表 / 封面等纯渲染辅助
│   └── app.js              # 装配、事件绑定、视图切换
├── server/proxy-server.js  # 零依赖静态服务 + API 代理（白名单）
└── functions/proxy.ts      # Cloudflare Pages Function 代理（同逻辑）
```

## 本地存储键（`localStorage`，前缀 `solara.h5.`）

`playlist` 队列、`favorites` 收藏、`currentSong`、`currentIndex`、`playMode`、`quality`、`volume`、`searchSource`、`lastSearch`（最近搜索快照）。
