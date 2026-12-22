import { evaluate, rng, fmtNum } from './expr.ts';

/** Rapid-fire drills: endless fresh items from a seed, so nothing can be memorized and every retake is new. */

export const GENERATORS = ['arithmetic', 'tables', 'percentages', 'number_series', 'switch_challenge', 'digit_challenge'] as const;
export type Generator = (typeof GENERATORS)[number];

export interface DrillItem { q: string; a: string; ok: (answer: string) => boolean }

type R = () => number;
const ri = (r: R, lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
const pick = <T,>(r: R, xs: readonly T[]) => xs[Math.floor(r() * xs.length)];
function shuffle<T>(r: R, xs: readonly T[]): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

const toNum = (s: string) => { const t = s.trim().replace(/[\s,%]/g, '').replace(/[−–]/g, '-'); return t === '' ? NaN : Number(t); };
const numeric = (q: string, a: number, tol = 1e-9): DrillItem => ({ q, a: fmtNum(+a.toFixed(4)), ok: (s) => Math.abs(toNum(s) - a) <= tol });

function arithmetic(r: R, level: number): DrillItem {
  if (level === 1) {
    const k = ri(r, 0, 2);
    if (k === 0) { const a = ri(r, 12, 99), b = ri(r, 12, 99); return numeric(`${a} + ${b}`, a + b); }
    if (k === 1) { const a = ri(r, 30, 99), b = ri(r, 11, a - 5); return numeric(`${a} − ${b}`, a - b); }
    const a = ri(r, 12, 49), b = ri(r, 3, 9); return numeric(`${a} × ${b}`, a * b);
  }
  if (level === 2) {
    const k = ri(r, 0, 3);
    if (k === 0) { const a = ri(r, 120, 989), b = ri(r, 120, 989); return numeric(`${a} + ${b}`, a + b); }
    if (k === 1) { const a = ri(r, 400, 999), b = ri(r, 110, a - 50); return numeric(`${a} − ${b}`, a - b); }
    if (k === 2) { const a = ri(r, 12, 59), b = ri(r, 11, 39); return numeric(`${a} × ${b}`, a * b); }
    const b = ri(r, 6, 19), q = ri(r, 12, 79); return numeric(`${b * q} ÷ ${b}`, q);
  }
  const k = ri(r, 0, 2);
  if (k === 0) { const a = ri(r, 11, 60), b = ri(r, 6, 19), c = ri(r, 4, 15), d = ri(r, 5, 60); return numeric(`${a} + ${b} × ${c} − ${d}`, a + b * c - d); }
  if (k === 1) { const c = ri(r, 3, 12), q = ri(r, 6, 24), b = ri(r, 5, 40), a = c * q - b; if (a > 0) return numeric(`(${a} + ${b}) ÷ ${c} × 5`, q * 5); return arithmetic(r, 3); }
  const a = ri(r, 6, 19), b = ri(r, 11, 25), c = ri(r, 3, b - 4), d = ri(r, 2, 9); return numeric(`${a} × (${b} − ${c}) + ${d}²`, a * (b - c) + d * d);
}

function tables(r: R, level: number): DrillItem {
  const top = [12, 20, 30][level - 1];
  const k = ri(r, 0, level === 1 ? 1 : 3);
  if (k === 0) { const a = ri(r, 3, top), b = ri(r, 3, level === 1 ? 10 : 12); return numeric(`${a} × ${b}`, a * b); }
  if (k === 1) { const a = ri(r, 4, top); return numeric(`${a}²`, a * a); }
  if (k === 2) { const a = ri(r, 2, level === 2 ? 10 : 15); return numeric(`${a}³`, a ** 3); }
  const a = ri(r, 11, top); return numeric(`√${a * a}`, a);
}

function percentages(r: R, level: number): DrillItem {
  const k = ri(r, 0, level === 1 ? 1 : 3);
  if (k === 0) {
    const d = pick(r, level === 1 ? [2, 4, 5, 10, 20] : [3, 6, 7, 8, 9, 11, 12, 15, 16]), n = ri(r, 1, d - 1);
    return numeric(`${n}/${d} as a percentage (2 decimals is fine)`, (n / d) * 100, 0.0101);
  }
  if (k === 1) { const p = pick(r, level === 1 ? [5, 10, 15, 20, 25, 50, 75] : [12.5, 17.5, 35, 37.5, 45, 62.5, 87.5]), b = ri(r, 2, 40) * (level === 1 ? 20 : 40); return numeric(`${p}% of ${b}`, (p * b) / 100); }
  if (k === 2) { const b = ri(r, 4, 40) * 20, p = pick(r, [5, 10, 15, 20, 25, 30, 40]), up = r() < 0.5; return numeric(`${b} ${up ? 'increased' : 'decreased'} by ${p}%`, b * (1 + (up ? p : -p) / 100)); }
  const a = pick(r, [10, 20, 25, 30, 40, 50]), b = pick(r, [10, 20, 25, 30, 40, 50]), up = r() < 0.5;
  return numeric(`Up ${a}%, then ${up ? 'up' : 'down'} ${b}%: net change in % (− for a fall)`, a + (up ? b : -b) + (up ? 1 : -1) * ((a * b) / 100), 0.0101);
}

function series(r: R, level: number): DrillItem {
  const kinds = level === 1 ? ['ap', 'gp', 'ap'] : level === 2 ? ['grow', 'square', 'fib', 'gp'] : ['alt', 'muladd', 'grow2', 'cube'];
  const xs: number[] = [];
  const n = 6;
  switch (pick(r, kinds)) {
    case 'ap': { const a = ri(r, 2, 40), d = ri(r, 3, 17) * (r() < 0.25 ? -1 : 1); for (let i = 0; i < n; i++) xs.push(a + (d < 0 ? 120 : 0) + d * i); break; }
    case 'gp': { const a = ri(r, 1, 6), q = ri(r, 2, 3); for (let i = 0; i < n; i++) xs.push(a * q ** i); break; }
    case 'grow': { let x = ri(r, 2, 20), d = ri(r, 2, 9); const s = ri(r, 1, 5); for (let i = 0; i < n; i++) { xs.push(x); x += d; d += s; } break; }
    case 'grow2': { let x = ri(r, 1, 12), d = ri(r, 2, 5); for (let i = 0; i < n; i++) { xs.push(x); x += d; d *= 2; } break; }
    case 'square': { const s = ri(r, 2, 9), c = ri(r, -3, 6); for (let i = 0; i < n; i++) xs.push((s + i) ** 2 + c); break; }
    case 'cube': { const s = ri(r, 1, 4), c = ri(r, -2, 5); for (let i = 0; i < n; i++) xs.push((s + i) ** 3 + c); break; }
    case 'fib': { let a = ri(r, 1, 9), b = ri(r, 3, 12); for (let i = 0; i < n; i++) { xs.push(a); [a, b] = [b, a + b]; } break; }
    case 'muladd': { let x = ri(r, 1, 6); const m = ri(r, 2, 3), c = ri(r, 1, 7) * (r() < 0.3 && x > 3 ? -1 : 1); for (let i = 0; i < n; i++) { xs.push(x); x = x * m + c; } break; }
    default: { const a = ri(r, 2, 30), b = ri(r, 40, 90), d = ri(r, 3, 9), e = ri(r, 2, 8); for (let i = 0; i < 7; i++) xs.push(i % 2 ? b - e * ((i - 1) / 2) : a + d * (i / 2)); }
  }
  const last = xs.pop()!;
  return numeric(`${xs.join(', ')}, ?`, last);
}

const SYMBOLS = ['▲', '●', '■', '★', '◆'];
const applyCode = (row: string[], code: number[]) => code.map((p) => row[p - 1]);
/** Find the 4-digit operator: digit i says which input position lands in output position i. */
function switchItem(r: R, level: number): DrillItem {
  const n = level === 3 ? 5 : 4;
  const row = shuffle(r, SYMBOLS.slice(0, n));
  const perm = (): number[] => { const p = shuffle(r, Array.from({ length: n }, (_, i) => i + 1)); return p.every((v, i) => v === i + 1) ? perm() : p; };
  const code = perm();
  const known = level > 1 ? perm() : null;
  const out = applyCode(known ? applyCode(row, known) : row, code);
  const a = code.join('');
  return { q: `${row.join(' ')}  →  ${known ? `[${known.join('')}]  →  ` : ''}[ ? ]  →  ${out.join(' ')}`, a, ok: (s) => s.replace(/\D/g, '') === a };
}

/** Fill the boxes with different digits 1-9 so the equation holds. Any correct filling counts. */
function digitItem(r: R, level: number): DrillItem {
  const templates = level === 1 ? ['_+_+_', '_*_+_', '_*_-_'] : level === 2 ? ['_*_+_-_', '_+_*_+_', '_*_-_+_', '_*_+_*_'] : ['(_+_)*_-_', '_*(_+_)+_', '(_-_)*_+_', '(_+_)*(_-_)', '_*_*_-_'];
  const tpl = pick(r, templates);
  const n = tpl.split('_').length - 1;
  const fill = (ds: (string | number)[]) => { let i = 0; return tpl.replace(/_/g, () => String(ds[i++])); };
  let digits = shuffle(r, [1, 2, 3, 4, 5, 6, 7, 8, 9]).slice(0, n);
  for (let k = 0; k < 50 && evaluate(fill(digits)) <= 0; k++) digits = shuffle(r, [1, 2, 3, 4, 5, 6, 7, 8, 9]).slice(0, n);
  const target = evaluate(fill(digits));
  const show = (s: string) => s.replace(/\*/g, ' × ').replace(/\+/g, ' + ').replace(/-/g, ' − ');
  return {
    q: `${show(tpl).replace(/_/g, '▢')} = ${fmtNum(target)}`,
    a: digits.join(''),
    ok: (s) => {
      const ds = s.replace(/\D/g, '').split('');
      return ds.length === n && !ds.includes('0') && new Set(ds).size === n && Math.abs(evaluate(fill(ds)) - target) < 1e-9;
    },
  };
}

const MAKE: Record<Generator, (r: R, level: number) => DrillItem> = {
  arithmetic, tables, percentages, number_series: series, switch_challenge: switchItem, digit_challenge: digitItem,
};

/** How to answer, shown above the drill. */
export const DRILL_HELP: Record<Generator, string> = {
  arithmetic: 'Type the result.', tables: 'Type the result.', percentages: 'Type the number.', number_series: 'Type the next number.',
  switch_challenge: 'Type the missing code. Its 1st digit says which input position moves to 1st place, its 2nd which moves to 2nd place, and so on.',
  digit_challenge: 'Type the digits for the boxes from left to right (1-9, each at most once), e.g. 253. Normal order of operations. Any correct filling counts.',
};

export function drillItems(gen: Generator, level: number, count: number, seed: number): DrillItem[] {
  const r = rng(seed);
  const out: DrillItem[] = [];
  const seen = new Set<string>();
  for (let tries = 0; out.length < count && tries < count * 20; tries++) {
    const it = MAKE[gen](r, level);
    if (seen.has(it.q) && tries < count * 15) continue;
    seen.add(it.q);
    out.push(it);
  }
  return out;
}
