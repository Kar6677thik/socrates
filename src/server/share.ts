// The share listener: shared tests for people without a login, and nothing else. It serves one page (/t/<token>), its
// static assets and a handful of API calls that only ever touch the test named by the token. No cookie or login is
// accepted here, and every other path is 404, so publishing this port can never expose the library.
import { Hono, type Context } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { bodyLimit } from 'hono/body-limit';
import { existsSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join, relative } from 'node:path';
import type { App } from '../core/app.ts';
import { ShareError } from '../core/share.ts';
import { mediaDir, mimeFor } from '../core/media.ts';
import type { Config } from './config.ts';
import { DIST, health, hostAllowed, peer, rateLimiter, securityHeaders, viaHttps } from './http.ts';

/** Per address (generous: a whole class can share one) and per attempt (answers are saved every few seconds). */
export const SHARE_RATES = { burst: 600, perMinute: 1500, startBurst: 150, startPerMinute: 60, runBurst: 30, runPerMinute: 60 } as const;

const CSP = [
  "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "font-src 'self' data:", "img-src 'self' data: https:", "connect-src 'self'",
  "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
].join('; ');

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function shareServer(app: App, cfg: Config): Hono {
  const origin = cfg.shareOrigin!;
  const https = origin.startsWith('https:');
  const trusted = (ip: string) => cfg.trustedProxies.includes(ip);
  const root = new Hono();
  const limits = {
    all: rateLimiter(SHARE_RATES.burst, SHARE_RATES.perMinute),
    start: rateLimiter(SHARE_RATES.startBurst, SHARE_RATES.startPerMinute),
    run: rateLimiter(SHARE_RATES.runBurst, SHARE_RATES.runPerMinute),
  };
  /** The visitor's address: Cloudflare's header counts only when the request came through the tunnel. */
  const client = (c: Context) => {
    const ip = peer(c);
    const cf = c.req.header('cf-connecting-ip')?.trim() ?? '';
    return trusted(ip) && isIP(cf) ? cf : ip || 'unknown';
  };
  const tooMany = (c: Context, wait: number) => {
    c.header('Retry-After', String(wait));
    return c.json({ error: 'Too many requests. Wait a moment and try again.', code: 'busy' }, 429);
  };

  root.use('*', async (c, next) => {
    await next();
    securityHeaders(c);
    c.header('X-Robots-Tag', 'noindex, nofollow, noarchive');
    c.header('Content-Security-Policy', CSP);
    if (!c.res.headers.has('Cache-Control')) c.header('Cache-Control', 'no-store');
  });
  health(root, app);
  root.use('*', async (c, next) => {
    if (!hostAllowed(c.req.header('host'), [new URL(origin).host])) return c.json({ error: 'Unknown host.' }, 403);
    if (https && !viaHttps(c, trusted)) return c.json({ error: 'HTTPS is required.' }, 403);
    await next();
  });
  if (existsSync(DIST)) {
    const staticRoot = relative(process.cwd(), DIST).replace(/\\/g, '/') || '.';
    root.use('/assets/*', serveStatic({ root: staticRoot, onFound: (_p, c) => { c.header('Cache-Control', 'public, max-age=31536000, immutable'); } }));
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

  api.get('/:token', (c) => c.json(app.shares.info(c.req.param('token'))));
  api.post('/:token/start', async (c) => {
    const wait = limits.start(client(c));
    if (wait) return tooMany(c, wait);
    return c.json(app.shares.start(c.req.param('token'), await body(c)));
  });
  api.use('/:token/run/*', async (c, next) => {
    const wait = limits.run(key(c).slice(0, 64));
    if (wait) return tooMany(c, wait);
    await next();
  });
  api.get('/:token/run', (c) => c.json(app.shares.run(c.req.param('token'), key(c))));
  api.put('/:token/run/answers', async (c) => c.json({ saved: app.shares.save(c.req.param('token'), key(c), (await body(c)).answers) }));
  api.post('/:token/run/submit', async (c) => c.json(app.shares.submit(c.req.param('token'), key(c), (await body(c)).answers)));
  api.get('/:token/media/:file', (c) => {
    const file = c.req.param('file');
    const type = mimeFor(file);
    const path = join(mediaDir(), file);
    if (!/^[a-f0-9]{32}\.[a-z]+$/.test(file) || !type || !app.shares.hasMedia(c.req.param('token'), file) || !existsSync(path)) return c.json({ error: 'Not found' }, 404);
    return c.body(readFileSync(path), 200, { 'Content-Type': type, 'Cache-Control': 'private, max-age=86400' });
  });
  root.route('/api/shared', api);

  // The page is the same for every link, so a dead link shows a proper message. Only the title differs, for link previews.
  const page = join(DIST, 'share.html');
  root.get('/t/:token', (c) => {
    if (!existsSync(page)) return c.text('The page is not built. Run `npm run build`.', 503);
    let title = 'Shared test', status: 200 | 404 = 200;
    try { title = app.shares.info(c.req.param('token')).title; } catch { status = 404; }
    return c.html(readFileSync(page, 'utf8').replaceAll('__TITLE__', () => escapeHtml(title)), status);
  });
  root.all('*', (c) => c.json({ error: 'Not found' }, 404));
  return root;
}
