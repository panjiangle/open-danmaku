# Changelog

本项目遵循语义化版本。油猴脚本、后端 `package.json` 与 `/health` 返回的版本保持一致。

## 1.1.0

### 新增
- 脚本每 20 秒增量轮询新弹幕（页面可见且弹幕开启时），后端 `GET /api/danmaku` 新增 `after_id` 增量拉取；新脚本兼容旧后端（自动回退全量合并），新后端兼容旧脚本。
- 管理员接口：`POST /api/admin/danmaku/:id/restore`（恢复弹幕）、`POST /api/admin/unban`（解封）；脚本管理员面板同步增加「恢复 / 解封 / 清除口令」。
- 后端可选环境变量：`IP_HASH_SALT`（IP 哈希盐）、`ALLOWED_VIDEO_PREFIXES`（video_id 命名空间白名单）。
- 脚本 `@updateURL` / `@downloadURL` / `@homepageURL` / `@supportURL`，Tampermonkey 可自动检查更新。
- 后端单元测试（`node:test` + mock D1）、CI、贡献/安全文档与 issue 模板。

### 改进
- 防刷：每小时发送上限（每人 30 条 / 每 IP 60 条）、同视频 10 分钟重复内容拦截；举报按 IP 去重并设每小时上限，同一 IP 刷多个匿名标识无法再瞬间自动隐藏弹幕。
- 脚本适配站内单页导航与播放器替换：自动清理旧界面并重新挂载，不再重复注入监听器。
- 窄屏/移动宽度下发送栏与设置面板响应式布局；开关/模式/颜色等控件补 `aria-pressed` / `aria-label`，`Esc` 关闭弹窗与面板。
- 后端接口地址校验有明确报错（不再静默回退默认地址）；切换后端自动清除管理员口令。
- 同屏弹幕数量上限；屏蔽词解析缓存。
- README 如实说明当前仅支持 hanime1.me，并补齐隐私、共享池规则、自建/升级、API、FAQ 与适配器贡献说明。

### 修复
- 自己刚发送的弹幕会被播放游标再次发射一遍（重复上屏）。

### 部署注意
- 仓库 `backend/wrangler.jsonc` 中的真实 `database_id` 已替换为占位符；现有部署者升级时保留自己本地的 id，不要覆盖。
- 可选运行幂等迁移 `backend/migrations/0001_rate_limit_indexes.sql`（只加索引；未迁移时 1.1.0 后端也能运行）。
- 新设置 `IP_HASH_SALT` 会改变 IP 哈希，已有 IP 封禁将失效，设置前请阅读 README。

## 1.0.0

- 首个版本：hanime1.me（Plyr）适配器、弹幕渲染引擎、发送栏与设置面板、举报与管理员删封。
- Cloudflare Workers + D1 后端：拉取/发送/举报/管理员接口、5 秒冷却、关键词过滤、举报自动隐藏。
