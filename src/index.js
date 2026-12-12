import { createServer } from 'node:http';
import { config } from './config.js';
import { initDatabase, pool } from './db.js';
import bot from './bot.js';

let databaseReady = false;
let botReady = false;
let startupStage = 'starting';
let shuttingDown = false;

const port = Number(process.env.PORT || 10000);
const server = createServer((req, res) => {
  if (req.method === 'GET' && (req.url === '/health' || req.url === '/')) {
    // Liveness endpoint: respond immediately so Render can verify the process
    // even while PostgreSQL or Telegram is temporarily unavailable.
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({
      status: 'alive',
      service: 'HoneyBot',
      database: databaseReady ? 'connected' : 'connecting',
      bot: botReady ? 'running' : 'connecting',
      stage: startupStage
    }));
  }

  if (req.method === 'GET' && req.url === '/ready') {
    const ready = databaseReady && botReady;
    res.writeHead(ready ? 200 : 503, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({
      status: ready ? 'ready' : 'not_ready',
      database: databaseReady,
      bot: botReady,
      stage: startupStage
    }));
  }

  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'not_found' }));
});

server.listen(port, '0.0.0.0', () => {
  console.log(`[http] liveness server listening on ${port}`);
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  startupStage = 'shutting_down';
  console.log(`[shutdown] ${signal}`);
  try { bot.stop(signal); } catch {}
  await new Promise((resolve) => server.close(resolve));
  await pool.end().catch(() => {});
  process.exit(0);
}

async function main() {
  while (!shuttingDown && !databaseReady) {
    startupStage = 'database';
    console.log('[startup] Connecting to PostgreSQL...');
    try {
      await initDatabase();
      databaseReady = true;
      console.log('[startup] PostgreSQL is ready.');
    } catch (error) {
      console.error('[startup database error]', error);
      console.log('[startup] Retrying database connection in 10 seconds.');
      await sleep(10_000);
    }
  }

  while (!shuttingDown && !botReady) {
    startupStage = 'telegram';
    console.log('[startup] Connecting to Telegram...');
    try {
      await bot.launch({
        allowedUpdates: [
          'message',
          'my_chat_member',
          'chat_member',
          'callback_query'
        ]
      });
      botReady = true;
      startupStage = 'ready';
      console.log('🍯 HoneyBot is running.');
      console.log(`Project owner configured: ${config.ownerId}`);
    } catch (error) {
      console.error('[startup Telegram error]', error);
      console.log('[startup] Retrying Telegram connection in 10 seconds.');
      await sleep(10_000);
    }
  }
}

main().catch((error) => {
  // Keep the liveness server alive; the full error remains visible in Render logs.
  console.error('[startup fatal]', error);
});

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
