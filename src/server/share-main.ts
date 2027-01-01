// The public process: shared tests for people without a login. It is the only part of Socrates the internet can reach,
// so it runs apart from the owner's server, in a container that holds nothing but the shared tests (docs/DEPLOY.md).
// It never opens the library, and must not be given any of its secrets.
import { serve } from '@hono/node-server';
import { openShareDb, shareDbPath } from '../core/share-db.ts';
import { checkConfined, loadShareConfig } from './config.ts';
import { shareServer } from './share.ts';

const cfg = loadShareConfig();
checkConfined(cfg);
const db = openShareDb(shareDbPath(), { taker: true });

const server = serve({
  fetch: shareServer(db, cfg).fetch, port: cfg.port, hostname: cfg.host,
  serverOptions: { maxHeaderSize: 16 * 1024, headersTimeout: 10_000, requestTimeout: 30_000 },
}, () => console.log(`Shared    ${cfg.origin}/t/…  (shared tests only; listening on ${cfg.host}:${cfg.port})`));
(server as import('node:http').Server).maxConnections = 1000;

let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  const done = () => { try { db.close(); } catch {} process.exit(0); };
  server.close(done);
  setTimeout(done, 5000).unref();
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
