@echo off
setlocal
title Bili Archive

where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js 18 or newer is required.
  echo Download it from https://nodejs.org/ then run this file again.
  pause
  exit /b 1
)

node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 18 ? 0 : 1)"
if errorlevel 1 (
  echo [ERROR] Node.js 18 or newer is required. Current version:
  node --version
  pause
  exit /b 1
)

echo.
echo Starting Bili Archive at http://127.0.0.1:4317
echo Press Ctrl+C in this window to stop the local service.
echo.
call npm.cmd start
