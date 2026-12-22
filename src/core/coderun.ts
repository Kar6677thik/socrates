import { spawn } from 'node:child_process';

/**
 * Runs a JavaScript answer against test cases in a separate Node process.
 *
 * The VM context only keeps honest code tidy (no `require` or `process` in scope); it is not a
 * security boundary, since one line escapes it. The boundary is the child process:
 * - Node's permission model with nothing granted: no file reads or writes, no child processes,
 *   no workers, no native addons, and no node:sqlite (it opens files without asking the permission model);
 * - an empty environment, so none of the server's settings or secrets;
 * - a 64 MB heap, a per-test timeout and a hard kill after 5 s;
 * - at most two runs at a time.
 * Network access is not covered by the permission model before Node 25, so deployments must also
 * block egress (the Kubernetes NetworkPolicy does).
 * Code can reach this runner from an AI agent over MCP, so treat it as hostile.
 */

export interface TestCase { args: unknown[]; expected: unknown; hidden?: boolean }
export interface TestResult { pass: boolean; hidden?: boolean; args?: unknown[]; expected?: unknown; actual?: string; error?: string; ms: number }
export interface RunResult { results: TestResult[]; passed: number; total: number; error?: string; logs: string[] }

const WORKER = `
const vm = require('node:vm');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
const { code, fn, tests } = JSON.parse(input);
const logs = [];
const fmt = (v) => {
  if (typeof v === 'number' && !Number.isFinite(v)) return String(v);
  try { return typeof v === 'string' ? JSON.stringify(v) : v === undefined ? 'undefined' : JSON.stringify(v, (k, x) => typeof x === 'bigint' ? x.toString() + 'n' : typeof x === 'number' && !Number.isFinite(x) ? String(x) : x); } catch { return String(v); }
};
// JSON would turn Infinity, NaN and undefined into null; keep them distinct so they can't pass as null.
const canon = (v) => {
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])]));
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return '__num:' + String(v);
    if (!Number.isInteger(v)) return Math.round(v * 1e9) / 1e9;
  }
  if (v === undefined) return '__undefined';
  if (typeof v === 'bigint') return '__bigint:' + v.toString();
  return v;
};
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const ctx = vm.createContext({ console: { log: (...a) => { if (logs.length < 50) logs.push(a.map((x) => typeof x === 'string' ? x : fmt(x)).join(' ').slice(0, 500)); } } });
let setupError = null;
try { vm.runInContext(code + '\\n;globalThis.__fn = typeof ' + fn + ' === "function" ? ' + fn + ' : undefined;', ctx, { timeout: 1000 }); }
catch (e) { setupError = String(e && e.message || e); }
if (!setupError && typeof ctx.__fn !== 'function') setupError = 'Define a function named ' + fn + '.';
const results = tests.map((t) => {
  if (setupError) return { pass: false, hidden: t.hidden, error: setupError, ms: 0 };
  ctx.__args = JSON.parse(JSON.stringify(t.args));
  const start = performance.now();
  try {
    const out = vm.runInContext('__fn(...__args)', ctx, { timeout: 1000 });
    const ms = Math.round(performance.now() - start);
    return { pass: same(out, t.expected), hidden: t.hidden, actual: fmt(out).slice(0, 300), ms };
  } catch (e) {
    return { pass: false, hidden: t.hidden, error: String(e && e.message || e).slice(0, 300), ms: Math.round(performance.now() - start) };
  }
});
process.stdout.write(JSON.stringify({ results, logs, error: setupError }));
});
`;

const MAX_PARALLEL = 2;
const MAX_OUTPUT = 4 * 1024 * 1024;
let running = 0;
const waiting: (() => void)[] = [];

async function slot<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= MAX_PARALLEL) await new Promise<void>((r) => waiting.push(r));
  running++;
  try {
    return await fn();
  } finally {
    running--;
    waiting.shift()?.();
  }
}

