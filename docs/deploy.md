# 部署与运维指南

面向把 Solara 部署到 Cloudflare Pages（或自有服务器）的人。首次部署按顺序做完「准备 → 发布 → 变量 → 验证」四步即可。

## 1. 前置条件

- 仓库根目录本身就是发布产物：静态文件在根，`functions/` 与根同级（`wrangler.toml` 里 `pages_build_output_dir = "."`）。
- Pages 项目无需构建命令、无需安装依赖：`functions/vendor/postgres/` 已内置 `postgres.js` 的 Cloudflare 入口。
- `wrangler.toml` 已声明 `compatibility_flags = ["nodejs_compat"]`（只有 Hyperdrive 适配器需要，D1 与纯本地存储不用）。

> **最容易踩的坑**：只发了静态文件、没带 `functions/`。现象是页面正常但歌单/歌词拿不到、`/proxy` 返回 404。检查方式见第 6 节。

### 请求计量与 `_routes.json`

Workers 免费额度是**每天 10 万次**，且**全账号共享**（Pages Functions 与 Workers 一起算），UTC 0 点重置，超限报 `Error 1027`。详见 Cloudflare 文档 Limits / Pricing。

根中间件 `functions/_middleware.ts` 默认对**所有**请求生效，包括每次页面加载时的 CSS/JS/图标，一次首页大约 17 次 Function 调用。仓库根的 `_routes.json` 已把这些纯静态路径排除，使它们不调用 Function、不计费：

```json
{
  "version": 1,
  "include": ["/*"],
  "exclude": ["/css/*", "/js/*", "/assets/*", "/manifest.json", "/favicon.ico", "/login.html", "/docs/*", "/README.md"]
}
```

- `exclude` 优先级高于 `include`，被排除的路径直接由静态层返回，**也不再经过登录门禁**（这些文件本身不含数据，可接受）；
- `index.html`、`/api/*`、`/proxy`、自定义登录入口仍走 Function，门禁行为不变；
- 改了 `LOGIN_PATH` 不需要改这个文件（登录入口本身仍在 `include` 范围内）；
- 效果：一次页面加载从约 17 次调用降到 1 次，同样的额度可支撑约 8~10 万次加载；
- 之后新增纯静态目录（如 `/img/*`），记得补进 `exclude`。

## 2. 发布

### 方式 A：GitHub 仓库 + 自动部署（推荐）

思路：先把仓库 **Fork 到自己账号**、建好自己的分支，再把 Cloudflare Pages 关联到这份 fork，之后每次 push 自动发布。

1. **Fork**：打开 `https://github.com/JuValka/Solara` → **Fork** → 选自己的账号。上游仓库只读，不 fork 无法推送自己的改动。
2. **建分支**：在 `<你的账号>/Solara` 里从 `main` 拉一个工作分支（如 `deploy`、`my-main`）；也可以直接用 fork 的 `main`。
3. **关联**：Cloudflare Dashboard → Workers & Pages → Create → Pages → **Connect to Git** → 授权 GitHub → 选中 `<你的账号>/Solara` → 生产分支选你在用的那条。
4. **构建设置**：Framework preset `None`；**Build command 留空**；**Build output directory `/`**。仓库根目录即产物，`functions/` 会随同一次部署发布。
5. 保存部署；此后向该分支 push 即自动重新构建（非生产分支的 push 会生成预览 URL）。
6. 自定义域名：项目 → Custom domains → 添加域名，按提示在 DNS 加 CNAME 到 `<project>.pages.dev`。
7. 到项目 → Settings → 变量与绑定，按第 3 节配置。

### 方式 B：命令行

```bash
# 仓库根目录执行
npx wrangler login
npx wrangler pages deploy . --project-name solara --branch main
```

- 首次会创建项目；后续同一命令覆盖发布。
- 想用自定义域名：项目 → Custom domains → 添加域名，按提示在 DNS 里加 CNAME 到 `<project>.pages.dev`。
- 更新后浏览器仍拿到旧脚本时，是边缘/CDN 缓存了静态资源；强刷一次（Ctrl+F5）或等缓存过期即可，`/js/*` 本身没有版本号参数。

## 3. 环境变量与绑定

在 Pages 项目 → Settings → Variables and Secrets 里配置（改完需要重新部署一次才生效）。

| 变量 | 必填 | 默认 | 作用 |
| --- | --- | --- | --- |
| `LOGIN_PASSWORD` | 否 | 空 | 登录密码。**留空 = 公开访问**，不拦截任何请求；设置后全站（含 `/proxy`、`/api/storage`）都要求先登录 |
| `LOGIN_PATH` | 否 | `/login` | 登录入口路径，任意单段路径（`/login`、`/gate`、`/my-secret` …）。改名即等于换入口 |
| `LOGIN_SECRET` | 否 | `solara-auth-v1` | Cookie 签名附加密钥。修改后旧 Cookie 立即失效 |
| `API_BASE_URL` | 否 | `https://music-api.gdstudio.xyz/api.php` | 上游音乐 API 基址，可换成自建接口 |
| `AUTH_KV` | 否 | — | KV 命名空间**绑定名**，用于跨边缘节点持久化登录失败计数与封禁 |
| `DB` | 否 | — | D1 数据库绑定名，用于收藏云同步 |
| `HYPERDRIVE` / `DATABASE_URL` | 否 | — | Hyperdrive 绑定（或直接给 Postgres 连接串），二选一另一种收藏后端 |

