#!/usr/bin/env bash
set -euo pipefail

# Deploy / update Repertoire Studio backend on AsusRobin (WSL2 ColabUbuntu + Windows Scheduled Task)
# Safe for repeat runs: never overwrites an existing chess_improvement.db or .env on AsusRobin.
# Uses compressed SSH stdin streaming directly into WSL2 (avoids Windows OpenSSH SFTP stalls).

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SSH_HOST="${ASUSROBIN_HOST:-asusrobin}"
WSL_DISTRO="${ASUSROBIN_WSL_DISTRO:-ColabUbuntu}"
WSL_DIR="/home/robin/chess-studio"
WIN_DIR='C:\Compute\chess-studio'
TASK_NAME="ComputeNode-ChessStudio-API"

echo "==> Ensuring directories on ${SSH_HOST}..."
ssh "$SSH_HOST" "New-Item -ItemType Directory -Force -Path '${WIN_DIR}','${WIN_DIR}\\logs' | Out-Null; wsl -d ${WSL_DISTRO} -- mkdir -p '${WSL_DIR}' '${WSL_DIR}/bin/stockfish'"

echo "==> Streaming supervisor.mjs and install_task.ps1 to Windows host..."
scp -O -q "$REPO_ROOT/scripts/asusrobin/supervisor.mjs" "${SSH_HOST}:C:/Compute/chess-studio/supervisor.mjs"
scp -O -q "$REPO_ROOT/scripts/asusrobin/install_task.ps1" "${SSH_HOST}:C:/Compute/chess-studio/install_task.ps1"

echo "==> Streaming backend, frontend & openings_data into WSL2 (${WSL_DISTRO})..."
tar -czf - -C "$REPO_ROOT" \
  --exclude='__pycache__' \
  --exclude='*.pyc' \
  backend frontend openings_data start.py scripts/asusrobin/run_backend.sh \
  | ssh "$SSH_HOST" "wsl -d ${WSL_DISTRO} -- bash -lc 'set -e; tar -xzf - -C ${WSL_DIR}; rm -f ${WSL_DIR}/backend/live_play.py ${WSL_DIR}/backend/lichess_auth.py ${WSL_DIR}/frontend/live_play.js; cp ${WSL_DIR}/scripts/asusrobin/run_backend.sh ${WSL_DIR}/run_backend.sh; chmod +x ${WSL_DIR}/run_backend.sh'"

# Sync Stockfish 19 binary if missing on AsusRobin
HAS_SF="$(ssh "$SSH_HOST" "wsl -d ${WSL_DISTRO} -- bash -lc 'test -x ${WSL_DIR}/bin/stockfish/stockfish-linux-x86-64-universal && echo yes || echo no'" | tr -d '\r\n')"
if [[ "$HAS_SF" != "yes" ]] && [[ -x "$REPO_ROOT/bin/stockfish/stockfish-linux-x86-64-universal" ]]; then
  echo "==> Uploading Stockfish 19 binary (first-time setup via legacy SCP)..."
  scp -O "$REPO_ROOT/bin/stockfish/stockfish-linux-x86-64-universal" "${SSH_HOST}:C:/Compute/chess-studio/stockfish-linux-x86-64-universal"
  ssh "$SSH_HOST" "icacls 'C:\Compute\chess-studio\stockfish-linux-x86-64-universal' /grant '*S-1-1-0:(R)' | Out-Null; wsl -d ${WSL_DISTRO} -- bash -lc 'set -e; rm -f ${WSL_DIR}/bin/stockfish/stockfish-linux-x86-64-universal.tmp; cp /mnt/c/Compute/chess-studio/stockfish-linux-x86-64-universal ${WSL_DIR}/bin/stockfish/stockfish-linux-x86-64-universal && chmod +x ${WSL_DIR}/bin/stockfish/stockfish-linux-x86-64-universal'; Remove-Item -Force 'C:\Compute\chess-studio\stockfish-linux-x86-64-universal' -ErrorAction SilentlyContinue"
fi

# Seed SQLite DB only if absent on AsusRobin (never overwrite live server DB!)
HAS_DB="$(ssh "$SSH_HOST" "wsl -d ${WSL_DISTRO} -- bash -lc 'test -s ${WSL_DIR}/chess_improvement.db && echo yes || echo no'" | tr -d '\r\n')"
if [[ "$HAS_DB" != "yes" ]] && [[ -f "$REPO_ROOT/chess_improvement.db" ]]; then
  echo "==> Seeding initial chess_improvement.db..."
  scp -O -q "$REPO_ROOT/chess_improvement.db" "${SSH_HOST}:C:/Compute/chess-studio/chess_improvement.db"
  ssh "$SSH_HOST" "icacls 'C:\Compute\chess-studio\chess_improvement.db' /grant '*S-1-1-0:(R)' | Out-Null; wsl -d ${WSL_DISTRO} -- bash -lc 'set -e; cp /mnt/c/Compute/chess-studio/chess_improvement.db ${WSL_DIR}/chess_improvement.db'; Remove-Item -Force 'C:\Compute\chess-studio\chess_improvement.db' -ErrorAction SilentlyContinue"
fi

# Seed .env only if absent on AsusRobin
HAS_ENV="$(ssh "$SSH_HOST" "wsl -d ${WSL_DISTRO} -- bash -lc 'test -f ${WSL_DIR}/.env && echo yes || echo no'" | tr -d '\r\n')"
if [[ "$HAS_ENV" != "yes" ]] && [[ -f "$REPO_ROOT/.env" ]]; then
  echo "==> Seeding initial .env..."
  scp -O -q "$REPO_ROOT/.env" "${SSH_HOST}:C:/Compute/chess-studio/.env"
  ssh "$SSH_HOST" "icacls 'C:\Compute\chess-studio\.env' /grant '*S-1-1-0:(R)' | Out-Null; wsl -d ${WSL_DISTRO} -- bash -lc 'set -e; cp /mnt/c/Compute/chess-studio/.env ${WSL_DIR}/.env && chmod 600 ${WSL_DIR}/.env'; Remove-Item -Force 'C:\Compute\chess-studio\.env' -ErrorAction SilentlyContinue"
fi

echo "==> Ensuring Python venv & dependencies inside WSL2..."
ssh "$SSH_HOST" "wsl -d ${WSL_DISTRO} -- bash -lc 'set -e; cd ${WSL_DIR}; if [ ! -x .venv/bin/python ]; then python3 -m venv .venv; fi; .venv/bin/python -c import\\ fastapi,uvicorn,chess,requests,pydantic 2>/dev/null || .venv/bin/pip install --quiet --upgrade fastapi uvicorn python-chess requests pydantic'"

echo "==> Configuring Tailscale/LAN firewall & persistent Scheduled Task (${TASK_NAME})..."
ssh "$SSH_HOST" "powershell -NoProfile -ExecutionPolicy Bypass -File C:\Compute\chess-studio\install_task.ps1"

echo "==> Waiting for http://100.71.130.121:38281/api/health ..."
for i in $(seq 1 25); do
  if curl -fsS --max-time 3 http://100.71.130.121:38281/api/health; then
    echo ""
    echo "✓ AsusRobin backend is live and healthy!"
    exit 0
  fi
  sleep 1
done

echo "⚠ Timed out waiting for /api/health — check C:\\Compute\\chess-studio\\logs\\backend.log on AsusRobin." >&2
exit 1