export function runJs(code: string, tests: TestCase[], fn = 'solution'): Promise<RunResult> {
  if (!Array.isArray(tests) || tests.length > 200) return Promise.resolve({ results: [], passed: 0, total: 0, error: 'Too many tests (200 at most)', logs: [] });
  if (code.length > 100_000) return Promise.resolve({ results: [], passed: 0, total: tests.length, error: 'Code is too long (100 KB at most)', logs: [] });
  if (!/^[A-Za-z_$][\w$]*$/.test(fn)) return Promise.resolve({ results: [], passed: 0, total: tests.length, error: 'Invalid function name', logs: [] });
  const input = JSON.stringify({ code, fn, tests: tests.map((t) => ({ args: t.args, expected: t.expected, hidden: !!t.hidden })) });
  return slot(() => new Promise<RunResult>((resolve) => {
    const fail = (error: string): RunResult => ({ results: tests.map((t) => ({ pass: false, hidden: t.hidden, error, ms: 0 })), passed: 0, total: tests.length, error, logs: [] });
    // --permission with no --allow-* flags: no fs, child processes, workers, addons or WASI.
    // The permission model does not cover node:sqlite, which opens files on its own, so that module is switched off.
    const child = spawn(process.execPath, ['--permission', '--no-experimental-sqlite', '--max-old-space-size=64', '--stack-size=984', '-e', WORKER], {
      env: {}, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    let out = '', err = '', settled = false;
    const done = (r: RunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(kill);
      child.kill('SIGKILL');
      resolve(r);
    };
    const kill = setTimeout(() => done({ ...fail('Timed out'), error: 'Timed out after 5 s' }), 5000);
    child.stdout.setEncoding('utf8').on('data', (d: string) => {
      out += d;
      if (out.length > MAX_OUTPUT) done(fail('Output too large'));
    });
    child.stderr.setEncoding('utf8').on('data', (d: string) => { if (err.length < 4000) err += d; });
    child.on('error', (e) => done(fail(e.message)));
    child.on('close', (status) => {
      let m: { results: TestResult[]; logs: string[]; error: string | null };
      try {
        m = JSON.parse(out);
        if (!Array.isArray(m.results) || m.results.length !== tests.length) throw new Error('bad output');
      } catch {
        const oom = /heap out of memory|Allocation failed/i.test(err);
        return done(fail(oom ? 'Out of memory' : `The code runner stopped unexpectedly (exit ${status}).`));
      }
      const results = m.results.map((r, i) => {
        const clean: TestResult = { pass: r.pass === true, hidden: tests[i].hidden, ms: Number(r.ms) || 0 };
        if (r.actual !== undefined) clean.actual = String(r.actual).slice(0, 300);
        if (r.error !== undefined) clean.error = String(r.error).slice(0, 300);
        return tests[i].hidden ? clean : { ...clean, args: tests[i].args, expected: tests[i].expected };
      });
      const logs = Array.isArray(m.logs) ? m.logs.slice(0, 50).map((l) => String(l).slice(0, 500)) : [];
      done({ results, passed: results.filter((r) => r.pass).length, total: results.length, error: m.error ? String(m.error) : undefined, logs });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  }));
}

// ---------------------------------------------------------------- SQL

export interface SqlTable { columns: string[]; rows: unknown[][]; truncated?: boolean }
export interface SqlResult {
  /** right | wrong_order (right rows, wrong order) | wrong | error; null when there was nothing to compare with. */
  verdict: 'right' | 'wrong_order' | 'wrong' | 'error' | null;
  actual?: SqlTable;
  expected?: SqlTable;
  /** The tables the setup made (first rows), to show next to the question. */
  tables: (SqlTable & { name: string })[];
  error?: string;
  /** The question's own setup or solution failed, not the answer. */
  setup_failed?: boolean;
}

/**
 * The worker is our own code: only SQL text comes from outside, so the boundary is SQLite's own. Every database is in
 * memory; an authorizer refuses ATTACH, DETACH and PRAGMA in the setup (VACUUM INTO attaches, so it fails too) and
 * everything except reading in the queries. Extensions stay off and SQLite's heap is capped.
 */
const SQL_WORKER = `
const { DatabaseSync, constants: c } = require('node:sqlite');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
const { setup, answer, solution, ordered } = JSON.parse(input);
const MAX = 1000, SHOW = 50;
const send = (o) => process.stdout.write(JSON.stringify(o));
const db = new DatabaseSync(':memory:', { allowExtension: false });
if (typeof db.setAuthorizer !== 'function') { send({ verdict: 'error', tables: [], setup_failed: true, error: 'SQL questions need Node 24.10 or newer.' }); return; }
db.exec('PRAGMA hard_heap_limit = 50000000');
const cell = (v) => typeof v === 'bigint' ? Number(v) : v instanceof Uint8Array ? 'x' + Buffer.from(v).toString('hex').slice(0, 200) : typeof v === 'string' ? v.slice(0, 500) : v;
const run = (sql, max) => {
  const st = db.prepare(sql);
  const columns = st.columns().map((x) => x.name);
  if (!columns.length) throw new Error('Write a query that returns rows (SELECT).');
  st.setReturnArrays(true);
  const rows = [];
  for (const r of st.iterate()) { if (rows.length >= max) return { columns, rows, truncated: true }; rows.push(r.map(cell)); }
  return { columns, rows };
};
const deny = new Set([c.SQLITE_ATTACH, c.SQLITE_DETACH, c.SQLITE_PRAGMA]);
const reads = new Set([c.SQLITE_SELECT, c.SQLITE_READ, c.SQLITE_FUNCTION, c.SQLITE_RECURSIVE]);
let tables = [];
try {
  db.setAuthorizer((a) => (deny.has(a) ? c.SQLITE_DENY : c.SQLITE_OK));
  db.exec(setup);
  db.setAuthorizer((a) => (reads.has(a) ? c.SQLITE_OK : c.SQLITE_DENY));
  tables = run("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY rootpage", 12).rows
    .map(([name]) => ({ name, ...run('SELECT * FROM "' + String(name).replaceAll('"', '""') + '"', 12) }));
} catch (e) { send({ verdict: 'error', tables: [], setup_failed: true, error: 'setup_sql: ' + e.message }); return; }
let expected = null;
if (solution) try { expected = run(solution, MAX); } catch (e) { send({ verdict: 'error', tables, setup_failed: true, error: 'solution_sql: ' + e.message }); return; }
if (answer === null) { send({ verdict: null, tables, expected: expected && { ...expected, rows: expected.rows.slice(0, SHOW) } }); return; }
const readable = (m) => (/not authorized|authorization denied/.test(m) ? 'Only reading is allowed here: write a SELECT.' : m);
let actual;
try { actual = run(answer, MAX); } catch (e) { send({ verdict: 'error', tables, error: readable(e.message), expected: expected ?? undefined }); return; }
const key = (r) => JSON.stringify(r.map((v) => (typeof v === 'number' ? Math.round(v * 1e6) / 1e6 : v)));
let verdict = null;
if (expected) {
  const a = actual.rows.map(key), b = expected.rows.map(key);
  const same = (x, y) => x.length === y.length && x.every((v, i) => v === y[i]);
  const shape = actual.columns.length === expected.columns.length && !actual.truncated === !expected.truncated;
  verdict = !shape ? 'wrong' : same(a, b) ? 'right' : same([...a].sort(), [...b].sort()) ? (ordered ? 'wrong_order' : 'right') : 'wrong';
}
const cut = (t) => ({ columns: t.columns, rows: t.rows.slice(0, SHOW), truncated: t.rows.length > SHOW || !!t.truncated });
send({ verdict, tables, actual: cut(actual), expected: expected ? cut(expected) : undefined });
});
`;

/**
 * Run a query against a fresh in-memory database and compare its rows with the solution's. `answer` null only runs the
 * setup and solution; `solution` null only runs the answer.
 */
export function runSql(setup: string, answer: string | null, solution: string | null, ordered = false): Promise<SqlResult> {
  const failed = (error: string): SqlResult => ({ verdict: 'error', tables: [], error });
  if (setup.length > 50_000 || (answer?.length ?? 0) > 10_000 || (solution?.length ?? 0) > 10_000) return Promise.resolve(failed('The SQL is too long.'));
  if (answer !== null && !answer.trim()) return Promise.resolve(failed('Write a query first.'));
  return slot(() => new Promise<SqlResult>((resolve) => {
    const child = spawn(process.execPath, ['--no-warnings', '--permission', '--max-old-space-size=64', '-e', SQL_WORKER], { env: {}, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    let out = '', settled = false;
    const done = (r: SqlResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(kill);
      child.kill('SIGKILL');
      resolve(r);
    };
    const kill = setTimeout(() => done(failed('Timed out after 5 s. Is a join condition missing, or a recursive query endless?')), 5000);
    child.stdout.setEncoding('utf8').on('data', (d: string) => { out += d; if (out.length > MAX_OUTPUT) done(failed('The result is too large.')); });
    child.on('error', (e) => done(failed(e.message)));
    child.on('close', () => { try { done(JSON.parse(out)); } catch { done(failed('The query stopped unexpectedly (probably out of memory).')); } });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ setup, answer, solution, ordered }));
  }));
}

/** Hide details of hidden tests before sending results to the UI. */
export function redact(r: RunResult): RunResult {
  return { ...r, results: r.results.map((x) => (x.hidden ? { pass: x.pass, hidden: true, ms: x.ms, error: x.error ? 'failed' : undefined } : x)) };
}
