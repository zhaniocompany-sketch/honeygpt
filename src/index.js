import { createServer } from 'node:http';
import { config } from './config.js';
import { initDatabase, pool } from './db.js';
import bot from './bot.js';

let ready = false;
let shuttingDown = false;

const port = Number(process.env.PORT || 10000);
const server = createServer(async (req, res) => {
  if (req.method === 'GET' && (req.url === '/health' || req.url === '/')) {
    if (!ready) {
      res.writeHead(503, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ status: 'starting' }));
    }
    try {
      await pool.query('SELECT 1');
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ status: 'ok', service: 'HoneyBot' }));
    } catch {
      res.writeHead(503, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ status: 'database_unavailable' }));
    }
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'not_found' }));
});

// Render Web Services must listen on 0.0.0.0 and PORT.
server.listen(port, '0.0.0.0', () => {
  console.log(`[http] health server listening on ${port}`);
});

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  ready = false;
  console.log(`[shutdown] ${signal}`);
  try { bot.stop(signal); } catch {}
  await new Promise((resolve) => server.close(resolve));
  await pool.end();
  process.exit(0);
}

async function main() {
  await initDatabase();
  await bot.launch({
    allowedUpdates: [
      'message',
      'my_chat_member',
      'chat_member',
      'callback_query'
    ]
  });
  ready = true;
  console.log('🍯 HoneyBot is running.');
  console.log(`Project owner configured: ${config.ownerId}`);
}

main().catch(async (error) => {
  console.error('[startup fatal]', error);
  ready = false;
  server.close();
  await pool.end().catch(() => {});
  process.exit(1);
});

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