绑定方式：

- **D1**：Storage & Databases → D1 → 创建数据库 → 项目 Settings → Functions → D1 绑定，变量名 `DB`。表结构首次访问自动创建。
- **KV（可选）**：KV → 创建命名空间 → 绑定名 `AUTH_KV`。不绑也能用，只是失败计数退化为单节点内存（多节点时计数不共享）。
- **Hyperdrive**：创建 Hyperdrive 配置 → 绑定名 `HYPERDRIVE`；或在变量里给 `DATABASE_URL`。

> 不绑定任何数据库也能正常使用，全部状态落浏览器 `localStorage`。

## 4. 登录门禁行为

开启条件：`LOGIN_PASSWORD` 非空。开启后：

- 未登录访问任意页面 → `302` 到 `LOGIN_PATH?next=<原路径>`；
- 登录页 `POST /api/auth/login`，口令正确返回 `{ ok: true }` 并下发 Cookie；错误返回 `401`；
- Cookie：`solara_auth`，`HttpOnly; SameSite=Lax; Path=/`，https 下带 `Secure`，有效期 30 天；
- 设备标识：首次访问登录页或登录接口时下发 `solara_did`（`HttpOnly; SameSite=Lax; Path=/`，1 年），用于把失败次数绑定到这台设备；
- 防爆破：按「设备（`solara_did`，缺失时退化为 IP）+ 客户端 IP」两个维度统计**连续失败**，连续失败超过 10 次 → 禁止该设备/该 IP 登录 10 分钟（`429` + `Retry-After`）；登录成功即清零，距上次失败超过 1 小时自动重新计数；
- **改密码或改登录入口会自动解封**（限流键由密码与入口派生），忘记入口时在 Dashboard 改变量即可；
- 登出：`GET /api/auth/logout` 清 Cookie 并 `302` 回首页（登录页）；
- 前端 `js/auth.js` 额外调 `GET /api/auth/session` 做一次兜底校验，返回 `{ required, path, authed }`。

## 5. 自有服务器 / Docker

```bash
node server/proxy-server.js      # PORT=8787、API_BASE_URL、LOGIN_* 同名环境变量
```

- 容器里只需要 Node ≥ 18 与仓库目录，无第三方依赖。
- 前面挂 Nginx/Caddy 反代到 `8787`，静态与 `/proxy`、`/api/storage`、`/api/auth/*` 都由同一个进程处理。
- 注意：**http 环境下不发 `Secure` Cookie**（代码按请求协议自动判断）；若反代终止 TLS，请让后端看到 `X-Forwarded-Proto: https` 或直接在内网用 http，避免"登录成功后又被踢回登录页"。

## 6. 部署后验证清单

```bash
# 1) 代理是否在线（正常返回 JSON，含 playlist.tracks）
curl -i "https://<你的域名>/proxy?types=playlist&id=3778678&limit=5&offset=0"

# 2) 门禁状态（未设密码时应为 {"required":false,"authed":true}）
curl -s "https://<你的域名>/api/auth/session"

# 3) 可选数据库（未绑定时 d1Available=false, backend=none）
curl -s "https://<你的域名>/api/storage?status=1"

# 4) 登录（仅开启门禁时）
curl -i -X POST "https://<你的域名>/api/auth/login" -H "Content-Type: application/json" -d '{"password":"<口令>"}'
```

页面侧自检：打开站点 → 点「音乐雷达」能进歌 → 点某首歌歌名能播放 → 歌词逐行高亮。

## 7. 常见故障

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 页面能开，歌单/歌词一直空，`/proxy` 返回 404 | 只发了静态资源，`functions/` 未随发布；或自定义域名指向了纯静态站点 | 用 wrangler 整体发布一次；确认部署详情里 Functions 已列出 |
| `/proxy` 返回 302 到登录页 / HTML | 已开启门禁但请求未带 Cookie | 正常行为；前端已做非 JSON 直接转直连兜底，登录后再用体验最佳 |
| 歌单偶发空、控制台 429 / 1015 | 上游对 Cloudflare 边缘 IP 的突发限流 | 前端会按 `retry_after` 冷却并补拉；可先切音源，或自建 `API_BASE_URL` |
| 部署报 `No such module "node:xxx"` | 未开启 `nodejs_compat` | 确认 `wrangler.toml` 的 `compatibility_flags`，或 Dashboard 里加同名兼容标志 |
| 登录成功后又跳回登录页 | http 下用了 Secure Cookie / 多次重定向丢 Cookie | 见第 5 节的反代说明；确认 `SameSite=Lax` 未被跨站请求破坏 |
| 登录后仍提示口令错误 | `AUTH_KV` 里残留封禁计数 | 改 `LOGIN_PASSWORD` 或 `LOGIN_PATH` 一次即解封 |
| 域名解析不到（NXDOMAIN） | 自定义域名未生效 / DNS 未传播 | 先在 `<project>.pages.dev` 验证功能，再排查 DNS 与 CNAME |
| 改了代码但页面还是旧样式 | 浏览器/边缘缓存了 `/js/*`、`/css/*` | 强刷（Ctrl+F5）或隐私窗口复验 |

## 8. 回滚

Dashboard → Deployments 里选一条历史部署 → **Rollback**。数据侧：D1/Hyperdrive 只有 `favorites_store` 一张键值表，回滚不影响；`localStorage` 始终是客户端兜底。
