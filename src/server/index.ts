import { serve } from '@hono/node-server';
import { App } from '../core/app.ts';
import { backupIfDue } from '../core/db.ts';
import { backupShareDb } from '../core/share-db.ts';
import { loadConfig } from './config.ts';
import { Owner } from './owner.ts';
import { tokenVerifier } from './oauth.ts';
import { createServers } from './http.ts';
import { RewardSender, loadSigningKeyFile } from './rewards-sender.ts';

// Fail fast on bad configuration: a deployed instance must never start half-secured.
const cfg = loadConfig();
const owner = cfg.credentialFile && cfg.totpFile ? Owner.fromFiles(cfg.credentialFile, cfg.totpFile) : null;
const verifyToken = cfg.oauth ? tokenVerifier(cfg.oauth) : null;

const app = new App();
const { ui, mcp } = createServers(app, cfg, { owner, verifyToken });

const runBackup = () => {
  try {
    backupIfDue(app.db, app.dbPath);
  } catch (e: any) {
    console.error(`[socrates] Backup failed: ${e.message}`);
  }
  try {
    if (cfg.shareOrigin) backupShareDb(app.shares.sdb, app.shares.path, app.dbPath);
  } catch (e: any) {
    console.error(`[socrates] Backup of the shared tests failed: ${e.message}`);
  }
};
setTimeout(runBackup, 60_000).unref();
setInterval(runBackup, 3600_000).unref();
// Study reward events for Hey Ann: computed into the outbox, then signed and sent when SOCRATES_REWARDS_URL is set.
const rewardsKey = cfg.rewardsUrl ? await loadSigningKeyFile(cfg.rewardsKeyFile!) : null;
const sender = cfg.rewardsUrl && rewardsKey ? new RewardSender({ db: app.db, url: cfg.rewardsUrl, key: rewardsKey }) : null;
if (sender) {
  sender.start();
  console.log(`Rewards   sending to Hey Ann (${sender.pending()} waiting; signing key kid ${rewardsKey!.kid})`);
}
const runRewards = () => {
  try {
    const r = app.rewards.tick();
    if (r.study || r.mastery) sender?.poke();
  } catch (e: any) {
    console.error(`[socrates] Reward computation failed: ${e.message}`);
  }
};
setTimeout(runRewards, 90_000).unref();
setInterval(runRewards, 5 * 60_000).unref();
// Embed any questions that don't have a vector yet (first run, offline adds, edits).
setTimeout(() => app.backfillEmbeddings(), 1500).unref();

const servers = [
  serve({ fetch: ui.fetch, port: cfg.port, hostname: cfg.host }, () => {
    console.log(`Socrates  ${cfg.publicOrigin ?? `http://localhost:${cfg.port}`}  (listening on ${cfg.host}:${cfg.port})`);
    if (owner) console.log('Login     password + authenticator code');
    if (!cfg.deployed && !cfg.oauth) console.log(`MCP HTTP  http://localhost:${cfg.port}/mcp  (bearer token: Settings > Connect)`);
  }),
];
if (mcp && cfg.mcpPort) {
  servers.push(serve({ fetch: mcp.fetch, port: cfg.mcpPort, hostname: cfg.host }, () => {
    console.log(`MCP       ${cfg.oauth!.resource}  (Orbit Identity OAuth; listening on ${cfg.host}:${cfg.mcpPort})`);
  }));
}

if (cfg.shareOrigin) {
  // Makes the file the public process waits for.
  try { app.shares.runs; console.log(`Shared    ${cfg.shareOrigin}/t/…  (served by its own process: npm run share)`); }
  catch (e: any) { console.error(`[socrates] Shared tests are not available: ${e.message}`); }
}

// Kubernetes stops the pod with SIGTERM: stop accepting requests, then close SQLite cleanly.
let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  sender?.stop();
  let open = servers.length;
  const done = () => {
    try { app.shares.close(); } catch {}
    try { app.db.close(); } catch {}
    process.exit(0);
  };
  for (const s of servers) s.close(() => { if (--open === 0) done(); });
  setTimeout(done, 8000).unref();
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
