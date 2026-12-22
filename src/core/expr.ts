/**
 * A small arithmetic language for question formulas ("p * r * t / 100", "gcd(a, b) == 1").
 * Formulas come from agents and imports, so they are parsed here and never reach JavaScript's eval.
 * Truth is 1 / 0. No assignment, no property access, no strings.
 */

export type Env = Record<string, number>;

const MAX_LENGTH = 500;
const MAX_DEPTH = 60;

const int = (n: number) => { if (!Number.isInteger(n) || Math.abs(n) > Number.MAX_SAFE_INTEGER) throw new Error(`${n} is not a whole number`); return n; };
const gcd = (a: number, b: number): number => { a = Math.abs(int(a)); b = Math.abs(int(b)); while (b) [a, b] = [b, a % b]; return a; };
const fact = (n: number) => { int(n); if (n < 0 || n > 170) throw new Error('fact needs 0..170'); let r = 1; for (let i = 2; i <= n; i++) r *= i; return r; };
const ncr = (n: number, r: number) => {
  int(n); int(r);
  if (r < 0 || r > n || n < 0) return 0;
  if (n > 1000) throw new Error('ncr needs n up to 1000');
  let x = 1;
  for (let i = 1; i <= Math.min(r, n - r); i++) x = (x * (n - Math.min(r, n - r) + i)) / i;
  return Math.round(x);
};
const npr = (n: number, r: number) => { int(n); int(r); if (r < 0 || r > n) return 0; if (r > 170) throw new Error('npr needs r up to 170'); let x = 1; for (let i = 0; i < r; i++) x *= n - i; return x; };
const isprime = (n: number) => { int(n); if (n < 2) return 0; if (n > 1e9) throw new Error('isprime needs up to 1e9'); for (let i = 2; i * i <= n; i++) if (n % i === 0) return 0; return 1; };
const mod = (a: number, b: number) => ((a % b) + b) % b;
/** Round half away from zero, on the decimal value people see (1.005 -> 1.01). */
export const roundTo = (x: number, d = 0) => { const p = 10 ** d; return (Math.sign(x) * Math.round(Math.abs(x) * p * (1 + Number.EPSILON * 4))) / p; };

const FUNCS = new Map<string, { n: [number, number]; f: (...a: number[]) => number }>([
  ['abs', { n: [1, 1], f: Math.abs }], ['min', { n: [1, 20], f: Math.min }], ['max', { n: [1, 20], f: Math.max }],
  ['round', { n: [1, 2], f: (x, d = 0) => roundTo(x, Math.max(0, Math.min(10, d))) }],
  ['floor', { n: [1, 1], f: Math.floor }], ['ceil', { n: [1, 1], f: Math.ceil }],
  ['sqrt', { n: [1, 1], f: Math.sqrt }], ['cbrt', { n: [1, 1], f: Math.cbrt }], ['exp', { n: [1, 1], f: Math.exp }],
  ['ln', { n: [1, 1], f: Math.log }], ['log10', { n: [1, 1], f: Math.log10 }], ['log2', { n: [1, 1], f: Math.log2 }],
  ['sin', { n: [1, 1], f: Math.sin }], ['cos', { n: [1, 1], f: Math.cos }], ['tan', { n: [1, 1], f: Math.tan }],
  ['asin', { n: [1, 1], f: Math.asin }], ['acos', { n: [1, 1], f: Math.acos }], ['atan', { n: [1, 1], f: Math.atan }],
  ['gcd', { n: [2, 2], f: gcd }], ['lcm', { n: [2, 2], f: (a, b) => (a && b ? Math.abs(a * b) / gcd(a, b) : 0) }],
  ['fact', { n: [1, 1], f: fact }], ['ncr', { n: [2, 2], f: ncr }], ['npr', { n: [2, 2], f: npr }],
  ['mod', { n: [2, 2], f: mod }], ['isint', { n: [1, 1], f: (x) => (Math.abs(x - Math.round(x)) < 1e-9 ? 1 : 0) }], ['isprime', { n: [1, 1], f: isprime }],
]);
const CONSTS = new Map([['pi', Math.PI], ['e', Math.E]]);
export const RESERVED = new Set([...FUNCS.keys(), ...CONSTS.keys(), 'blank']);

