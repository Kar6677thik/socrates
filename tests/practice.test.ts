// Practice sets: saved quiz definitions, retaken as fresh sessions; plus the session clock starting when opened.
process.env.SOCRATES_EMBEDDINGS ??= 'off';
process.env.SOCRATES_URL = 'https://socrates.example.ts.net';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { App } from '../src/core/app.ts';
import { buildMcpServer } from '../src/mcp/server.ts';
import { loadConfig } from '../src/server/config.ts';
import { createServers } from '../src/server/http.ts';

const ORIGIN = 'https://socrates.example.ts.net';

function bank() {
  const app = new App(':memory:');
  app.tags.create('aptitude > quant > percentages');
  app.tags.create('aptitude > quant > averages');
  app.tags.create('aptitude > reasoning > deductive logic');
  const items = [];
  for (let i = 0; i < 12; i++) items.push({ type: 'true_false', prompt: `Percentage statement ${i}: ${i * 10}% of 200 is ${i * 20}`, correct: true, tags: ['aptitude > quant > percentages'] });
  for (let i = 0; i < 8; i++) items.push({ type: 'true_false', prompt: `Average statement ${i}: the mean of ${i} and ${i + 2} is ${i + 1}`, correct: true, tags: ['aptitude > quant > averages'] });
  for (let i = 0; i < 5; i++) items.push({ type: 'true_false', prompt: `Logic statement ${i}: all A are B, ${i} is A, so ${i} is B`, correct: true, tags: ['aptitude > reasoning > deductive logic'] });
  const ids = (app.questions.add(items) as any[]).map((r) => r.id as number);
  return { app, ids, pct: ids.slice(0, 12), avg: ids.slice(12, 20) };
}

async function mcp(app: App, scopes?: string[]) {
  const server = buildMcpServer(app, scopes ? { scopes: new Set(scopes) } : {});
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test-agent', version: '1' });
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await client.callTool({ name, arguments: args });
    return { error: !!r.isError, data: JSON.parse(r.content[0].text) };
  };
  return { client, call };
}

test('practice sets: batch create is idempotent, validates tags and ids, and reports sizes', () => {
  const { app, pct } = bank();
  const r = app.practice.create([
    { name: 'Mock 1', group: 'Mock tests', mode: 'exam', question_ids: pct.slice(0, 10), time_limit_s: 1800 },
    { name: 'Random quant', group: 'Mock tests', mode: 'exam', tags: ['aptitude > quant'], limit: 15, time_limit_s: 900 },
    { name: 'Percentages', group: 'Quant', tags: ['aptitude > quant > percentages'], limit: 80 },
    { name: 'Due reviews', group: 'Review', mode: 'srs', limit: 100 },
    { name: 'Typo', group: 'Quant', tags: ['aptitude > quant > percentagez'] },
    { name: 'Ghost ids', group: 'Quant', question_ids: [999999] },
    { name: 'Nothing', group: 'Quant' },
  ]);
  assert.deepEqual(r.map((x) => x.status), ['created', 'created', 'created', 'created', 'invalid', 'invalid', 'invalid']);
  assert.match((r[4] as any).errors[0], /Unknown tag "aptitude > quant > percentagez".*did you mean/);
  assert.match((r[5] as any).errors[0], /999999/);
  assert.match((r[6] as any).errors[0], /needs tags or question_ids/);
  // Retrying the same batch never duplicates.
  const again = app.practice.create([{ name: 'Mock 1', group: 'Mock tests', mode: 'exam', question_ids: pct.slice(0, 10) }]);
  assert.deepEqual(again.map((x) => x.status), ['exists']);
  assert.equal((again[0] as any).id, (r[0] as any).id);

  const list = app.practice.list();
  const by = new Map(list.map((p) => [p.name, p]));
  assert.equal(by.get('Mock 1')!.questions, 10);
  assert.equal(by.get('Random quant')!.questions, 15, 'limit applied');
  assert.equal(by.get('Random quant')!.pool, 20, 'pool includes subtags');
  assert.equal(by.get('Percentages')!.questions, 12, 'limit above the pool: the pool');
  assert.deepEqual(by.get('Random quant')!.tags, ['aptitude/quant']);
  assert.equal(by.get('Mock 1')!.start_url, `${ORIGIN}/practice/${by.get('Mock 1')!.id}/start`);
  assert.equal(by.get('Mock 1')!.runs, 0);
  assert.equal(by.get('Mock 1')!.last_run, null);
  // Listed by group, then position.
  assert.deepEqual(list.map((p) => p.name), ['Mock 1', 'Random quant', 'Percentages', 'Due reviews']);
  // Groups keep the order they were created in, not alphabetical ("Review" after "Quant" after "Mock tests").
  app.practice.create([{ name: 'Later', group: 'A first alphabetically', mode: 'srs' }]);
  assert.equal(app.practice.list().at(-1)!.name, 'Later');
});

