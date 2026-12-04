#!/bin/sh
# claude-web 一键启动（Linux / 通用 shell）
cd "$(dirname "$0")" || exit 1

command -v node >/dev/null 2>&1 || { echo "❌ 找不到 node，请先安装 Node.js 18+：https://nodejs.org"; exit 1; }

[ -d node_modules ] || { echo "首次运行：安装依赖…"; npm install || exit 1; }
[ -d web/dist ]     || { echo "首次运行：构建前端…"; npm run build || exit 1; }

exec node server/index.js --open "$@"
