#!/usr/bin/env bash
set -euo pipefail

cd "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if ! command -v node >/dev/null 2>&1; then
  printf '%s\n' '错误：需要 Node.js 18 或更高版本。请先安装：https://nodejs.org/' >&2
  exit 1
fi

node_major="$(node --version | sed 's/^v//' | cut -d. -f1)"
if [ "$node_major" -lt 18 ]; then
  printf '错误：当前 Node.js 版本为 %s，需要 18 或更高版本。\n' "$(node --version)" >&2
  exit 1
fi

printf '%s\n' 'Bili Archive 正在启动：http://127.0.0.1:4317'
printf '%s\n' '按 Ctrl+C 可停止本地服务。'
exec node server.mjs
