#!/bin/bash
# claude-web — macOS 双击启动
# 首次使用先在终端执行一次：chmod +x start.command
cd "$(dirname "$0")" || exit 1

if ! command -v node >/dev/null 2>&1; then
  echo "❌ 找不到 node，请先安装 Node.js 18+：https://nodejs.org"
  read -r -p "按任意键关闭…"
  exit 1
fi

[ -d node_modules ] || { echo "首次运行：安装依赖…"; npm install || { read -r -p "按任意键关闭…"; exit 1; }; }
[ -d web/dist ]     || { echo "首次运行：构建前端…"; npm run build || { read -r -p "按任意键关闭…"; exit 1; }; }

node server/index.js --open "$@"
read -r -p "按任意键关闭窗口…"
