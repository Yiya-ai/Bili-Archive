# Bili Archive

[中文](#中文) · [English](#english)

## 中文

### 简介

一个仅在本机运行的 B 站公开主页内容归档工具。输入创作者 UID 后，可扫描公开可访问的动态图片、专栏/图文正文图片、投稿视频和外链，并在缩略图界面中筛选、勾选和按类型批量下载。

### 快速开始（Windows / macOS / Linux）

需要 Node.js 18 或更新版本。项目没有第三方 npm 依赖；克隆或解压后无需执行 `npm install`。

```powershell
git clone <你的仓库地址>
cd bili-archive
.\start.bat
```

- Windows PowerShell：`.\start.ps1`
- macOS / Linux：`bash start.sh`
- macOS 双击启动（首次授权后）：`chmod +x start.command && open start.command`
- 所有系统：`npm start`

启动后打开 [http://127.0.0.1:4317](http://127.0.0.1:4317)。服务只监听本机；按 `Ctrl+C` 可停止。

### 下载与任务

- 动态图片保存到 `images/`；专栏/图文图片保存到 `article-images/`；评论图片保存到 `comment-images/`。
- 外链保存成 `links/*.url` 快捷方式，不会抓取外站网页内容。
- 视频保存到 `videos/`，由本机 [`yt-dlp`](https://github.com/yt-dlp/yt-dlp) 下载。受限视频可由用户提供其合法导出的 Netscape 格式 `cookies.txt` 文件路径。
- 支持采集历史、日期范围、从上次成功结束时间增量采集、暂停/恢复和失败项重试。

### 合规、稳定性与隐私

- 仅归档你有权保存的公开资源，并遵守 B 站、原作者的服务条款、版权规则和访问频率限制。
- 扫描需要用户当前提供的完整 Cookie；它只用于本次请求，不写入磁盘、不自动读取浏览器数据。工具不会绕过登录、付费、地区、版权或访问校验。
- 请求节奏可选低（7–10 秒）、中（4–6 秒，默认）和高（1–3 秒）；自定义并行默认关闭，最多 3 个请求。遇到访问校验会停止而非规避。
- 服务只监听 `127.0.0.1`。扫描 Cookie 与 Cookies 文件路径不会持久化；运行数据、下载内容和 Cookie 文件均由 `.gitignore` 排除。

### 发布到 GitHub 前

不要提交 `.bili-archive-data/`、`cookies.txt`、下载目录、日志、私人截图、真实 UID、绝对本机路径或任何真实 Cookie。推送前可运行 `git status --ignored`，并使用 `git grep` 检查会话字段。

首次发布：`git init` → `git add .` → `git commit -m "Initial public release"` → `git branch -M main` → `git remote add origin https://github.com/<你的账号>/<仓库名>.git` → `git push -u origin main`。

系统设计见 [SYSTEM_FUNCTIONS_AND_LOGIC.md](SYSTEM_FUNCTIONS_AND_LOGIC.md)，实现计划见 [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md)，贡献与安全说明见 [CONTRIBUTING.md](CONTRIBUTING.md)、[SECURITY.md](SECURITY.md) 和 [LICENSE](LICENSE)。

## English

### Overview

A local-only archiver for publicly accessible Bilibili creator-page content. Enter a creator UID to scan public dynamic-post images, article/opus images, submitted videos, and external links; then filter, preview, select, and batch-download them from the thumbnail interface.

### Quick start (Windows / macOS / Linux)

Node.js 18 or later is required. This project has no third-party npm dependencies, so `npm install` is not required after cloning or extracting it.

```powershell
git clone <your-repository-url>
cd bili-archive
.\start.bat
```

- Windows PowerShell: `.\start.ps1`
- macOS / Linux: `bash start.sh`
- macOS double-click launcher (after first authorization): `chmod +x start.command && open start.command`
- Any platform: `npm start`

Open [http://127.0.0.1:4317](http://127.0.0.1:4317) after startup. The service listens on the local machine only; press `Ctrl+C` to stop it.

### Downloads and tasks

- Dynamic images are saved to `images/`; article/opus images to `article-images/`; comment images to `comment-images/`.
- External links are saved as `links/*.url` shortcuts; this tool does not crawl third-party pages.
- Videos are saved to `videos/` through local [`yt-dlp`](https://github.com/yt-dlp/yt-dlp). For access-restricted videos, users may provide the path to their own lawfully exported Netscape-format `cookies.txt` file.
- Collection history, date ranges, incremental collection from the last successful finish time, pause/resume, and failed-item retries are supported.

### Compliance, reliability, and privacy

- Archive only public resources you are entitled to retain, and comply with Bilibili's and creators' terms, copyright rules, and rate limits.
- Scanning requires a complete Cookie supplied for the current request. It is never written to disk and the app never reads browser data automatically. The tool does not bypass login, payment, regional, copyright, or access controls.
- Low, medium, and high request intervals are 7–10 s, 4–6 s (default), and 1–3 s. Custom concurrency is disabled by default and limited to three requests. Access challenges stop the request flow rather than being circumvented.
- The service listens only on `127.0.0.1`. Scan Cookies and Cookies-file paths are not persisted; runtime data, downloaded content, and Cookie files are excluded through `.gitignore`.

### Before publishing to GitHub

Do not commit `.bili-archive-data/`, `cookies.txt`, download directories, logs, private screenshots, real UIDs, absolute local paths, or any real Cookie. Before pushing, run `git status --ignored` and use `git grep` to check session fields.

For the first public release: `git init` → `git add .` → `git commit -m "Initial public release"` → `git branch -M main` → `git remote add origin https://github.com/<your-account>/<repository>.git` → `git push -u origin main`.

See [SYSTEM_FUNCTIONS_AND_LOGIC.md](SYSTEM_FUNCTIONS_AND_LOGIC.md) for system behavior, [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md) for the implementation plan, and [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), and [LICENSE](LICENSE) for contribution, security, and license information.
