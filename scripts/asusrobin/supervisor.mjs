// Windows supervisor for Repertoire Studio backend hosted on AsusRobin.
// 1. Spawns & auto-restarts the WSL2 (ColabUbuntu) FastAPI + Stockfish 19 server on 127.0.0.1:38282.
// 2. Relays TCP traffic on 0.0.0.0:38281 -> 127.0.0.1:38282 (zero-buffering for SSE streams).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const LISTEN_HOST = process.env.CHESS_PROXY_HOST || '0.0.0.0';
const LISTEN_PORT = parseInt(process.env.CHESS_PROXY_PORT || '38281', 10);
const UPSTREAM_HOST = '127.0.0.1';
const UPSTREAM_PORT = parseInt(process.env.CHESS_UPSTREAM_PORT || '38282', 10);
const WSL_DISTRO = process.env.CHESS_WSL_DISTRO || 'ColabUbuntu';
const WSL_WORKDIR = process.env.CHESS_WSL_WORKDIR || '/home/robin/chess-studio';

const LOG_DIR = path.resolve(process.cwd(), 'logs');
fs.mkdirSync(LOG_DIR, { recursive: true });
const LOG_FILE = path.join(LOG_DIR, 'backend.log');

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try {
    fs.appendFileSync(LOG_FILE, line);
  } catch (_) {}
  process.stdout.write(line);
}

let child = null;
let shuttingDown = false;
let backoffMs = 1500;

function startBackend() {
  if (shuttingDown) return;
  log(`Starting WSL backend (${WSL_DISTRO}:${WSL_WORKDIR} -> ${UPSTREAM_HOST}:${UPSTREAM_PORT})`);
  const startedAt = Date.now();

  child = spawn(
    'wsl.exe',
    ['-d', WSL_DISTRO, '--', 'bash', '-lc', `cd '${WSL_WORKDIR}' && exec '${WSL_WORKDIR}/run_backend.sh'`],
    {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    }
  );

  child.stdout.on('data', (chunk) => {
    try { fs.appendFileSync(LOG_FILE, chunk); } catch (_) {}
  });
  child.stderr.on('data', (chunk) => {
    try { fs.appendFileSync(LOG_FILE, chunk); } catch (_) {}
  });

  child.on('exit', (code, signal) => {
    child = null;
    if (shuttingDown) return;
    const livedMs = Date.now() - startedAt;
    if (livedMs > 30_000) backoffMs = 1500;
    log(`WSL backend exited (code=${code}, signal=${signal}). Restarting in ${backoffMs}ms...`);
    setTimeout(startBackend, backoffMs);
    backoffMs = Math.min(backoffMs * 2, 15_000);
  });

  child.on('error', (err) => {
    log(`WSL spawn error: ${err.message}`);
  });
}

const server = net.createServer((clientSocket) => {
  clientSocket.setNoDelay(true);
  const upstream = net.connect({ host: UPSTREAM_HOST, port: UPSTREAM_PORT });
  upstream.setNoDelay(true);

  clientSocket.pipe(upstream);
  upstream.pipe(clientSocket);

  const teardown = () => {
    clientSocket.destroy();
    upstream.destroy();
  };
  clientSocket.on('error', teardown);
  upstream.on('error', teardown);
});

server.on('error', (err) => {
  log(`Proxy listen error: ${err.message}`);
  process.exit(1);
});

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  log(`Repertoire Studio TCP relay listening on ${LISTEN_HOST}:${LISTEN_PORT} -> ${UPSTREAM_HOST}:${UPSTREAM_PORT}`);
  startBackend();
});

function shutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`Shutting down on ${sig}...`);
  server.close();
  if (child) {
    try { child.kill('SIGTERM'); } catch (_) {}
  }
  setTimeout(() => process.exit(0), 1200);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
