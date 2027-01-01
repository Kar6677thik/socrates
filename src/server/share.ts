// The share listener: shared tests for people without a login, and nothing else. It serves one page (/t/<token>), its
// static assets and a handful of API calls that only ever touch the test named by the token, and only for someone who
// has its name and password (or the key of an attempt started with them). Every other path is 404.
import { Hono, type Context } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { bodyLimit } from 'hono/body-limit';
import { existsSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join, relative } from 'node:path';
import type { DB } from '../core/db.ts';
import { ShareError, SharedRuns } from '../core/share-run.ts';
import { Tries } from '../core/share-access.ts';
import { mimeFor } from '../core/media.ts';
import type { ShareConfig } from './config.ts';
import { DIST, health, keepForever, peer, rateLimiter, securityHeaders, viaHttps } from './common.ts';

/** Per address (generous: a whole class can share one) and per attempt (answers are saved every few seconds). */
export const SHARE_RATES = { burst: 600, perMinute: 1500, enterBurst: 120, enterPerMinute: 60, runBurst: 30, runPerMinute: 60 } as const;
/** Wrong names or passwords: per visitor and test, and for a test as a whole. A right one does not count. */
export const WRONG_TRIES = { visitor: 15, visitorMs: 15 * 60_000, test: 200, testMs: 3600_000 } as const;

const CSP = [
  "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "font-src 'self' data:", "img-src 'self' data: https:", "connect-src 'self'",
  "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
].join('; ');

/** An IPv6 visitor usually has a whole /64 to pick addresses from, so that is what counts as one visitor. */
export function visitorOf(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  const [head, tail] = ip.toLowerCase().split('::');
  const a = head ? head.split(':') : [], b = tail ? tail.split(':') : [];
  const groups = tail === undefined ? a : [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b];
  return groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':') + '::/64';
}

