$ErrorActionPreference = 'Stop'
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  Write-Host 'Node.js 18 或更新版本是必需的。请先访问 https://nodejs.org/ 安装。' -ForegroundColor Red
  Read-Host '按回车键退出'
  exit 1
}

$major = [int]((& node --version).Trim().TrimStart('v').Split('.')[0])
if ($major -lt 18) {
  Write-Host "当前 Node.js 版本不受支持：$(& node --version)。请升级到 18 或更新版本。" -ForegroundColor Red
  Read-Host '按回车键退出'
  exit 1
}

Write-Host 'Bili Archive 将启动在 http://127.0.0.1:4317' -ForegroundColor Green
Write-Host '按 Ctrl+C 可停止本地服务。' -ForegroundColor DarkGray
& npm.cmd start
