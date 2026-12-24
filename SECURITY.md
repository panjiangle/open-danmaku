# 安全策略

## 报告漏洞

请不要通过公开 issue 报告安全问题。请使用 GitHub 仓库的
[Security Advisories](https://github.com/panjiangle/open-danmaku/security/advisories/new)
私下报告（如该入口不可用，可先开一个不含细节的 issue 请维护者提供私下联系方式）。

报告请尽量包含：受影响的组件（脚本/后端）、版本、复现步骤、影响范围。维护者会尽快确认并在修复发布后致谢（除非你希望匿名）。

## 部署者须知

- `ADMIN_TOKEN` 与 `IP_HASH_SALT` 必须用 `wrangler secret put` 设置，不要写进代码、配置文件或提交到仓库；口令请使用足够长的随机字符串。
- 管理员口令会保存在使用者 Tampermonkey 本地存储中；只在自己信任的后端地址下填写，切换后端时脚本会自动清除。
- 公共后端建议设置 `ALLOWED_VIDEO_PREFIXES` 限制命名空间，并定期通过管理员接口或 D1 控制台审核举报自动隐藏的内容。
- 后端不存原始 IP，只存加盐哈希；但弹幕文本与匿名标识对后端运营者可见，运营公共弹幕池时请遵守当地法律法规。