export function shareServer(db: DB, cfg: ShareConfig, tries: { visitor: number; visitorMs: number; test: number; testMs: number } = WRONG_TRIES): Hono {
  const runs = new SharedRuns(db);
  const { origin } = cfg;
  const host = new URL(origin).host.toLowerCase();
  const https = origin.startsWith('https:');
  const trusted = (ip: string) => cfg.trustedProxies.includes(ip);
  const root = new Hono();
  const limits = {
    all: rateLimiter(SHARE_RATES.burst, SHARE_RATES.perMinute),
    enter: rateLimiter(SHARE_RATES.enterBurst, SHARE_RATES.enterPerMinute),
    run: rateLimiter(SHARE_RATES.runBurst, SHARE_RATES.runPerMinute),
  };
  const wrong = { visitor: new Tries(tries.visitor, tries.visitorMs), test: new Tries(tries.test, tries.testMs) };
  /** The visitor's address: Cloudflare's header counts only when the request came through the tunnel. */
  const client = (c: Context) => {
    const ip = peer(c);
    const cf = c.req.header('cf-connecting-ip')?.trim() ?? '';
    return visitorOf(trusted(ip) && isIP(cf) ? cf : ip) || 'unknown';
  };
  const tooMany = (c: Context, wait: number, error = 'Too many requests. Wait a moment and try again.', code = 'busy') => {
    c.header('Retry-After', String(wait));
    return c.json({ error, code }, 429);
  };

  root.use('*', async (c, next) => {
    await next();
    securityHeaders(c);
    c.header('X-Robots-Tag', 'noindex, nofollow, noarchive');
    c.header('Content-Security-Policy', CSP);
    c.header('Cross-Origin-Opener-Policy', 'same-origin');
    c.header('Cross-Origin-Resource-Policy', 'same-origin');
    c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    if (https) c.header('Strict-Transport-Security', 'max-age=31536000');
    if (!c.res.headers.has('Cache-Control')) c.header('Cache-Control', 'no-store');
  });
  health(root, db);
  root.use('*', async (c, next) => {
    if (c.req.header('host')?.toLowerCase() !== host) return c.json({ error: 'Unknown host.' }, 403);
    if (https && !viaHttps(c, trusted)) return c.json({ error: 'HTTPS is required.' }, 403);
    await next();
  });
  if (existsSync(DIST)) {
    const staticRoot = relative(process.cwd(), DIST).replace(/\\/g, '/') || '.';
    root.use('/assets/*', keepForever, serveStatic({ root: staticRoot }));
    root.get('/icon.svg', serveStatic({ root: staticRoot }));
  }
  root.use('*', async (c, next) => {
    const wait = limits.all(client(c));
    if (wait) return tooMany(c, wait);
    await next();
  });

  const api = new Hono();
  api.onError((e, c) => {
    if (e instanceof ShareError) return c.json({ error: e.message, code: e.code }, e.status);
    // Details of anything unexpected stay in the server log.
    console.error('[socrates] shared test:', e);
    return c.json({ error: 'Something went wrong. Try again.', code: 'error' }, 500);
  });
  api.use('*', bodyLimit({ maxSize: 256 * 1024, onError: (c) => c.json({ error: 'That is too much text.', code: 'too_large' }, 413) }));
  api.use('*', async (c, next) => {
    if (c.req.method === 'POST' || c.req.method === 'PUT') {
      if (!(c.req.header('content-type') ?? '').includes('application/json')) return c.json({ error: 'Content-Type must be application/json' }, 415);
      const from = c.req.header('origin');
      const site = c.req.header('sec-fetch-site');
      if ((from !== undefined && from !== origin) || (site !== undefined && site !== 'same-origin')) return c.json({ error: 'Cross-site request refused.' }, 403);
    }
    await next();
  });
  const body = async (c: Context): Promise<any> => {
    const b = await c.req.json().catch(() => null);
    if (b === null || typeof b !== 'object') throw new ShareError(400, 'invalid', 'Send JSON.');
    return b;
  };
  /** The key a browser got when it started; it opens that one attempt. */
  const key = (c: Context) => c.req.header('x-run-key') ?? '';

  /** Calls that take the name and password. Limits come before the (deliberately slow) check, and apply to made-up links too. */
  const enter = async (c: Context, go: (token: string, given: any) => Promise<object>) => {
    const visitor = client(c), token = c.req.param('token')!.slice(0, 64);
    const wait = limits.enter(visitor);
    if (wait) return tooMany(c, wait);
    const given = await body(c);
    const mine = `${visitor} ${token}`;
    const refuse = (s: number) => tooMany(c, s, `Too many wrong tries. Try again in ${s < 90 ? 'a minute' : `${Math.ceil(s / 60)} minutes`}.`, 'locked');
    const own = wrong.visitor.take(mine);
    if (own) return refuse(own);
    const all = wrong.test.take(token);
    if (all) { wrong.visitor.giveBack(mine); return refuse(all); }
    let denied = false;
    try { return c.json(await go(token, given)); }
    catch (e) { denied = e instanceof ShareError && e.code === 'denied'; throw e; }
    finally { if (!denied) { wrong.visitor.giveBack(mine); wrong.test.giveBack(token); } }
  };
  api.post('/:token/open', (c) => enter(c, (token, b) => runs.open(token, b)));
  api.post('/:token/start', (c) => enter(c, (token, b) => runs.start(token, b)));
  api.use('/:token/run/*', async (c, next) => {
    const wait = limits.run(key(c).slice(0, 64));
    if (wait) return tooMany(c, wait);
    await next();
  });
  api.get('/:token/run', (c) => c.json(runs.run(c.req.param('token'), key(c))));
  api.put('/:token/run/answers', async (c) => c.json({ saved: runs.save(c.req.param('token'), key(c), (await body(c)).answers) }));
  api.post('/:token/run/answer', async (c) => { const b = await body(c); return c.json(runs.answer(c.req.param('token'), key(c), b.n, b.answer)); });
  api.post('/:token/run/submit', async (c) => c.json(runs.submit(c.req.param('token'), key(c), (await body(c)).answers)));
  api.get('/:token/media/:key/:file', (c) => {
    const file = c.req.param('file');
    const type = mimeFor(file);
    const data = type && /^[a-f0-9]{32}\.[a-z]+$/.test(file) ? runs.media(c.req.param('token'), c.req.param('key'), file) : null;
    if (!data) return c.json({ error: 'Not found' }, 404);
    return c.body(new Uint8Array(data), 200, { 'Content-Type': type!, 'Cache-Control': 'private, max-age=86400' });
  });
  root.route('/api/shared', api);

  // The same page for every link, real or not: only the right name and password show whether there is a test behind it.
  const page = join(DIST, 'share.html');
  root.get('/t/:token', (c) => (existsSync(page) ? c.html(readFileSync(page, 'utf8')) : c.text('The page is not built. Run `npm run build`.', 503)));
  root.all('*', (c) => c.json({ error: 'Not found' }, 404));
  return root;
}
