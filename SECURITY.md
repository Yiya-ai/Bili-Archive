# 安全与隐私 / Security and Privacy

## 中文

### 支持范围

当前仅维护主分支上的最新版本。

### 报告漏洞

请不要在公开 issue 中披露 Cookie、访问令牌、真实下载路径、账号资料或可直接复现的敏感请求。通过仓库维护者提供的私密联系方式报告漏洞；若尚未配置联系方式，请先创建不含敏感细节的公开 issue 请求私下沟通。

### 隐私设计

- 服务只监听 `127.0.0.1`。
- 扫描 Cookie 只用于当前请求，不写入磁盘。
- Cookies 文件内容和文件路径均不会持久化。
- `.bili-archive-data/`、Cookie 文件和下载内容均被 `.gitignore` 排除。

发布前请运行 README 中的敏感信息检查命令，并检查 `git status --ignored` 的输出。

## English

### Supported versions

Only the latest version on the main branch is currently maintained.

### Reporting a vulnerability

Do not disclose Cookies, access tokens, real download paths, account details, or sensitive reproducible requests in a public issue. Report vulnerabilities through a private contact method supplied by the repository maintainer. If no contact method has been configured, create a public issue without sensitive details to request a private channel.

### Privacy design

- The service listens only on `127.0.0.1`.
- Scan Cookies are used only for the current request and are never written to disk.
- Neither Cookies-file contents nor their paths are persisted.
- `.bili-archive-data/`, Cookie files, and downloaded content are excluded by `.gitignore`.

Before publishing, run the sensitive-data checks in the README and inspect the output of `git status --ignored`.
