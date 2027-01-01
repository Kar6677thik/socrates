// What the owner's server and the public share server have in common. Keep the imports few: everything here is loaded
// into the process that faces the internet.
import type { Context, Hono, MiddlewareHandler } from 'hono';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DB } from '../core/db.ts';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DIST = process.env.SOCRATES_UI_DIR ?? join(ROOT, 'web', 'dist');

/** For built scripts and styles: their names change when their content does. (serveStatic's onFound runs too late to add a header.) */
export const keepForever: MiddlewareHandler = async (c, next) => {
  await next();
  if (c.res.ok) c.header('Cache-Control', 'public, max-age=31536000, immutable');
};

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

/** The TCP peer. @hono/node-server passes the Node request as env.incoming; tests pass env.remoteAddress. */
export function peer(c: Context): string {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } }; remoteAddress?: string } | undefined;
  return (env?.incoming?.socket?.remoteAddress ?? env?.remoteAddress ?? '').replace(/^::ffff:/, '');
}

/**
 * Token bucket per key: up to `burst` requests at once, refilled at `perMinute`. Returns 0 when the request may go
 * ahead, else the seconds to wait (for Retry-After).
 */
export function rateLimiter(burst: number, perMinute: number, now: () => number = Date.now) {
  const buckets = new Map<string, { tokens: number; at: number }>();
  return (key: string): number => {
    const t = now();
    let b = buckets.get(key);
    if (!b) {
      if (buckets.size >= 5000) buckets.delete(buckets.keys().next().value!); // the oldest
      b = { tokens: burst, at: t };
      buckets.set(key, b);
    }
    b.tokens = Math.min(burst, b.tokens + ((t - b.at) / 60_000) * perMinute);
    b.at = t;
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return 0;
    }
    return Math.max(1, Math.ceil(((1 - b.tokens) * 60_000) / perMinute / 1000));
  };
}

/** HTTPS as seen by the client: X-Forwarded-Proto counts only from a trusted proxy. */
export function viaHttps(c: Context, trusted: (ip: string) => boolean): boolean {
  if (!trusted(peer(c))) return false;
  return (c.req.header('x-forwarded-proto') ?? '').split(',')[0].trim().toLowerCase() === 'https';
}

export const hostAllowed = (host: string | undefined, allowed: string[]) =>
  !!host && (LOCAL_HOST.test(host) || allowed.some((h) => h.toLowerCase() === host.toLowerCase()));

export function securityHeaders(c: Context) {
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('X-Frame-Options', 'DENY');
}

export function health(r: Hono, db: DB) {
  r.get('/health/live', (c) => c.json({ status: 'Healthy' }));
  r.get('/health/ready', (c) => {
    try {
      db.prepare('SELECT 1').get();
      return c.json({ status: 'Ready' });
    } catch {
      return c.json({ status: 'NotReady' }, 503);
    }
  });
}