type Tok = { k: 'num'; v: number } | { k: 'id'; v: string } | { k: 'op'; v: string };

function lex(src: string): Tok[] {
  if (src.length > MAX_LENGTH) throw new Error(`formula is longer than ${MAX_LENGTH} characters`);
  const out: Tok[] = [];
  const re = /\s*(?:(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\.\d+)|([A-Za-z_]\w*)|(==|!=|<=|>=|&&|\|\||[-+*\/%^()<>!?:,]))/y;
  while (re.lastIndex < src.length) {
    if (/^\s*$/.test(src.slice(re.lastIndex))) break;
    const at = re.lastIndex;
    const m = re.exec(src);
    if (!m) throw new Error(`unexpected "${src.slice(at).trim()[0]}" in "${src}"`);
    if (m[1] !== undefined) out.push({ k: 'num', v: Number(m[1]) });
    else if (m[2] !== undefined) out.push({ k: 'id', v: m[2] });
    else out.push({ k: 'op', v: m[3] });
  }
  return out;
}

const near = (a: number, b: number) => a === b || Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
/** Binary operators by precedence, loosest first. */
const LEVELS: string[][] = [['||'], ['&&'], ['==', '!='], ['<', '<=', '>', '>='], ['+', '-'], ['*', '/', '%']];
const OPS: Record<string, (a: number, b: number) => number> = {
  '||': (a, b) => (a || b ? 1 : 0), '&&': (a, b) => (a && b ? 1 : 0),
  '==': (a, b) => (near(a, b) ? 1 : 0), '!=': (a, b) => (near(a, b) ? 0 : 1),
  '<': (a, b) => (a < b && !near(a, b) ? 1 : 0), '>': (a, b) => (a > b && !near(a, b) ? 1 : 0),
  '<=': (a, b) => (a < b || near(a, b) ? 1 : 0), '>=': (a, b) => (a > b || near(a, b) ? 1 : 0),
  '+': (a, b) => a + b, '-': (a, b) => a - b, '*': (a, b) => a * b, '/': (a, b) => a / b, '%': mod,
};

/** Evaluate a formula. Throws with a readable message on a syntax error or an unknown name. */
export function evaluate(src: string, env: Env = {}): number {
  const t = lex(src);
  let i = 0, depth = 0;
  const peek = () => t[i];
  const isOp = (v: string) => t[i]?.k === 'op' && t[i].v === v;
  const expect = (v: string) => { if (!isOp(v)) throw new Error(`expected "${v}" in "${src}"`); i++; };
  const ternary = (): number => {
    if (++depth > MAX_DEPTH) throw new Error('formula is nested too deeply');
    const c = binary(0);
    let r = c;
    if (isOp('?')) { i++; const a = ternary(); expect(':'); const b = ternary(); r = c ? a : b; }
    depth--;
    return r;
  };
  const binary = (lvl: number): number => {
    if (lvl === LEVELS.length) return unary();
    let a = binary(lvl + 1);
    while (t[i]?.k === 'op' && LEVELS[lvl].includes(t[i].v as string)) { const op = t[i++].v as string; a = OPS[op](a, binary(lvl + 1)); }
    return a;
  };
  const unary = (): number => {
    if (++depth > MAX_DEPTH) throw new Error('formula is nested too deeply');
    try {
      if (isOp('-')) { i++; return -unary(); }
      if (isOp('+')) { i++; return unary(); }
      if (isOp('!')) { i++; return unary() ? 0 : 1; }
      const base = primary();
      if (isOp('^')) { i++; return base ** unary(); } // right-associative; -2^2 = -4
      return base;
    } finally { depth--; }
  };
  const primary = (): number => {
    const p = peek();
    if (!p) throw new Error(`"${src}" ends too early`);
    i++;
    if (p.k === 'num') return p.v;
    if (p.k === 'id') {
      if (isOp('(')) {
        const fn = FUNCS.get(p.v);
        if (!fn) throw new Error(`unknown function "${p.v}"`);
        i++;
        const args: number[] = [];
        if (!isOp(')')) do args.push(ternary()); while (isOp(',') && ++i);
        expect(')');
        if (args.length < fn.n[0] || args.length > fn.n[1]) throw new Error(`${p.v} takes ${fn.n[0] === fn.n[1] ? fn.n[0] : `${fn.n[0]}-${fn.n[1]}`} argument(s)`);
        return fn.f(...args);
      }
      if (Object.hasOwn(env, p.v)) return env[p.v];
      if (CONSTS.has(p.v)) return CONSTS.get(p.v)!;
      throw new Error(`unknown name "${p.v}"`);
    }
    if (p.v === '(') { const r = ternary(); expect(')'); return r; }
    throw new Error(`unexpected "${p.v}" in "${src}"`);
  };
  const out = ternary();
  if (i < t.length) throw new Error(`unexpected "${t[i].v}" in "${src}"`);
  return out;
}

