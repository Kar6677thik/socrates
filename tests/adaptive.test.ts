// Adaptive shared tests: people of known ability take them, and the path and the result have to fit. Then the rules
// around them: nothing about levels leaks, answering twice is harmless, and the questions never reach the owner.
process.env.SOCRATES_EMBEDDINGS ??= 'off';
process.env.SOCRATES_SHARE_ORIGIN = 'https://tests.example.com';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { App } from '../src/core/app.ts';
import { type Asked, type Item, ceiling, knows, levels, next } from '../src/core/share-adapt.ts';
import { ShareError, guessScore } from '../src/core/share-run.ts';
import { openShareDb } from '../src/core/share-db.ts';
import { rng } from '../src/core/expr.ts';
import { commit, exportJson, upload } from '../src/core/importer.ts';
import { buildMcpServer } from '../src/mcp/server.ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const TOPICS = ['purchasing', 'stock', 'pricing', 'invoices', 'planning', 'vendors', 'contracts', 'services', 'reports', 'warehouse'];

// ---------------------------------------------------------------- Simulated people

const BANK: Item[] = TOPICS.flatMap((topic) => [1, 2, 3, 4, 5].flatMap((level) => Array.from({ length: 6 }, (_, k) => ({ topic, level, guess: k % 2 ? 0.25 : 1 / 6 }))));
type Person = (q: Item, rand: () => number) => number;
const ability = (of: (topic: string) => number): Person => (q, rand) => (rand() < knows(of(q.topic), q.level) || rand() < q.guess ? 1 : 0);
const luck: Person = (q, rand) => (rand() < q.guess ? 1 : 0);

function take(who: Person, rand: () => number, earlier: Asked[][] = [], n = 30): Asked[] {
  const now: Asked[] = [];
  while (now.length < n) { const i = next(BANK, { earlier, now }, rand)!; now.push({ i, score: who(BANK[i], rand) }); }
  return now;
}
const crowd = (who: Person, n = 30, size = 60) => Array.from({ length: size }, (_, s) => { const now = take(who, rng(s * 7919 + 1), [], n); return { now, r: levels(BANK, { earlier: [], now })! }; });
const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
const share = <T>(xs: T[], f: (x: T) => boolean) => mean(xs.map((x) => (f(x) ? 1 : 0)));
const asked = (now: Asked[]) => now.map((x) => BANK[x.i].level);

test('every run starts with the basics, climbs one level at a time, covers the topics first and repeats nothing', () => {
  for (const [who, n] of [[ability(() => 6), 30], [ability(() => 3), 30], [luck, 30], [ability(() => 4), 12]] as [Person, number][])
    for (const { now } of crowd(who, n, 20)) {
      const lv = asked(now), topics = now.map((x) => BANK[x.i].topic);
      assert.deepEqual(lv.slice(0, 2), [1, 1]);
      lv.forEach((l, i) => assert.ok(i === 0 || l <= Math.max(...lv.slice(0, i)) + 1, `jumps in ${lv}`));
      assert.equal(new Set(now.map((x) => x.i)).size, n, 'no question twice');
      assert.equal(new Set(topics.slice(0, 10)).size, 10, 'each topic once before any comes again');
      topics.forEach((t, i) => assert.ok(i === 0 || t !== topics[i - 1], 'never the same topic twice in a row'));
      // A level opens only after two right answers at the one below it.
      for (let l = 2; l <= 5; l++) { const at = lv.indexOf(l); if (at > 0) assert.ok(now.slice(0, at).filter((x) => BANK[x.i].level === l - 1 && x.score >= 0.8).length >= 2, `${lv}`); }
    }
});

