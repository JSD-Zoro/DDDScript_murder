#!/usr/bin/env bash
# 线上剧本杀引擎 启动脚本（宿主机）
set -euo pipefail
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT="${PORT:-8790}"

NODE_BIN=""
for candidate in "$HOME/.nvm/versions/node/v24.21.0/bin" /home/jsd/.nvm/versions/node/v24.21.0/bin /host/home/jsd/.nvm/versions/node/v24.21.0/bin; do
  if [ -x "$candidate/node" ]; then NODE_BIN="$candidate"; break; fi
done
if [ -z "$NODE_BIN" ]; then
  FOUND="$(ls -1 "$HOME"/.nvm/versions/node/*/bin/node /home/jsd/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -n 1 || true)"
  if [ -n "$FOUND" ]; then NODE_BIN="$(dirname "$FOUND")"; fi
fi
[ -n "$NODE_BIN" ] || { echo "未找到 Node 24（需要 node:sqlite）" >&2; exit 1; }
export PATH="$NODE_BIN:$PATH"

mkdir -p "$APP_DIR/logs" "$APP_DIR/data"
if curl -fsS --max-time 2 "http://127.0.0.1:$PORT/api/packs" >/dev/null 2>&1; then
  echo "服务已在运行，访问 http://127.0.0.1:$PORT/"
  exit 0
fi

if [ -f "$APP_DIR/logs/server.pid" ]; then
  OLD_PID="$(cat "$APP_DIR/logs/server.pid" 2>/dev/null || true)"
  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    echo "服务已在运行：PID $OLD_PID，访问 http://127.0.0.1:$PORT/"
    exit 0
  fi
fi

cd "$APP_DIR"
PORT="$PORT" nohup "$NODE_BIN/node" server.js >> "$APP_DIR/logs/server.log" 2>&1 &
echo $! > "$APP_DIR/logs/server.pid"
sleep 1
if curl -fsS --max-time 3 "http://127.0.0.1:$PORT/api/packs" >/dev/null 2>&1; then
  echo "已启动：http://127.0.0.1:$PORT/"
else
  echo "启动失败，请查看 logs/server.log" >&2
  tail -20 "$APP_DIR/logs/server.log" >&2 || true
  exit 1
fi
