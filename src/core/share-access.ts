// Getting into a shared test: the link, its test name and its password, all three. The password is made here rather
// than chosen, so it is always long and random, and only a hash of it is kept.
import { randomBytes, randomInt, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';

/** No 0/O, 1/I/L: it may be read off a whiteboard. 12 of these are 59 random bits. */
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const makePassword = () => [0, 1, 2].map(() => Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('')).join('-');

/** As typed on a phone: case, spaces and dashes do not matter. */
const passwordKey = (s: unknown) => (typeof s === 'string' ? s.slice(0, 200).toUpperCase().replace(/[\s\p{Pd}]/gu, '') : '');
/** The same for the name: only letters and digits of any script count. */
export const nameKey = (s: unknown) => (typeof s === 'string' ? s.slice(0, 400).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, '') : '');

const PARAMS = { N: 2 ** 14, r: 8, p: 1, maxmem: 32 * 1024 * 1024 };
const LENGTH = 32;

/** Owner side only, one at a time: it blocks for a moment. */
export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  return `s1.${salt.toString('base64url')}.${scryptSync(passwordKey(password), salt, LENGTH, PARAMS).toString('base64url')}`;
}

/** Each hash takes 16 MB and a core for a moment, so two run at once. A whole class pressing Continue together may wait. */
const RUNNING = 2, WAITING = 150;
let running = 0;
const queue: (() => void)[] = [];
export class Busy extends Error {}
async function turn<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= RUNNING) {
    if (queue.length >= WAITING) throw new Busy();
    await new Promise<void>((go) => queue.push(go)); // the one before hands over its place
  } else running++;
  try { return await fn(); } finally { const next = queue.shift(); if (next) next(); else running--; }
}

const NOBODY = `s1.${randomBytes(16).toString('base64url')}.${randomBytes(LENGTH).toString('base64url')}`;

/** Takes the same work whether or not there is anything to compare with. */
export async function checkAccess(given: { test?: unknown; password?: unknown }, real: { title: string; pass_hash: string | null } | undefined): Promise<boolean> {
  const [, salt, hash] = (real?.pass_hash ?? NOBODY).split('.');
  const derived = await turn(() => new Promise<Buffer>((ok, no) => scrypt(passwordKey(given.password), Buffer.from(salt, 'base64url'), LENGTH, PARAMS, (e, k) => (e ? no(e) : ok(k)))));
  const password = timingSafeEqual(derived, Buffer.from(hash, 'base64url'));
  const wanted = nameKey(real?.title), name = nameKey(given.test);
  return password && !!real?.pass_hash && wanted !== '' && name === wanted;
}

/**
 * Wrong tries per key in a sliding window. A try counts from the moment it starts, so many at once cannot slip
 * through, and is given back when it was right.
 */
export class Tries {
  private seen = new Map<string, number[]>();
  private max: number;
  private windowMs: number;
  private keys: number;
  constructor(max: number, windowMs: number, keys = 5000) {
    this.max = max;
    this.windowMs = windowMs;
    this.keys = keys;
  }
  /** Seconds to wait, or 0 when the try may go ahead (and now counts). */
  take(key: string, at = Date.now()): number {
    const recent = (this.seen.get(key) ?? []).filter((t) => t > at - this.windowMs);
    if (recent.length >= this.max) return Math.max(1, Math.ceil((recent[0] + this.windowMs - at) / 1000));
    this.seen.delete(key); // back in as the newest
    this.seen.set(key, [...recent, at]);
    if (this.seen.size > this.keys) this.seen.delete(this.seen.keys().next().value!);
    return 0;
  }
  giveBack(key: string) {
    const list = this.seen.get(key);
    list?.pop();
    if (list && !list.length) this.seen.delete(key);
  }
}