test('people end up at their own level, and the score puts them in order', () => {
  const beginner = crowd(ability(() => 1.3)), middle = crowd(ability(() => 3.5)), expert = crowd(ability(() => 6)), guesser = crowd(luck);
  assert.ok(share(expert, (x) => x.r.level === 5) > 0.9, 'expert');
  assert.ok(share(expert, (x) => asked(x.now).indexOf(5) >= 0 && asked(x.now).indexOf(5) < 15) > 0.9, 'and gets expert questions within the first 15');
  assert.ok(share(beginner, (x) => x.r.level <= 2) === 1, 'beginner');
  assert.ok(mean(beginner.map((x) => mean(asked(x.now)))) < 1.7, 'and is asked mostly the basics');
  assert.ok(share(middle, (x) => x.r.level === 3) > 0.65 && share(middle, (x) => x.r.level >= 2 && x.r.level <= 4) === 1, 'intermediate');
  assert.ok(share(guesser, (x) => x.r.level === 1 && x.r.score < 0.12) > 0.95, 'guessing gets nobody anywhere');
  // Everyone's share of right answers is similar; the score is not.
  const order = [guesser, beginner, middle, expert].map((c) => mean(c.map((x) => x.r.score)));
  order.forEach((s, i) => assert.ok(i === 0 || s > order[i - 1] + 0.1, order.join(' < ')));
  for (const [c, truth] of [[beginner, 1.3], [middle, 3.5], [expert, 6]] as [typeof beginner, number][])
    assert.ok(Math.abs(mean(c.map((x) => x.r.score)) - mean(BANK.map((q) => knows(truth, q.level)))) < 0.06, 'the score is the share of the bank they know');
  const shy = levels(BANK, { earlier: [], now: take(() => 0, rng(5)) })!;
  assert.ok(shy.level === 1 && shy.score < 0.05, '"I don\'t know" throughout');
});

test('one weak topic shows, and gets more questions', () => {
  const c = crowd(ability((t) => (t === 'pricing' ? 1.5 : 6)), 30, 100);
  const of = (r: { topics: { topic: string; score: number; level: number | null }[] }, weak: boolean) => mean(r.topics.filter((t) => (t.topic === 'pricing') === weak).map((t) => t.score));
  assert.ok(share(c, (x) => x.r.topics.toSorted((a, b) => a.score - b.score)[0].topic === 'pricing') > 0.7, 'the weakest in the result');
  assert.ok(mean(c.map((x) => of(x.r, false))) - mean(c.map((x) => of(x.r, true))) > 0.25);
  assert.ok(mean(c.map((x) => x.now.filter((a) => BANK[a.i].topic === 'pricing').length)) > 4.2, 'an even split would give it 3');
});

test('coming back: starts from the level reached, with questions not seen before, and can outgrow an old result', () => {
  const who = ability(() => 5.5);
  for (let s = 0; s < 25; s++) {
    const rand = rng(s + 100), first = take(who, rand), second = take(who, rand, [first]);
    assert.ok(asked(second)[0] >= 4, `starts at ${asked(second)[0]}`);
    const seen = new Set(first.map((x) => x.i));
    assert.equal(second.filter((x) => seen.has(x.i)).length, 0);
  }
  // Many runs: the questions near this person's level run out, and only then do the longest unseen ones return.
  const runs: Asked[][] = [], rand = rng(9);
  for (let k = 0; k < 14; k++) runs.unshift(take(who, rand, runs));
  assert.ok(runs.every((r) => r.length === 30 && new Set(r.map((x) => x.i)).size === 30));
  const grown = Array.from({ length: 30 }, (_, s) => { const r = rng(s + 500), old = take(ability(() => 1.3), r), now = take(ability(() => 5), r, [old]); return levels(BANK, { earlier: [old], now })!.level; });
  assert.ok(share(grown, (l) => l >= 4) > 0.8, `a beginner who has learned it: ${grown}`);
});

