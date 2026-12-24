# Open Danmaku（通用无弹幕平台弹幕拓展）

一个开源、免费的轻量级弹幕增强方案：为原本没有弹幕功能的网页视频播放器注入类 B 站风格弹幕层、播放器控制栏开关以及云端共享弹幕收发能力。

> **当前支持的站点：仅 [hanime1.me](https://hanime1.me/) 的播放页（`https://hanime1.me/watch*`，Plyr 播放器）。**
> 架构上通过站点适配器（`ADAPTERS`）抽象了站点识别与挂载逻辑，可以扩展到其他无弹幕的 HTML5 视频站点，但目前仓库里只有一个 hanime1 适配器，其他站点装上脚本不会生效。欢迎按文末「贡献新的站点适配器」提交适配。

## 功能特性

- **原位弹幕开关**：在播放器快进键右侧注入弹幕开关与设置齿轮，风格贴合原播放器；发送栏在普通模式位于播放器下方，全屏时停靠在播放器底部控制栏上方并可自动隐藏。
- **渲染引擎**：基于 `requestAnimationFrame` 与 `translate3d` 的原生渲染，支持滚动 / 顶部 / 底部三种弹幕，同步暂停、倍速、拖动进度条与窗口尺寸变化；同屏弹幕数量有上限，避免 DOM 过载。
- **零注册即装即用**：首次使用自动生成本地匿名标识，免登录即可发送与共享弹幕。
- **近实时更新**：播放页每 20 秒（页面可见且弹幕开启时）增量拉取新弹幕，其他人刚发的弹幕不用刷新页面就能看到（需要后端支持 `after_id`，旧后端会自动回退为全量拉取合并）。
- **单页导航适配**：站内切换视频或播放器被替换时，脚本会清理旧界面并重新挂载，不会重复注入。
- **显示设置**：透明度、字号、速度、显示区域、按类型屏蔽、本地屏蔽词；窄屏/移动宽度下发送栏与设置面板会自动换行收纳。
- **基础防刷与风控**：5 秒发送冷却、每小时发送上限、短时间重复内容拦截、链接/广告关键词过滤、举报自动隐藏（同一 IP 只计一次）、管理员删弹幕/恢复/封禁/解封接口。
- **可自建后端**：后端是 Cloudflare Workers + D1，脚本设置里可切换到自己的后端地址，组成私有弹幕池。

## 快速安装（油猴脚本）

1. 在 Chrome / Edge 等浏览器安装 **[Tampermonkey（篡改猴）](https://www.tampermonkey.net/)** 扩展。
2. 点击 👉 **[安装 Open Danmaku 脚本](https://raw.githubusercontent.com/panjiangle/open-danmaku/main/userscript/open-danmaku.user.js)**，在弹出的 Tampermonkey 页面点击「安装」。脚本带 `@updateURL`，之后 Tampermonkey 会按其更新检查周期自动提示新版本。
   - *手动安装备选*：打开 Tampermonkey 管理面板 →「+」新建脚本 → 将 [`userscript/open-danmaku.user.js`](./userscript/open-danmaku.user.js) 全部代码覆盖粘贴并保存（手动安装不会自动更新）。
3. 打开 hanime1.me 的视频播放页并刷新，即可在快进键右侧看到弹幕开关，播放器下方有弹幕发送栏。

## 使用与设置

- **发弹幕**：在发送栏输入文字（最多 60 字），可选滚动/顶部/底部模式与颜色，回车或点「发送」。发送有 5 秒冷却。
- **开关与设置**：播放器控制栏的弹幕图标开关显示，齿轮打开设置面板（显示设置 / 弹幕列表与举报两个页签）；按 `Esc` 或点击面板外可关闭弹窗。
- **举报**：在「弹幕列表 / 举报」页签对单条弹幕点「举报」。同一 IP 对同一条弹幕只计一次；累计 5 个不同 IP 的举报后该弹幕自动隐藏，等待管理员处理。
- **切换后端**：设置面板「后端接口地址」填自己的后端域名（`https://` 开头，只填域名不带路径；本地开发可用 `http://localhost:端口`）。填错会直接提示原因，不会静默切回默认地址。切换到自建域名时，Tampermonkey 首次请求会弹窗询问是否允许连接该域名，确认是自己的后端后再允许。**切换后端地址会自动清除已保存的管理员口令**，避免口令被带到其他服务器。
- **管理员面板**：在列表页签展开「管理员审核面板」，填入后端设置的 `ADMIN_TOKEN` 后可加载当前视频全部弹幕（含已隐藏），并进行删除、恢复、封禁、解封。口令保存在 Tampermonkey 本地存储中，只应在你信任的后端下填写，不用时点「清除口令」。

## 共享弹幕池规则（默认后端）

默认后端是一个所有安装者共享的公共弹幕池，发言即对所有人可见。请遵守：

- 不发广告、引流、网址/域名、联系方式（后端会自动拦截含链接、域名和常见引流词的内容）；
- 不刷屏：5 秒冷却、每人每小时最多 30 条（同一 IP 每小时最多 60 条）、同一视频 10 分钟内不能重复发送相同内容；
- 不发违法、侵权、骚扰他人的内容。违规弹幕可被举报自动隐藏，管理员可删除弹幕并封禁发送者（匿名标识与 IP 哈希）；
- 自建后端可按自己的规则运营，上述限额为代码默认值，见后端源码常量。

## 隐私与数据

- **本地数据**：匿名用户标识（随机生成）、显示设置、屏蔽词、后端地址，以及你主动填写的管理员口令，都保存在 Tampermonkey 本地存储中，不随脚本卸载之外的途径上传。匿名标识会随发弹幕/举报请求发送给后端，用于限流与封禁。
- **后端存储**（默认后端或自建后端，结构相同）：弹幕的视频标识、时间点、文本、颜色、模式、匿名用户标识、**IP 的加盐哈希**（不存原始 IP）、发送时间、状态与举报数；举报记录（被举报弹幕、举报者匿名标识、理由、时间），以及用于举报防刷的「IP 哈希 + 弹幕」账本（保留约一天后清理）；封禁记录（匿名标识或 IP 哈希）；限流记录。
- **保留与审核**：代码本身不会自动删除弹幕；被隐藏/删除（软删）的弹幕仍保留在数据库中供管理员审核，硬删除需管理员操作。后端运营者（默认后端为本项目维护者，自建为你自己）可通过管理员接口查看上述数据。Cloudflare 作为基础设施提供商会处理请求日志。
- 本项目**不存储、不代理、不分发任何第三方视频或媒体内容**，与 hanime1.me 无隶属关系。

## 自建后端（Cloudflare Workers + D1）

[`backend/`](./backend) 提供完整后端实现。Cloudflare 免费额度通常足够个人/小规模使用（具体额度以 Cloudflare 官方说明为准）。

```bash
cd backend
npm install

# 1. 创建 D1 数据库，把返回的 database_id 填入 wrangler.jsonc
#    （仓库里是占位符 REPLACE_WITH_YOUR_D1_DATABASE_ID，必须替换）
npx wrangler d1 create open-danmaku-db

# 2. 初始化数据库表结构
npx wrangler d1 execute open-danmaku-db --remote --file=./schema.sql

# 3. 设置管理员口令（切勿写入代码或配置文件）
npx wrangler secret put ADMIN_TOKEN

# 4.（可选）设置 IP 哈希盐，见下方环境变量说明
npx wrangler secret put IP_HASH_SALT

# 5. 部署
npx wrangler deploy
```

部署完成后，在脚本设置面板的「后端接口地址」填入你的 `https://xxx.workers.dev`（或绑定的自定义域名）即可。

### 环境变量

| 变量 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `ADMIN_TOKEN` | secret | 是（用管理员接口时） | 管理员口令，请求头 `X-Admin-Token` 校验 |
| `IP_HASH_SALT` | secret | 否 | IP 哈希的盐。不设置时使用历史默认盐（与 1.0.0 的哈希兼容，已有 IP 封禁继续有效）。**一旦修改，所有 IP 哈希都会变化，已有 IP 封禁与按 IP 的限流/举报去重记录将不再匹配**，请在首次部署时就决定好 |
| `ALLOWED_VIDEO_PREFIXES` | var | 否 | 允许的 `video_id` 命名空间白名单，逗号分隔，如 `hanime1`。为空/不设置表示全部允许（通用自建）；公共后端建议设置，防止被当作任意站点的免费弹幕存储滥用。在 `wrangler.jsonc` 的 `vars` 中配置 |

### 从旧版本升级后端

1. **不要覆盖你本地 `wrangler.jsonc` 里的 `database_id`**（仓库里现在是占位符）。
2. 运行增量迁移（幂等，可重复执行；只加索引，1.1.0 代码在未迁移时也能运行，只是查询更慢，建议部署前或部署后立即执行）：
   ```bash
   npx wrangler d1 execute open-danmaku-db --remote --file=./migrations/0001_rate_limit_indexes.sql
   ```
3. 按需设置 `IP_HASH_SALT` / `ALLOWED_VIDEO_PREFIXES`（注意上方盐变更的影响；从未设置过盐的现有部署若现在设置，旧 IP 封禁会失效）。
4. `npx wrangler deploy`。新后端兼容旧版（1.0.0）脚本，旧后端也兼容新脚本（增量拉取会自动回退）。

本地开发：`npm run dev`（wrangler dev），脚本后端地址填 `http://localhost:8787`（以 wrangler 输出端口为准）。

## API 参考

所有接口返回 JSON，`ok: false` 时带 `error` 说明。跨域已开放（`Access-Control-Allow-Origin: *`），管理员接口靠口令保护。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/health` | 健康检查，返回服务名与版本 |
| GET | `/api/danmaku?video_id=<id>&limit=2000` | 拉取弹幕（按播放时间排序，`limit` 上限 2000）。响应含 `next_after_id` 增量游标 |
| GET | `/api/danmaku?video_id=<id>&after_id=<id>&limit=500` | 增量拉取 id 大于 `after_id` 的新弹幕（按 id 排序），响应含 `has_more` |
| POST | `/api/danmaku` | 发弹幕。Body：`{video_id, time, text, color, mode, user_id}`。`mode` 0=滚动 1=顶部 2=底部；`text` 1–60 字 |
| POST | `/api/report` | 举报。Body：`{danmaku_id, reporter_id, reason}`。同一 IP 对同一弹幕只计一次 |
| GET | `/api/admin/danmaku?video_id=<id>` | 管理员：列出该视频最近 200 条弹幕（含已隐藏与发送者信息） |
| DELETE | `/api/admin/danmaku/:id` | 管理员：隐藏弹幕；加 `?hard=1` 为物理删除 |
| POST | `/api/admin/danmaku/:id/restore` | 管理员：恢复被隐藏/删除（软删）的弹幕，并清零举报计数 |
| POST | `/api/admin/ban` | 管理员：封禁。Body 三选一：`{danmaku_id}` / `{user_id}` / `{ip_hash}`，可带 `reason`；同时隐藏其已有弹幕 |
| POST | `/api/admin/unban` | 管理员：解除封禁，Body 同上。封禁时隐藏的弹幕不会自动恢复，需逐条 restore |

`video_id` 格式为 `<命名空间>:<视频标识>`，如 `hanime1:abc123`。管理员接口需请求头 `X-Admin-Token: <ADMIN_TOKEN>`。

## 常见问题 / 故障排查

- **装了脚本但播放页没有弹幕开关**：确认打开的是 hanime1.me 的 `/watch` 播放页（其他站点暂不支持）；刷新页面；确认 Tampermonkey 中脚本已启用；站点改版导致播放器 DOM 变化时可能挂载失败，欢迎提 issue 并附页面结构信息。
- **发送栏显示「弹幕离线」**：后端不可达或地址填错。检查设置里的后端地址；自建后端先访问 `https://你的域名/health` 确认返回 `ok: true`；切换到自建域名时注意 Tampermonkey 的域名连接授权弹窗是否被拒绝（可在 Tampermonkey 脚本设置里查看/重置 `@connect` 授权）。
- **发弹幕被拒**：看发送栏右侧提示。常见原因：5 秒冷却、每小时上限、10 分钟内重复内容、内容含链接/引流词、超过 60 字、被管理员封禁。
- **弹幕数量对不上 / 老弹幕看不到**：单次拉取上限 2000 条（按播放时间取最早的 2000 条），超长热门视频的后期弹幕可能拉不到，见「已知限制」。
- **管理员面板加载失败**：确认口令与后端 `ADMIN_TOKEN` 一致、后端地址指向你自己的后端（默认公共后端的口令只有维护者知道，普通用户无需填写）。
- **更新脚本后设置丢了**：设置存在 Tampermonkey 本地存储，正常更新不会丢；手动重装/删除脚本会清空。

## 已知限制

- 目前只有一个站点适配器（hanime1.me / Plyr），站点改版可能导致挂载失效。
- 拉取上限 2000 条/视频（最早优先），增量轮询只能补新弹幕，不能补超出上限的存量。
- 匿名体系防刷能力有限：限流基于匿名标识与 IP 哈希，无法完全阻止有意滥用；公共池依赖举报与管理员审核。
- 举报自动隐藏阈值（5 个不同 IP）与限流数值是代码常量，暂不支持通过环境变量调整。
- 管理员界面为基础列表（最近 200 条），无分页与搜索；复杂审核建议直接查 D1。
- 弹幕列表页签最多渲染 300 条，避免页面卡顿。

## 贡献新的站点适配器

脚本通过 `ADAPTERS` 数组抽象站点差异。新增站点需要：

1. 在脚本头部 `@match` 增加目标站点的播放页匹配规则（尽量收窄到播放页路径）。
2. 在 `ADAPTERS` 中新增适配器，实现三个方法：
   - `match(location)`：判断当前页面是否属于该站点播放页；
   - `getVideoId(location)`：返回 `<命名空间>:<视频标识>`（命名空间小写字母/数字/下划线/连字符，2–32 字符），无法确定时返回 `null`；
   - `findMountTargets()`：返回 `{ video, overlayHost, playerRoot, controlsBar, insertAfterBtn }`，找不到播放器时返回 `null`（脚本会持续监听 DOM，播放器出现后自动挂载；站内切视频/换播放器会自动清理重挂）。
3. 若使用默认公共后端，注意维护者可能通过 `ALLOWED_VIDEO_PREFIXES` 限制命名空间，新命名空间需先在 issue 中沟通；自建后端可自行放行。
4. 自测清单：普通/全屏模式发送栏位置、开关与设置面板、发弹幕与轮询更新、站内切换视频不重复注入、窄屏布局、控制台无报错。

提交代码前请阅读 [CONTRIBUTING.md](./CONTRIBUTING.md)。安全问题请按 [SECURITY.md](./SECURITY.md) 私下报告，不要开公开 issue。

## 目录结构

```text
open-danmaku/
├── backend/
│   ├── package.json
│   ├── schema.sql              # D1 表结构（新部署用）
│   ├── migrations/             # 增量迁移（幂等）
│   ├── wrangler.jsonc          # Workers 配置（database_id 为占位符）
│   ├── src/worker.js           # API 路由与处理逻辑
│   ├── src/lib.js              # 纯函数（校验/限流常量/哈希），可单测
│   └── test/                   # node:test 测试（mock D1）
├── userscript/
│   └── open-danmaku.user.js    # Tampermonkey 脚本
├── CHANGELOG.md
├── CONTRIBUTING.md
├── SECURITY.md
├── LICENSE                     # MIT License
└── README.md
```

## 免责声明

- 本项目仅作为网页界面增强与学习交流工具，不存储、不代理、不分发任何第三方视频或媒体内容，与所适配站点无隶属或合作关系。
- 共享弹幕内容均由用户自行发布，请遵守所在地区法律法规及目标网站规则；后端运营者应对其弹幕池内容负责审核与处置。

## License

[MIT](./LICENSE)
