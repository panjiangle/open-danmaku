# 贡献指南

感谢你愿意改进 Open Danmaku。提交前请先读 README 的「当前支持的站点」与「已知限制」，避免重复劳动。

## 开发环境

- 油猴脚本：`userscript/open-danmaku.user.js`，改完在 Tampermonkey 中以本地文件/粘贴方式自测（注意不要把测试用的后端地址、口令提交进仓库）。
- 后端：`backend/`，Node.js 20+。
  ```bash
  cd backend
  npm test        # node:test 单元测试（mock D1，无需联网/密钥）
  npm run check   # worker / lib / userscript 语法检查
  npm run dev     # wrangler 本地开发（需要先 npm install）
  ```
- 不引入新的运行时依赖；后端保持零依赖，`wrangler` 仅为 devDependency。

## 提交要求

- **向后兼容**：新脚本必须能连旧后端，新后端必须能服务旧脚本。接口只做增量扩展（新字段/新参数/新端点），不要改已有字段语义。
- **数据库变更**：`schema.sql` 同步更新，并提供 `backend/migrations/` 下的幂等迁移文件；代码应尽量在未迁移的旧库上也能运行（或在 README/CHANGELOG 中明确部署顺序）。
- **不要提交密钥与真实资源 ID**：`ADMIN_TOKEN`、`IP_HASH_SALT`、真实 D1 `database_id` 都不进仓库；`wrangler.jsonc` 保持占位符。
- **版本号**：功能变更同步更新脚本 `@version`、`backend/package.json` 与后端 `/health` 版本（`backend/src/lib.js` 的 `VERSION`），并在 `CHANGELOG.md` 记录。
- 新站点适配器请按 README「贡献新的站点适配器」的接口与自测清单完成；`@match` 尽量收窄到播放页。
- 保持现有代码风格（原生 JS、无构建步骤、中文注释与用户可见文案）。

## Issue 与 PR

- Bug 请用 bug 模板，附浏览器/Tampermonkey 版本、脚本版本、页面地址（可打码视频 id）、控制台报错与复现步骤。
- 安全问题不要开公开 issue，见 [SECURITY.md](./SECURITY.md)。
- PR 说明请写清：改了什么、如何自测、是否涉及数据库迁移或部署顺序、兼容性影响。