test('odd banks: one topic, missing levels, variants, fewer questions than asked for', () => {
  const rand = rng(3), all = (bank: Item[], n: number) => { const now: Asked[] = []; for (let i; now.length < n && (i = next(bank, { earlier: [], now }, rand)) !== null; ) now.push({ i, score: 1 }); return now; };
  assert.equal(all([1, 2, 3].map((level) => ({ topic: 'a', level, guess: 0 })), 10).length, 3);
  const gaps: Item[] = [3, 5].flatMap((level) => Array.from({ length: 5 }, () => ({ topic: 'a', level, guess: 0 })));
  assert.deepEqual(all(gaps, 4).map((x) => gaps[x.i].level), [3, 3, 5, 5], 'the lowest there is, then the next there is');
  assert.equal(ceiling(gaps, { earlier: [], now: [] }), 3);
  const twins: Item[] = [{ topic: 'a', level: 1, guess: 0, group: 'g' }, { topic: 'a', level: 1, guess: 0, group: 'g' }, { topic: 'a', level: 1, guess: 0 }];
  for (let k = 0; k < 20; k++) { const two = all(twins, 2).map((x) => x.i); assert.ok(two.includes(2), 'variants of one question do not meet in a run while others are left'); }
  assert.equal(levels(BANK, { earlier: [], now: [] }), null);
});

test('the value of a guess', () => {
  const o = (n: number) => Array.from({ length: n }, (_, i) => `o${i}`);
  assert.equal(guessScore('mcq_single', { options: o(4) }), 0.25);
  assert.equal(guessScore('mcq_multi', { options: o(4), correct: [0, 1] }), 1 / 6);
  assert.ok(Math.abs(guessScore('mcq_multi', { options: o(5), correct: [0, 1, 2] }) - 0.3) < 1e-9, 'partial credit counts');
  assert.equal(guessScore('true_false', { correct: true }), 0.5);
});

// ---------------------------------------------------------------- The real thing

const WORDS = 'amber birch cedar delta ember fjord grove harbor island jungle karst lagoon meadow nectar orchid pebble quartz ravine summit tundra umber valley willow xenon yarrow zephyr'.split(' ');
/** 10 topics x 5 levels x 3 questions, for sharing only. The right option always starts with "right". */
function makeBank(path: string) {
  const app = new App(path), rand = rng(11);
  const some = (n: number) => Array.from({ length: n }, () => WORDS[Math.floor(rand() * WORDS.length)]).join(' ');
  app.tags.create('mm');
  for (const t of TOPICS) app.tags.create(`mm > ${t}`);
  const items = TOPICS.flatMap((t) => [1, 2, 3, 4, 5].flatMap((difficulty) => [0, 1, 2].map((k) => ({
    ...(k === 2 ? { type: 'mcq_multi', correct: [1, 3] } : { type: 'mcq_single', correct: 1 }), prompt: `${some(9)}?`, options: [`no ${some(2)}`, `right ${some(2)}`, `never ${some(2)}`, `right also ${some(2)}`],
    difficulty, explanation: 'SECRET', tags: [`mm > ${t}`],
  }))));
  const ids: number[] = [];
  for (let i = 0; i < items.length; i += 50) for (const r of app.questions.add(items.slice(i, i + 50), { status: 'shared' }) as any[]) { assert.equal(r.status, 'created', JSON.stringify(r)); ids.push(r.id); }
  app.db.close();
  return ids;
}
const newPath = () => join(mkdtempSync(join(tmpdir(), 'socrates-adaptive-')), 'socrates.db');
const made = newPath(), ids = makeBank(made);
function bank(path = newPath()) {
  copyFileSync(made, path);
  return { app: new App(path), ids };
}
const PERSON = (n: number) => `person-${String(n).padStart(12, '0')}`;
function open(app: App, input: Record<string, unknown> = {}) {
  const d = app.shares.create({ title: 'MM', tags: ['mm'], adaptive: true, limit: 12, ...input });
  const { test: t, password } = app.shares.newPassword(d.id);
  const token = t.url!.split('/t/')[1];
  return { id: d.id, t, token, start: (n: number, name = `P${n}`): Promise<any> => app.shares.runs.start(token, { test: t.title, password, name, person: PERSON(n) }) };
}
const right = (q: any) => (q.type === 'mcq_single' ? { choice: q.spec.options.findIndex((o: string) => /^right (?!also)/.test(o)) } : { choices: q.spec.options.flatMap((o: string, i: number) => (/^right/.test(o) ? [i] : [])) });
/** Answer until the end. */
function finish(app: App, token: string, run: any, how: (q: any) => unknown): any {
  for (let r = run; ; ) { if (r.phase === 'done') return r; r = app.shares.runs.answer(token, run.key, r.question.id, how(r.question)); }
}
const at = <T>(ms: number, fn: () => T): T => { const real = Date.now; Date.now = () => real() + ms; try { return fn(); } finally { Date.now = real; } };
const code = (c: string) => (e: unknown) => e instanceof ShareError && e.code === c;

