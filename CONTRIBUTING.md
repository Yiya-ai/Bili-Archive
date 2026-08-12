# 贡献指南 / Contributing

## 中文

感谢贡献。提交前请确保改动只涉及公开、合规的采集能力，并且不包含真实账号、Cookie、下载文件或本机路径。

### 本地验证

需要 Node.js 18+；项目没有第三方 npm 依赖。

```bash
npm run verify
```

请为行为变化补充或更新 `test/` 下的测试，并保持该命令全部通过。

### 提交范围

- 不加入绕过访问校验、伪造浏览器指纹、隐藏来源或自动读取浏览器凭据的功能。
- 不提交 `.bili-archive-data/`、Cookie、媒体文件、日志、私人截图或绝对本机路径。
- 使用小而可审阅的提交，并说明行为、风险和验证方式。

### 报告问题

公开 issue 请提供复现步骤、预期行为、实际行为、操作系统和 Node.js 版本。提交前请脱敏 URL、UID、下载路径和所有 Cookie 值。

## English

Thank you for contributing. Before submitting a change, ensure it only concerns public, compliant collection capabilities and contains no real account data, Cookies, downloaded files, or local paths.

### Local verification

Node.js 18+ is required. The project has no third-party npm dependencies.

```bash
npm run verify
```

Add or update tests under `test/` for behavioral changes, and keep this command passing.

### Contribution scope

- Do not add access-control bypasses, browser-fingerprint spoofing, origin concealment, or automatic browser-credential extraction.
- Do not commit `.bili-archive-data/`, Cookies, media files, logs, private screenshots, or absolute local paths.
- Keep commits small and reviewable; describe behavior, risk, and verification.

### Reporting issues

Public issues should include reproduction steps, expected behavior, actual behavior, operating system, and Node.js version. Redact URLs, UIDs, download paths, and all Cookie values before posting.
