# Solara H5 · 双端自适应音乐播放器

纯前端 H5 播放器 + Cloudflare Pages Functions 边缘代理。桌面三栏舞台、移动端单栏舞台，两端共用一套播放引擎与缓存策略，无需数据库即可使用，可选绑定 D1 / Hyperdrive 做收藏云同步、可选开启密码门禁。

- 部署与运维 → [`docs/deploy.md`](docs/deploy.md)
- 接口手册 → [`docs/api.md`](docs/api.md)
- 迭代记录 → [`docs/changelog.md`](docs/changelog.md)

## 功能

**播放**
- 四音源搜索（网易云 / 酷我 / JOOX / 哔哩哔哩），分页加载，记住上次关键词
- 四档音质（128 / 192 / 320 / 无损 FLAC），切歌自动带当前进度重取直链
- 列表循环 / 单曲循环 / 随机，MediaSession 锁屏控制（封面、曲名、上一首/下一首）
- 切歌瞬间停掉上一首并同时切歌词与封面，直链还在路上时播放键呼吸提示

**歌词**
- LRC 逐行高亮、自动居中、点击歌词 seek
- 三处歌词位：主页封面歌词（3 行窗口、中间行高亮）、桌面舞台歌词、移动端全屏歌词
- 移动端全屏歌词：左右各 30% 边带点击退出全屏，中间 40% 保持 seek；当前行白色加粗，其余行淡色
- 歌词/封面拉取失败有占位"暂无歌词，点击重试"，并在限流后按 3s / 15s / 30s 补拉

**列表与交互**
- 单击歌名/歌手直接播放；点条目空白处仅选中（不播放）；桌面端鼠标悬浮封面显示播放三角
- 队列与收藏两个页签，支持收藏、下载、移除，搜索结果批量导入，列表导入/导出 JSON
- 移动端队列为底部上滑抽屉（带滑动动画），桌面端为可收起的右侧栏
- 桌面快捷键：`Space` 播放/暂停，`←` 上一首，`→` 下一首，`Esc` 关闭全屏歌词

**其它**
- 音乐雷达：抓取网易云热歌榜 / 飙升榜 / 新歌榜，去重后随机注入 50 首
- 全部状态落 `localStorage`；可选云同步仅同步收藏
- 可选密码门禁：运行期变量决定是否开启、入口路径；连续输错超过 10 次按「设备 + IP」封禁登录 10 分钟

## 架构一览

```
浏览器 ──┬─ /                → 静态站点（index.html + css/ + js/）
         ├─ /login(可配)      → login.html（仅开启门禁时提供）
         ├─ /proxy?types=…   → functions/proxy.ts   上游音乐 API 代理 + 边缘缓存
         ├─ /proxy?target=…  → functions/proxy.ts   酷我音频流中继（Range 透传）
         ├─ /api/storage     → functions/api/storage.ts  D1 / Hyperdrive 收藏存储
         └─ /api/auth/*      → functions/_middleware.ts 会话校验、登录、登出
```

前端全部走同源 `/proxy`，代理不可用时 `js/api.js` 自动降级为浏览器直连上游；两者都失败则静默空态。

## 快速开始（本地）

需要 Node ≥ 18，无运行依赖：

```bash
cd server
node proxy-server.js           # 默认 http://localhost:8787
```

环境变量（本地与线上同名）：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `8787` | 仅本地服务：监听端口 |
| `API_BASE_URL` | `https://music-api.gdstudio.xyz/api.php` | 上游音乐 API 基址 |
| `LOGIN_PASSWORD` | 空 | 设置后必须登录才能进站；留空=公开访问 |
| `LOGIN_PATH` | `/login` | 登录入口路径（任意单段路径，如 `/gate`） |
| `LOGIN_SECRET` | — | 可选，Cookie 签名附加密钥 |

本地试门禁：

```powershell
$env:PORT=8788; $env:LOGIN_PASSWORD='test456'; $env:LOGIN_PATH='/gate'
node server\proxy-server.js
```

## 部署到 Cloudflare Pages

### 方式一：从 GitHub 仓库自动部署（推荐）

一次配置，之后只管 `git push`，Cloudflare 会自动重新构建发布。流程是「**Fork 到自己账号 → 建分支 → Cloudflare 关联该仓库 → 自动部署**」：

1. **Fork 到自己的 GitHub**：打开 `https://github.com/JuValka/Solara`，右上角 **Fork** → 目标选自己的账号（原仓库只读，直接改没有推送权限）。
2. **建立自己的分支**：Fork 后得到 `<你的账号>/Solara`，在 `main` 基础上新建工作分支（如 `deploy` 或 `my-main`）用于自己的改动；也可以直接用 fork 的 `main`。
3. **Cloudflare 关联仓库**：Dashboard → Workers & Pages → Create → Pages → Connect to Git → 授权 GitHub → 选择 `<你的账号>/Solara` → **生产分支选你在用的那条**（如 `main` / `deploy`）。
4. **构建设置**：Framework preset `None`，**Build command 留空**，**Build output directory `/`**（仓库根目录即产物，`functions/` 会一起发布）。
5. 保存并部署；之后往该分支 push 一次，Cloudflare 就会自动重新构建并上线，无需手动操作。
6. 需要独立域名：项目 → Custom domains → 添加域名并按提示加 CNAME。

> 关键点：**分支**就是部署来源。想让预览环境和线上分开，可以把生产分支设成 `main`、日常改动推到别的分支（会自动生成预览 URL）；`functions/` 必须与静态资源同一次发布，否则 `/proxy` 404、歌单拿不到。