test('a run: one question at a time, nothing about levels until the end, then a level for each topic', async () => {
  const { app } = bank();
  const { id, t, token, start } = open(app);
  assert.deepEqual([t.questions, t.bank, t.adaptive, t.attempts], [12, 150, true, 0]);
  const s = await start(1);
  for (let r: any = s, n = 1; r.phase !== 'done'; n++) {
    const { key: _, ...sent } = r;
    assert.deepEqual(Object.keys(sent).sort(), ['deadline', 'name', 'now', 'of', 'phase', 'question', 'started_at', 'timed', 'title']);
    assert.deepEqual([Object.keys(sent.question).sort(), sent.question.id, sent.of], [['id', 'prompt', 'spec', 'type'], n, 12]);
    for (const k of Object.keys(sent.question.spec)) assert.ok(['options', 'shuffle', 'seen', 'count'].includes(k), k);
    assert.ok(!/SECRET|difficulty|level|topic|150/.test(JSON.stringify(sent).replace(/"prompt":"[^"]*"/, '')));
    assert.deepEqual((app.shares.runs.run(token, s.key) as any).question, r.question, 'reloading shows the same question');
    r = app.shares.runs.answer(token, s.key, n, right(r.question));
  }
  const r: any = app.shares.runs.run(token, s.key);
  assert.deepEqual([r.level, r.right, r.of, r.planned, r.level_before, r.can_retry, r.questions.length], ['Expert', 12, 12, 12, null, true, 12]);
  assert.ok(r.score > 0.9 && r.topics.length === 10 && r.topics.every((x: any) => x.level));
  assert.ok(r.questions.every((q: any) => q.result.score === 1 && q.result.explanation === 'SECRET'));
  // Someone who knows nothing, and says so.
  const none: any = finish(app, token, await start(2), () => null);
  assert.deepEqual([none.level, none.right, none.blank], ['Basics', 0, 12]);
  assert.ok(none.score < 0.1);
  const res: any = app.shares.results(id);
  assert.deepEqual(res.runs.map((x: any) => [x.name, x.level, x.correct, x.answered, x.person_try]), [['P1', 'Expert', 12, 12, 1], ['P2', 'Basics', 0, 12, 1]]);
  assert.equal(res.questions.reduce((n: number, q: any) => n + q.of, 0), 24);
  assert.ok(res.questions[0].score === 0 && res.questions.at(-1).score === null, 'most missed first, never asked last');
  assert.deepEqual(res.bank.map((b: any) => b.levels), TOPICS.map(() => [3, 3, 3, 3, 3]));
  assert.equal((app.shares.runReview(id, res.runs[0].id) as any).level, 'Expert');
});

test('answering twice, late, out of turn or with rubbish never skips or marks a question wrongly', async () => {
  const { app } = bank();
  const { token, start, id } = open(app, { limit: 3, time_limit_s: 600 });
  const runs = app.shares.runs, s = await start(1);
  const two: any = runs.answer(token, s.key, 1, right(s.question));
  assert.equal(two.question.id, 2);
  for (const again of [right(s.question), null, { choice: 0 }]) assert.deepEqual((runs.answer(token, s.key, 1, again) as any).question, two.question, 'a repeat changes nothing');
  for (const n of [3, 0, -1, '2', null, undefined, 1.5]) assert.deepEqual((runs.answer(token, s.key, n, null) as any).question, two.question);
  for (const bad of [undefined, 'x', 7, { choices: 'x' }, { nothing: 1 }, { choice: 'a'.repeat(6000) }]) assert.throws(() => runs.answer(token, s.key, 2, bad), code('invalid'), JSON.stringify(bad));
  assert.throws(() => runs.answer(token, 'nope', 2, null), code('no_run'));
  assert.throws(() => runs.save(token, s.key, { 1: { choice: 0 } }), code('invalid'), 'answers cannot be replaced afterwards');
  assert.deepEqual((runs.run(token, s.key) as any).question, two.question);
  // Time runs out: it is marked on what was answered.
  const late: any = at(700_000, () => runs.answer(token, s.key, 2, right(two.question)));
  assert.deepEqual([late.phase, late.of, late.right, late.planned, late.time_ms], ['done', 1, 1, 3, 600_000]);
  // Ending early, and ending at once.
  const b = await start(2);
  runs.answer(token, b.key, 1, right(b.question));
  const early: any = runs.submit(token, b.key, undefined);
  assert.deepEqual([early.of, early.questions.length, early.level], [1, 1, 'Basics']);
  const c = await start(3), nothing: any = runs.submit(token, c.key, {});
  assert.deepEqual([nothing.level, nothing.score, nothing.of, nothing.topics], [null, 0, 0, []]);
  // A closed tab is settled when the owner looks.
  const d = await start(4);
  runs.answer(token, d.key, 1, right(d.question));
  const seen: any = at(700_000, () => app.shares.results(id));
  assert.equal(seen.runs.find((x: any) => x.name === 'P4').answered, 1);
  // A fixed test does not take single answers.
  const fixed = open(app, { title: 'Fixed', adaptive: false });
  const f = await fixed.start(1);
  assert.equal(f.questions.length, 12);
  assert.throws(() => runs.answer(fixed.token, f.key, 1, null), code('invalid'));
});

test('the same link again: known by browser, never by name; new questions, and the last level shown', async () => {
  const { app } = bank();
  const { token, start, id } = open(app);
  const first = finish(app, token, await start(1, 'Ravi'), right);
  const again = await start(1, 'Ravi');
  const stranger = await start(2, 'Ravi');
  const level = (prompt: string) => (app.db.prepare('SELECT difficulty FROM questions WHERE prompt = ?').get(prompt) as any).difficulty;
  assert.ok(level(again.question.prompt) >= 4, 'carries on');
  assert.equal(level(stranger.question.prompt), 1, 'someone else with the same name starts at the beginning');
  const second = finish(app, token, again, right);
  const prompts = new Set(first.questions.map((q: any) => q.prompt));
  assert.ok(second.questions.every((q: any) => !prompts.has(q.prompt)));
  assert.equal(second.level_before, 'Expert');
  finish(app, token, stranger, () => null);
  assert.deepEqual((app.shares.results(id) as any).runs.filter((x: any) => x.level === 'Expert').map((x: any) => x.person_try).sort(), [1, 2]);
});

test('answers wait when asked to; limits; a fixed test keeps its own', async () => {
  const { app, ids } = bank();
  const { token, start, id } = open(app, { answers: 'never', limit: 2 });
  const r = finish(app, token, await start(1), right);
  assert.equal(r.questions, null);
  assert.ok(!JSON.stringify(r).includes('SECRET'));
  assert.equal((app.shares.runReview(id, 1) as any).questions.length, 2, 'the owner sees them');
  assert.equal((app.shares.preview({ tags: ['mm'], adaptive: true }) as any).questions, 30);
  assert.deepEqual((app.shares.preview({ tags: ['mm'], adaptive: true }) as any).levels, [30, 30, 30, 30, 30]);
  assert.equal(app.shares.preview({ question_ids: ids.slice(0, 5), adaptive: true }).questions, 5);
  const many = Array.from({ length: 201 }, (_, i) => i + 1);
  assert.throws(() => app.shares.preview({ question_ids: many }), /at most 200/);
  assert.doesNotThrow(() => app.shares.preview({ question_ids: many, adaptive: true }));
});

test('a test shared before adaptive ones existed keeps working, with its runs', async () => {
  const path = newPath();
  const { app } = bank(path);
  const old = open(app, { title: 'Old', adaptive: undefined, limit: 3 });
  const done = await old.start(1), half = await old.start(2);
  app.shares.runs.submit(old.token, done.key, Object.fromEntries(done.questions.map((q: any) => [q.id, right(q)])));
  app.shares.runs.save(old.token, half.key, { [half.questions[0].id]: right(half.questions[0]) });
  const before = JSON.stringify([app.shares.runs.run(old.token, done.key), app.shares.results(old.id)]);
  // Back to how the file looked in the version before.
  app.shares.sdb.exec('DROP INDEX shared_runs_person; ALTER TABLE shared_runs DROP COLUMN asked; ALTER TABLE shared_runs DROP COLUMN levels; ALTER TABLE shared_tests DROP COLUMN adaptive; PRAGMA user_version = 1;');
  app.shares.close();
  const taker = openShareDb(app.shares.path, { taker: true }); // either process may be the one that migrates
  assert.equal((taker.prepare('SELECT adaptive FROM shared_tests').get() as any).adaptive, null);
  assert.equal(JSON.stringify([app.shares.runs.run(old.token, done.key), app.shares.results(old.id)]), before);
  const r: any = app.shares.runs.submit(old.token, half.key, undefined);
  assert.deepEqual([r.phase, r.right, r.of, 'level' in r], ['done', 1, 3, false]);
  taker.close();
  // Rolling back: the version before only needs user_version set back, as the new columns are extra.
  app.shares.close();
  const raw = new DatabaseSync(app.shares.path);
  raw.prepare('INSERT INTO shared_runs(test_id, key_hash, name, person_hash, started_at, deadline, seed) VALUES(?,?,?,?,?,?,?)').run(old.id, 'k', 'n', 'p', 1, 2, 3);
  raw.close();
});

// ---------------------------------------------------------------- Questions kept for sharing

test('questions for sharing only never reach the owner: study, counts, gaps, recommendations, library', () => {
  const { app, ids } = bank();
  const [mine] = app.questions.add([{ type: 'true_false', prompt: 'My own question about the moon and its tides', correct: true, tags: ['mm > stock'] }]) as any[];
  const h = app.stats.home();
  assert.deepEqual([h.counts.active, h.counts.drafts, h.unseen], [1, 0, 1]);
  for (const mode of ['srs', 'adaptive', 'weak', 'practice', 'exam']) assert.deepEqual(app.study.startSession({ mode, limit: 50 }).questions.map((q: any) => q.id), [mine.id], mode);
  assert.equal(app.study.startSession({ mode: 'practice', question_ids: ids.slice(0, 5) }).questions.length, 0);
  assert.deepEqual((app.stats.coverageGaps(50) as any[]).map((x) => [x.path, x.questions]), [['mm/stock', 1]], 'tags used only for sharing are not gaps');
  assert.ok(!JSON.stringify(app.stats.recommendations()).match(/vendors|pricing/));
  assert.equal(app.questions.search({}).total, 1);
  assert.equal(app.questions.search({ status: ['shared'] }).total, 150);
  const tag = app.tags.tree().find((t) => t.path === 'mm/stock')!;
  assert.deepEqual([tag.questions, (tag as any).sharing_only], [1, 15]);
  assert.equal(app.tags.tree().find((t) => t.path === 'mm')!.subtree_questions, 1);
  // A reviewed question that moves over takes its card out of the counts.
  app.questions.setStatus([mine.id], 'shared');
  assert.deepEqual([app.stats.home().unseen, app.stats.home().due], [0, 0]);
});

test('duplicates are looked for on the same side only; export and import keep the two apart', async () => {
  const { app } = bank();
  const q = { type: 'mcq_single', prompt: 'Which document confirms that goods arrived at the plant?', options: ['Goods receipt', 'Invoice', 'Quotation'], correct: 0, tags: ['mm > stock'] };
  const add = (status: 'active' | 'shared') => (app.questions.add([q], { status }) as any[])[0].status;
  assert.deepEqual([add('shared'), add('active'), add('shared'), add('active')], ['created', 'created', 'duplicate', 'duplicate']);
  assert.match(JSON.stringify(app.questions.add([{ type: 'flashcard', prompt: 'x', back: 'y', tags: ['mm'] }], { status: 'shared' })), /cannot be used in shared tests/);
  const [card] = app.questions.add([{ type: 'flashcard', prompt: 'Front', back: 'Back', tags: ['mm'] }]) as any[];
  assert.throws(() => app.questions.setStatus([card.id], 'shared'), /cannot be used/);

  const copy = new App(':memory:');
  const up = upload('socrates.json', Buffer.from(JSON.stringify(exportJson(app.db))));
  await commit(copy, up.token);
  const count = (a: App) => a.db.prepare('SELECT status, COUNT(*) n FROM questions GROUP BY status ORDER BY status').all().map((r: any) => [r.status, r.n]);
  assert.deepEqual(count(copy), count(app), 'a restore does not put other people\'s questions into the owner\'s practice');
});

test('MCP: an agent can fill a bank and prepare the test, but not put anything into the owner\'s practice', async () => {
  const app = new App(':memory:');
  const server = buildMcpServer(app);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test-agent', version: '1' });
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown>) => { const r: any = await client.callTool({ name, arguments: args }); return { error: !!r.isError, data: JSON.parse(r.content[0].text) }; };
  await call('create_tags', { items: [{ path: 'mm > stock' }, { path: 'mm > price' }] });
  const q = (k: number, tag: string, difficulty: number) => ({ type: 'mcq_single', prompt: `${WORDS.slice(k, k + 7).join(' ')}?`, options: [`right ${k}`, `no ${k}`], correct: 0, difficulty, tags: [tag] });
  const made = await call('add_questions', { sharing_only: true, items: [q(0, 'mm > stock', 1), q(7, 'mm > price', 2)] });
  const ids = made.data.results.map((r: any) => r.id);
  assert.ok(made.data.results.every((r: any) => r.question_status === 'shared'));
  const draft = (await call('add_questions', { items: [q(14, 'mm > stock', 3)] })).data.results[0];
  assert.equal(draft.question_status, 'draft');
  for (const id of [ids[0], draft.id]) assert.match(JSON.stringify((await call('set_question_status', { ids: [id], status: 'active' })).data), /Only the user/);
  assert.equal((await call('set_question_status', { ids: [draft.id], status: 'shared' })).data.changed, 1);
  app.revert(app.auditLog(1)[0].id);
  assert.equal(app.questions.get(draft.id)!.status, 'draft', 'and it can be undone');
  assert.match(JSON.stringify((await call('set_question_status', { ids: [draft.id], status: 'active' })).data), /Only the user/);
  assert.equal((await call('search_questions', {})).data.total, 1);
  assert.equal((await call('search_questions', { status: ['shared'] })).data.total, 2);
  const t = (await call('create_shared_test', { title: 'Bank', tags: ['mm'], adaptive: true, limit: 2 })).data;
  assert.deepEqual([t.status, t.url, t.questions, t.bank], ['draft', null, 2, 2], 'the owner still has to open it');
  const res = (await call('get_shared_test_results', { id: t.id })).data;
  assert.deepEqual([res.questions, res.bank], [[], [{ topic: 'stock', levels: [1, 0, 0, 0, 0] }, { topic: 'price', levels: [0, 1, 0, 0, 0] }]]);
});
