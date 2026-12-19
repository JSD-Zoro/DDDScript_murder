#!/usr/bin/env bash
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
"$APP_DIR/start.sh" || true
xdg-open "http://127.0.0.1:8790/" >/dev/null 2>&1 &