### 方式二：命令行发布

在仓库根目录执行 `npx wrangler pages deploy . --project-name solara`，详见 [`docs/deploy.md`](docs/deploy.md)。

### 方式三：部署到 Cloudflare Workers（与 Pages 共存）

同一份代码两种部署形态，`functions/` 里的逻辑全部复用，只是入口不同：

```bash
npx wrangler deploy -c wrangler.worker.toml   # 发布到 Workers
npx wrangler dev    -c wrangler.worker.toml   # 本地调试 Workers（默认 8787 端口被占时用 --port）
```

- `worker.ts` 是所有 Workers 请求的唯一入口：按路径把 `/proxy` 交给 `functions/proxy.ts`、`/api/storage` 交给 `functions/api/storage.ts`、`/api/auth/*` 与登录入口交给 `guard()`，其余走静态资源绑定 `ASSETS`；
- 门禁逻辑抽成了 `functions/_middleware.ts` 的 `guard(request, env, next)`，Pages 用 `onRequest` 包一层，Workers 直接调用，两侧行为完全一致；
- 绑定与变量和 Pages 相同（`AUTH_KV`、`DB`、`HYPERDRIVE`、`LOGIN_PASSWORD` 等），差异只在 Dashboard 里选 Pages 项目还是 Workers 项目；
- 注意 Workers 免费计划是 **10 万请求/天**（仅动态请求计入，静态资源不计），Pages Functions 是 100 万，自用足够；
- 两套可以并行跑：Pages 域名和 Workers 域名各自独立，互不影响。

## 请求与缓存策略

为避免共享公共接口被限流拖垮，前端与边缘各有一层节流：

| 层 | 手段 | 生效范围 |
| --- | --- | --- |
| 前端 | 全局并发 2 | 所有 `/proxy` 请求排队放行 |
| 前端 | 同 key 并发合并（`once`） | 同一首歌/关键词被多处同时请求时只发一次 |
| 前端 | 分级重试 | 音频直链 4 次退避；歌词/封面/歌单/搜索 2 次 |
| 前端 | 本地持久缓存（IndexedDB） | 歌词 30 天、封面 7 天、歌单 6 小时、搜索 1 小时、直链 10 分钟；"已知没有歌词/封面"也记 6~12 小时 |
| 前端 | 内存 + TTL 缓存 | 直链 15 分钟、歌单 10 分钟、搜索 5 分钟、封面失败 5 分钟、歌词失败 8 秒 |
| 前端 | 限流感知 | 命中 429/1015 后按 `retry_after` 全局冷却，冷却期内非关键请求直接空态 |
| 边缘 | Cache API | 歌词/封面 24h、歌单 15min、搜索 3min、直链 60s |

典型请求量：**首次**打开首页 2 条（当前歌歌词 + 封面）、每切一首新歌 2~3 条；**刷新后**打开首页 0 条、切回听过的歌 0 条、重复搜索/重复点雷达 0 条。详见 [`docs/api.md`](docs/api.md)。

## 目录结构

```
Solara/
├── index.html                  # 主应用
├── login.html                  # 登录页（内联样式，无外部依赖）
├── manifest.json               # PWA 清单
├── worker.ts                   # Cloudflare Workers 入口（Pages 部署不用）
├── wrangler.toml               # Pages 配置（pages_build_output_dir / nodejs_compat）
├── wrangler.worker.toml        # Workers 配置（main + 静态资源 ASSETS + 可选绑定）
├── assets/favicon.svg
├── css/
│   ├── tokens.css              # 设计令牌
│   ├── base.css                # 重置、通用按钮、滑块、Toast
│   ├── app.css                 # 桌面布局与组件
│   └── mobile.css              # 移动端 / 平板（<1024px）
├── js/
│   ├── config.js               # 音源 / 音质 / 榜单 / 接口白名单
│   ├── api.js                  # 远程 API 层（去重、缓存、重试、直连兜底）
│   ├── cache.js                # 本地持久缓存（IndexedDB，失败退化 localStorage）
│   ├── auth.js                 # 前端会话兜底
│   ├── store.js                # localStorage 封装、歌曲规范化、唯一键
│   ├── state.js                # 全局状态与持久化
│   ├── cloud.js                # 可选云端收藏同步
│   ├── player.js               # 播放引擎、切歌、模式、下载
│   ├── lyrics.js               # LRC 解析、高亮同步、seek
│   ├── ui.js                   # 列表条目等纯渲染辅助
│   └── app.js                  # 装配、事件绑定、视图切换
├── functions/
│   ├── _middleware.ts          # 门禁中间件（会话 / 登录 / 登出 / 限流）
│   ├── proxy.ts                # 音乐 API 代理 + 边缘缓存
│   ├── api/storage.ts          # 收藏持久化（D1 / Hyperdrive 双适配器）
│   └── vendor/postgres/        # 内置 postgres.js Cloudflare 入口
└── server/
    ├── proxy-server.js         # 零依赖本地静态服务 + 同一套代理/门禁逻辑
    └── package.json
```

## 本地存储键

前缀 `solara.h5.`：`playlist`、`favorites`、`currentSong`、`currentIndex`、`playMode`、`quality`、`volume`、`searchSource`、`lastSearch`。

## 许可证

**CC BY-NC-SA 4.0**：禁止商业化，衍生项目须保留本项目地址并以相同协议开源，使用/转载/二次开发须署名原作者与来源。上游曲库与直链由 [GD音乐台](https://music.gdstudio.xyz) 提供，请遵守其使用条款。