test('practice sets: every start is a fresh session; last run and run count follow the answers', () => {
  const { app, pct } = bank();
  const [{ id }] = app.practice.create([{ name: 'Mock 1', group: 'Mocks', mode: 'exam', question_ids: pct.slice(0, 6), time_limit_s: 600 }]) as any[];
  const a = app.practice.start(id);
  const b = app.practice.start(id);
  assert.notEqual(a.session_id, b.session_id, 'retakeable: a new session each time');
  assert.equal(a.questions.length, 6);
  assert.equal(a.time_limit_s, 600);
  assert.equal(a.url, `${ORIGIN}/study/${a.session_id}`);
  // Answer 4 of the second run, 3 correctly.
  const qs = b.questions.map((q: any) => q.id as number);
  for (const [i, qid] of qs.slice(0, 4).entries())
    app.study.submit({ question_id: qid, session_id: b.session_id, response: { value: i < 3 }, shown_at: Date.now() - 3000, time_ms: 3000 });
  const p = app.practice.get(id);
  assert.equal(p.runs, 1, 'only runs with answers count');
  assert.deepEqual({ answered: p.last_run!.answered, correct: p.last_run!.correct }, { answered: 4, correct: 3 });
  assert.equal(p.last_run!.session_id, b.session_id);
});

test('practice sets: update, move between groups, reorder, delete keeps past runs, tag renames keep working', () => {
  const { app, pct, avg } = bank();
  const r = app.practice.create([
    { name: 'A', group: 'G1', tags: ['aptitude > quant > percentages'], limit: 5 },
    { name: 'B', group: 'G1', tags: ['aptitude > quant > averages'] },
    { name: 'C', group: 'G1', question_ids: avg.slice(0, 3) },
  ]) as any[];
  const [a, b, c] = r.map((x) => x.id as number);
  // Clear the limit (null), rename, change mode.
  const u = app.practice.update(a, { limit: null, name: 'A2', mode: 'exam', time_limit_s: 300 });
  assert.equal(u.name, 'A2');
  assert.equal(u.limit, undefined);
  assert.equal(u.mode, 'exam');
  assert.equal(u.questions, 12, 'exam default 30, capped by the pool');
  assert.throws(() => app.practice.update(b, { name: 'A2' }), /already exists/);
  assert.throws(() => app.practice.update(b, { tags: ['nope > nothing'] }), /Unknown tag/);
  // Reorder within the group.
  app.practice.reorder([c, a, b]);
  assert.deepEqual(app.practice.list({ group: 'G1' }).map((p) => p.id), [c, a, b]);
  // Move to another group: goes to its end.
  app.practice.update(b, { group: 'G2' });
  assert.deepEqual(app.practice.list({ group: 'G2' }).map((p) => p.id), [b]);
  // Delete keeps the run and its answers.
  const run = app.practice.start(c);
  const q0 = run.questions[0].id as number;
  app.study.submit({ question_id: q0, session_id: run.session_id, response: { value: true }, shown_at: Date.now() - 2000, time_ms: 2000 });
  app.practice.delete(c);
  assert.throws(() => app.practice.get(c), /not found/);
  assert.equal((app.db.prepare('SELECT COUNT(*) n FROM attempts WHERE session_id = ?').get(run.session_id) as any).n, 1);
  // Renaming a tag doesn't break a set (stored by id).
  const tid = app.tags.resolve('aptitude > quant > percentages').tag_id!;
  app.tags.rename(tid, 'percentage problems');
  const after = app.practice.get(a);
  assert.deepEqual(after.tags, [app.tags.resolve('aptitude > quant > percentage problems').path], 'shows the new name');
  assert.equal(app.practice.start(a).questions.length, 12);
  void pct;
});

