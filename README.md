# 通用无弹幕平台弹幕拓展 (Open Danmaku)

一个开源、免费的轻量级弹幕增强方案：为原本没有弹幕功能的网页视频播放器注入类 B 站风格弹幕层、播放器控制栏开关以及云端共享弹幕收发能力。

## 功能特性

- **原位弹幕开关**：在播放器快进键右侧直接注入「弹」字开关与设置齿轮，风格贴合原播放器。
- **全屏自适应**：普通模式发弹幕条位于播放器下方，全屏时自动停靠在播放器底部控制栏上方。
- **丝滑渲染引擎**：基于 `requestAnimationFrame` 与 `translate3d` 的纯原生渲染引擎，支持滚动 / 顶部 / 底部三种弹幕，自动同步暂停、倍速、拖动进度条与窗口尺寸变化。
- **零注册即装即用**：首次使用自动生成本地匿名标识，免登录即可发送与共享弹幕。
- **基础防刷与风控**：内置 5 秒发送冷却、链接/广告关键词过滤、用户本地屏蔽词、多人举报自动隐藏与管理员删封接口。
- **可扩展站点适配器**：前端通过 `ADAPTERS` 抽象站点识别规则，后续可方便地扩展到更多无弹幕 HTML5 视频站点。

---

## 快速安装（油猴脚本 3 步上手）

1. 在 Chrome / Edge 浏览器安装 **[Tampermonkey（篡改猴）](https://www.tampermonkey.net/)** 扩展。
2. **一键安装（推荐）**：直接点击 👉 **[安装 Open Danmaku 1.0 脚本](https://raw.githubusercontent.com/panjiangle/open-danmaku/main/userscript/open-danmaku.user.js)**，在弹出的篡改猴页面点击 **「安装」** 即可。
   - *手动安装备选*：也可以打开 Tampermonkey 管理面板 → 点击 **「+」新建脚本** → 将 [`userscript/open-danmaku.user.js`](./userscript/open-danmaku.user.js) 的全部代码覆盖粘贴进去并按 **`Ctrl + S`** 保存。
3. 打开支持的视频播放页刷新，即可在快进键右侧看到「弹」字开关，并在播放器下方看到弹幕发送栏。

---

## 自建免费云端后端（Cloudflare Workers + D1）

本仓库 [`backend/`](./backend) 提供完整的 Cloudflare Workers + D1 免费后端实现（每天 10 万次请求额度，起步 0 成本）。

```bash
cd backend
npm install

# 1. 创建 D1 数据库并把返回的 database_id 填入 wrangler.jsonc
npx wrangler d1 create open-danmaku-db

# 2. 初始化数据库表结构
npx wrangler d1 execute open-danmaku-db --remote --file=./schema.sql

# 3. 设置只有你自己知道的管理员口令（切勿写入代码或配置文件）
npx wrangler secret put ADMIN_TOKEN

# 4. 部署上线
npx wrangler deploy
```

部署完成后，在脚本设置面板的「后端接口地址」填入你自己的 `https://xxx.workers.dev` 地址即可切换为私有/自建弹幕池。

---

## 目录结构

```text
open-danmaku/
├── backend/
│   ├── package.json
│   ├── schema.sql          # Cloudflare D1 表结构
│   ├── wrangler.jsonc      # Workers 配置
│   └── src/worker.js       # 弹幕 API 与风控逻辑
├── userscript/
│   └── open-danmaku.user.js # Tampermonkey 油猴脚本 1.0
├── LICENSE                 # MIT License
└── README.md
```

---

## 扩展更多网站

脚本内部通过 `ADAPTERS` 数组匹配站点并定位 `<video>`、控制栏与注入位置。若要适配新的无弹幕站点，只需：

1. 在 `@match` 中补充目标网站匹配规则；
2. 在 `ADAPTERS` 中新增适配器（实现 `match`、`getVideoId`、`findMountTargets`）。

---

## 免责声明

- 本项目仅作为网页界面增强与学习交流辅助工具，**不存储、不代理、不分发任何第三方视频或媒体内容**。
- 共享弹幕内容均由用户自行发布，请遵守所在地区法律法规及目标网站规则。

## License

[MIT](./LICENSE)
