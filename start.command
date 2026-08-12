#!/usr/bin/env bash
# macOS Finder 双击入口；命令行用户可直接执行：bash start.sh
cd "$(cd "$(dirname "$0")" && pwd)"

if ! bash ./start.sh; then
  printf '\n启动失败。按回车键关闭窗口。'
  read -r _
fi