test('session clock: a time limit runs from the first time a session is opened, not from when it was made', () => {
  const { app, pct } = bank();
  const s = app.study.startSession({ mode: 'exam', question_ids: pct.slice(0, 5), time_limit_s: 1800 });
  // Made a week ago (e.g. by an agent), never opened.
  const weekAgo = Date.now() - 7 * 864e5;
  app.db.prepare('UPDATE sessions SET started_at = ? WHERE id = ?').run(weekAgo, s.session_id);
  const opened = app.study.loadSession(s.session_id);
  assert.ok(Date.now() - opened.started_at < 5000, 'the countdown starts now');
  const again = app.study.loadSession(s.session_id);
  assert.equal(again.started_at, opened.started_at, 'and stays put on later loads');
});

test('MCP: practice set tools, scopes, links and undo', async () => {
  const { app, pct } = bank();
  const { client, call } = await mcp(app);
  const names = (await client.listTools()).tools.map((t) => t.name);
  for (const t of ['create_practice_sets', 'list_practice_sets', 'update_practice_set', 'delete_practice_set']) assert.ok(names.includes(t), t);
  const created = await call('create_practice_sets', {
    items: [
      { name: 'Quant Mock 1', group: 'Mock Tests', mode: 'exam', question_ids: pct.slice(0, 10), time_limit_s: 1800 },
      { name: 'Deductive Logic', group: 'Reasoning', tags: ['aptitude > reasoning > deductive logic'], limit: 40 },
    ],
  });
  assert.equal(created.error, false, JSON.stringify(created.data));
  const [r0] = created.data.results;
  assert.equal(r0.status, 'created');
  assert.equal(r0.start_url, `${ORIGIN}/practice/${r0.id}/start`);
  assert.equal(created.data.page, `${ORIGIN}/practice`);
  const listed = await call('list_practice_sets', { group: 'Mock Tests' });
  assert.deepEqual(listed.data.sets.map((s: any) => s.name), ['Quant Mock 1']);
  const upd = await call('update_practice_set', { id: r0.id, changes: { time_limit_s: 1500 } });
  assert.equal(upd.data.time_limit_s, 1500);
  // Read-only tokens can list but not change.
  const ro = await mcp(app, ['socrates.read']);
  assert.equal((await ro.call('list_practice_sets')).error, false);
  assert.ok(!(await ro.client.listTools()).tools.some((t) => t.name === 'create_practice_sets'));
  // Agent-created sets can be reverted from Agent activity.
  const audit = app.db.prepare(`SELECT id FROM audit_log WHERE tool = 'create_practice_sets' ORDER BY id DESC LIMIT 1`).get() as { id: number };
  app.revert(audit.id);
  assert.equal(app.practice.list().length, 0);
  const del = await call('delete_practice_set', { id: 9999 });
  assert.equal(del.error, true);
});

