#!/usr/bin/env bash
# Winchester Family 一键启动（本地）
cd "$(dirname "$0")"

echo "启动 Winchester Family …（按 Ctrl+C 停止）"
echo "提示：打开网页后，在「设置 → AI 服务商」里直接粘贴 API Key 即可，无需编辑任何文件。"
echo ""
node server/server.js