/** Repeatable random numbers in [0, 1) from a 32-bit seed (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** Mix numbers into one 32-bit seed. */
export function mixSeed(...xs: number[]): number {
  let h = 0x811c9dc5;
  for (const x of xs) {
    h = Math.imul(h ^ (x >>> 0), 0x01000193) >>> 0;
    h = Math.imul(h ^ (h >>> 15), 0x85ebca6b) >>> 0;
  }
  return (h ^ (h >>> 13)) >>> 0;
}

export const fmtNum = (x: number) => (Number.isInteger(x) ? String(x) : String(+x.toPrecision(10)));

// ---------------------------------------------------------------- Variables in questions

export interface Variable { name: string; min?: number; max?: number; step?: number; choices?: (number | string)[]; expr?: string }
export type Values = Record<string, number | string>;

const numbersOf = (v: Values): Env => Object.fromEntries(Object.entries(v).filter((e): e is [string, number] => typeof e[1] === 'number'));

/** Pick values for the variables from a seed, retrying until every constraint holds. */
export function instantiate(vars: Variable[], constraints: string[], seed: number): Values {
  const rand = rng(seed);
  for (let attempt = 0; attempt < 400; attempt++) {
    const vals: Values = {};
    for (const v of vars) {
      if (v.expr !== undefined) vals[v.name] = evaluate(v.expr, numbersOf(vals));
      else if (v.choices) vals[v.name] = v.choices[Math.floor(rand() * v.choices.length)];
      else {
        const step = v.step ?? 1, n = Math.floor((v.max! - v.min!) / step + 1e-9) + 1;
        vals[v.name] = +(v.min! + Math.floor(rand() * n) * step).toFixed(8);
      }
    }
    const env = numbersOf(vals);
    if (constraints.every((c) => evaluate(c, env))) return vals;
  }
  throw new Error('no values satisfy the constraints; widen the ranges or relax a constraint');
}

/** Fill {{name}} and {{= formula}} placeholders. */
export function fillTemplate(text: string, vals: Values): string {
  const env = numbersOf(vals);
  return text.replace(/\{\{\s*(=?)\s*([^{}]+?)\s*\}\}/g, (_m, eq: string, body: string) => {
    if (!eq && Object.hasOwn(vals, body)) { const v = vals[body]; return typeof v === 'number' ? fmtNum(v) : v; }
    if (!eq) throw new Error(`{{${body}}} is not one of the variables (use {{= …}} for a formula)`);
    const x = evaluate(body, env);
    if (!Number.isFinite(x)) throw new Error(`{{= ${body}}} is not a finite number`);
    return fmtNum(x);
  });
}