test('HTTP: the page API lists, creates, reorders and starts sets', async () => {
  const { app, pct } = bank();
  const { ui } = createServers(app, loadConfig({}), { owner: null, verifyToken: null });
  const req = (path: string, method = 'GET', body?: unknown) =>
    ui.request(`http://localhost:4321/api${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { host: 'localhost:4321', 'content-type': 'application/json' } }, { remoteAddress: '127.0.0.1' });
  const c = await (await req('/practice-sets', 'POST', [{ name: 'One', group: 'G', question_ids: pct.slice(0, 3) }, { name: 'Two', group: 'G', question_ids: pct.slice(3, 6) }])).json();
  assert.deepEqual(c.results.map((r: any) => r.status), ['created', 'created']);
  const [one, two] = c.results.map((r: any) => r.id);
  await req('/practice-sets/order', 'PUT', { ids: [two, one] });
  const list = await (await req('/practice-sets')).json();
  assert.deepEqual(list.items.map((p: any) => p.name), ['Two', 'One']);
  const start = await (await req(`/practice-sets/${one}/start`, 'POST', {})).json();
  assert.equal(start.questions.length, 3);
  assert.equal((await req(`/practice-sets/${one}`, 'PATCH', { name: 'One!' })).status, 200);
  assert.equal((await req(`/practice-sets/${two}`, 'DELETE')).status, 200);
  assert.deepEqual((await (await req('/practice-sets')).json()).items.map((p: any) => p.name), ['One!']);
});

test('removing blank auto-submitted answers leaves mastery, difficulty and review cards as if they never happened', () => {
  const play = (withBlanks: boolean) => {
    const { app, pct, avg } = bank();
    const answer = (qid: number, ok: boolean, time = 3000) =>
      app.study.submit({ question_id: qid, response: { value: ok }, shown_at: Date.now() - time, time_ms: time }) as any;
    const blanks: number[] = [];
    answer(pct[0], true);
    if (withBlanks) for (const q of pct.slice(1, 6)) blanks.push(answer(q, false, 0).attempt_id); // the expired exam
    answer(pct[1], true);
    answer(avg[0], false);
    answer(pct[2], true);
    answer(pct[1], true);
    return { app, blanks, pct };
  };
  const clean = play(false);
  const dirty = play(true);
  const r = dirty.app.study.removeAttempts(dirty.blanks);
  assert.equal(r.removed, 5);
  assert.equal(r.questions, 5);
  const ability = (app: App) => (app.db.prepare('SELECT t.path, a.theta, a.n FROM ability a JOIN tags t ON t.id = a.tag_id ORDER BY t.path').all() as any[]).map((x) => [x.path, +x.theta.toFixed(9), x.n]);
  assert.deepEqual(ability(dirty.app), ability(clean.app), 'tag mastery as if the blanks never happened');
  const qstate = (app: App) => (app.db.prepare('SELECT id, irt_b, irt_n FROM questions ORDER BY id').all() as any[]).map((x) => [x.id, x.irt_b == null ? null : +x.irt_b.toFixed(9), x.irt_n]);
  assert.deepEqual(qstate(dirty.app), qstate(clean.app), 'question difficulty too');
  const cards = (app: App) => (app.db.prepare('SELECT question_id, state, reps, lapses FROM srs_cards ORDER BY question_id').all() as any[]).map((x) => [x.question_id, x.state, x.reps, x.lapses]);
  assert.deepEqual(cards(dirty.app), cards(clean.app), 'review cards: blank-only questions are new again, others replayed');
  assert.equal((dirty.app.db.prepare('SELECT COUNT(*) n FROM attempts').get() as any).n, (clean.app.db.prepare('SELECT COUNT(*) n FROM attempts').get() as any).n);
  // The latest answer can still be undone afterwards.
  const last = (dirty.app.db.prepare('SELECT MAX(id) id FROM attempts').get() as any).id;
  assert.doesNotThrow(() => dirty.app.study.undo(last));
});

test('the maintenance command: dry run lists, --apply backs up and removes only blank auto-submitted answers', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { spawnSync } = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'socrates-blank-'));
  const { openDb } = await import('../src/core/db.ts');
  const app = new App(join(dir, 'socrates.db'));
  app.tags.create('aptitude > quant');
  const ids = (app.questions.add([0, 1, 2].map((i) => ({ type: 'true_false', prompt: `Quant fact number ${i} about ${i * 13}`, correct: true, tags: ['aptitude > quant'] }))) as any[]).map((r) => r.id);
  const s = app.study.startSession({ mode: 'exam', question_ids: ids });
  app.study.submit({ question_id: ids[0], session_id: s.session_id, response: { value: true }, shown_at: Date.now() - 4000, time_ms: 4000 });
  app.study.submit({ question_id: ids[1], session_id: s.session_id, response: { value: false }, shown_at: Date.now(), time_ms: 0 });
  app.study.submit({ question_id: ids[2], session_id: s.session_id, response: { value: false }, shown_at: Date.now(), time_ms: 0 });
  app.db.close();
  const run = (...extra: string[]) => spawnSync(process.execPath, ['--no-warnings', 'src/maintenance/remove-blank-answers.ts', '--sessions', `${s.session_id}-${s.session_id}`, ...extra], {
    env: { ...process.env, SOCRATES_DATA: dir, SOCRATES_EMBEDDINGS: 'off' }, encoding: 'utf8',
  });
  const dry = run();
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /2 blank auto-submitted answers on 2 questions; 1 real answers kept/);
  assert.match(dry.stdout, /Dry run/);
  const applied = run('--apply');
  assert.equal(applied.status, 0, applied.stderr);
  assert.match(applied.stdout, /Backup: .*pre-remove-blank-answers/);
  assert.match(applied.stdout, /Removed 2 answers/);
  const db = openDb(join(dir, 'socrates.db'));
  assert.deepEqual((db.prepare('SELECT question_id, time_ms FROM attempts ORDER BY id').all() as any[]).map((x) => [x.question_id, x.time_ms]), [[ids[0], 4000]]);
  db.close();
});
