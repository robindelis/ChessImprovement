#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

export CHESS_HOST="${CHESS_HOST:-127.0.0.1}"
export CHESS_PORT="${CHESS_PORT:-38282}"
export CHESS_SERVER_LABEL="${CHESS_SERVER_LABEL:-asusrobin}"
export CHESS_ALLOWED_HOSTS="${CHESS_ALLOWED_HOSTS:-100.71.130.121,asusrobin,localhost,127.0.0.1}"
export CHESS_ALLOWED_ORIGINS="${CHESS_ALLOWED_ORIGINS:-http://localhost,https://localhost,capacitor://localhost,http://100.71.130.121:38281,http://asusrobin:38281,http://127.0.0.1:38281}"
export CHESS_PUBLIC_BASE_URL="${CHESS_PUBLIC_BASE_URL:-http://100.71.130.121:38281}"

exec "$PWD/.venv/bin/python" start.py --host "$CHESS_HOST" --port "$CHESS_PORT"
