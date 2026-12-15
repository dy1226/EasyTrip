#!/bin/bash
# 本地/容器内启动入口：后端同时托管前端的构建产物。
set -e

cd "$(dirname "$0")/server"

echo "🚀 启动EasyTrip EasyTrip（pi 底座）..."
echo "   绑定的地址: ${HOST:-0.0.0.0}:${PORT:-7860}"

exec npx tsx src/main.ts
