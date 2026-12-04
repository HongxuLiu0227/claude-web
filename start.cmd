@echo off
rem claude-web — Windows 双击启动
chcp 65001 >nul
set "PORT=7788"
cd /d "%~dp0"

where node >nul 2>&1 || (echo ❌ 找不到 node，请先安装 Node.js 18+：https://nodejs.org & pause & exit /b 1)

if not exist node_modules (echo 首次运行：安装依赖… & npm install || (pause & exit /b 1))
if not exist web\dist (echo 首次运行：构建前端… & npm run build || (pause & exit /b 1))

node server\index.js --open %*
pause
