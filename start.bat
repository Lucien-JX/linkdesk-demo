@echo off
chcp 65001 >nul
setlocal
set PATH=D:\tools\node24;%PATH%
cd /d "%~dp0"
echo LinkDesk clean-room demo
echo   visitor : http://127.0.0.1:8787
echo   agent   : http://127.0.0.1:8787/agent.html   (demo PIN 1001)
echo   admin   : http://127.0.0.1:8787/admin.html   (demo PIN 9000)
echo.
node server.mjs
