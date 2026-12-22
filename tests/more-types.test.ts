process.env.SOCRATES_EMBEDDINGS ??= 'off';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { App } from '../src/core/app.ts';
import { buildMcpServer } from '../src/mcp/server.ts';
import { autoGrade, publicSpec, QTYPES, type QType } from '../src/core/qtypes.ts';
import { TYPE_DOCS } from '../src/core/qtype-docs.ts';
import { evaluate, fillTemplate, instantiate } from '../src/core/expr.ts';
import { drillItems, GENERATORS } from '../src/core/drills.ts';
import { compareWords } from '../src/core/words.ts';
import { runSql } from '../src/core/coderun.ts';
import { tryQuestion } from '../src/core/tryout.ts';

const setup = () => { const app = new App(':memory:'); app.tags.create('Topic'); return app; };
const add = async (app: App, q: Record<string, unknown>) => {
  const [r] = await app.questions.addAsync([{ tags: ['topic'], ...q }]);
  assert.equal(r.status, 'created', JSON.stringify(r));
  return (r as any).id as number;
};
const invalid = (app: App, q: Record<string, unknown>) => { const v = app.questions.validate({ tags: ['topic'], ...q }); assert.equal(v.ok, false, `should be refused: ${JSON.stringify(q)}`); return (v as any).errors.join(' '); };

test('formulas: arithmetic, functions, and nothing else', () => {
  assert.equal(evaluate('2 + 3 * 4 ^ 2 / 8 - 1'), 7);
  assert.equal(evaluate('-2 ^ 2'), -4);
  assert.equal(evaluate('2 ^ 3 ^ 2'), 512);
  assert.equal(evaluate('ncr(5, 2) + gcd(12, 18) + lcm(4, 6) + fact(4)'), 10 + 6 + 12 + 24);
  assert.equal(evaluate('a > 3 && b != 2 ? a : b', { a: 5, b: 1 }), 5);
  assert.equal(evaluate('0.1 + 0.2 == 0.3'), 1, 'float noise does not matter');
  assert.equal(evaluate('round(2.345, 2)'), 2.35);
  assert.equal(evaluate('-7 % 3'), 2);
  for (const bad of ['constructor', 'a.b', 'process', '2 +', '(1', '1 2', 'foo(1)', '"x"', 'a = 1', '__proto__', '('.repeat(200), '-'.repeat(400) + '1'])
    assert.throws(() => evaluate(bad, { a: 1 }), Error, bad);
});

test('every type is documented, its example is valid, and the documented answer earns full marks', async () => {
  const app = setup();
  assert.deepEqual(Object.keys(TYPE_DOCS).sort(), [...QTYPES].sort());
  for (const t of QTYPES) {
    const { example, answer } = TYPE_DOCS[t];
    const r: any = await tryQuestion(app.questions, { item: { type: t, ...example }, response: answer }, { runCode: true });
    assert.equal(r.valid, true, `${t}: ${JSON.stringify(r.errors)}`);
    if (answer !== undefined) assert.equal(r.result.score, 1, `${t}: ${JSON.stringify(r.result)}`);
  }
  const res = await app.questions.addAsync(QTYPES.map((t) => ({ type: t, ...TYPE_DOCS[t].example, tags: ['topic'] })));
  assert.deepEqual(res.filter((r) => r.status !== 'created'), []);
});

test('an empty answer never scores, and never crashes, for any type', () => {
  const app = setup();
  const empty: Partial<Record<QType, any>> = {
    parametric: { value: '', seed: 1 }, multi_part: { parts: [] }, categorize: { map: [] }, spot_error: { picks: [] }, table: { blanks: [] }, list_recall: { entries: [] },
    image_label: { map: [] }, constraint: { values: [] }, output: { text: '' }, parsons: { order: [], indents: [] }, dictation: { text: '' }, drill: { blanks: [], seed: 1 },
  };
  for (const [t, r] of Object.entries(empty)) {
    const v = app.questions.validate({ type: t, ...TYPE_DOCS[t as QType].example, tags: ['topic'] });
    assert.ok(v.ok);
    assert.equal(autoGrade(t as QType, v.spec, r, v.q.prompt)!.score, 0, t);
  }
});

test('answers are not in what the browser gets', () => {
  const show = (t: QType) => JSON.stringify(publicSpec(t, TYPE_DOCS[t].example, 5));
  assert.ok(!/formula|len \/ t/.test(show('parametric')));
  assert.ok(!show('list_recall').includes('Circular'));
  assert.ok(!show('table').includes('{{') && !show('table').includes('"7"'));
  assert.ok(!show('spot_error').includes('has finished') && !show('spot_error').includes('errors'));
  assert.ok(!show('constraint').includes('example') && !show('output').includes('expected') && !show('sql').includes('solution'));
  assert.ok(!/"answer"|"correct"/.test(show('multi_part')));
  assert.ok(!/"a":/.test(show('drill')));
});

test('changing numbers: same within a session, new in the next, graded on what was shown', async () => {
  const app = setup();
  const id = await add(app, { type: 'parametric', ...TYPE_DOCS.parametric.example, hints: ['Divide {{len}} by {{t}}.'] });
  const s1 = app.study.startSession({ mode: 'practice' });
  const q = s1.questions[0];
  assert.doesNotMatch(q.prompt, /\{\{/);
  assert.equal(app.study.loadSession(s1.session_id).questions[0].prompt, q.prompt, 'a reload keeps the numbers');
  const prompts = new Set([q.prompt]);
  for (let i = 0; i < 6; i++) prompts.add(app.study.startSession({ mode: 'practice' }).questions[0].prompt);
  assert.ok(prompts.size >= 4, 'other sessions get other numbers');
  const [, len, t] = q.prompt.match(/(\d+) m long passes a pole in (\d+) s/)!.map(Number);
  assert.equal(app.study.hint(id, 0, q.spec.seed), `Divide ${len} by ${t}.`);
  const right = app.study.submit({ session_id: s1.session_id, question_id: id, response: { value: String((len / t) * 3.6), seed: q.spec.seed }, shown_at: Date.now(), time_ms: 20000 });
  assert.equal(right.correct, true);
  assert.match(right.explanation!, new RegExp(`Speed = ${len} / ${t}`));
  const wrong = app.study.submit({ question_id: id, response: { value: '1', seed: q.spec.seed }, shown_at: Date.now(), time_ms: 20000 });
  assert.equal(wrong.correct, false);
  const [m] = app.stats.recentMistakes();
  assert.equal(m.prompt, q.prompt, 'mistakes show the numbers that were asked');
  assert.equal(Number(m.expected), wrong.answer.answer);
});

test('changing numbers: bad templates are refused with a reason', () => {
  const app = setup();
  const p = { type: 'parametric', prompt: 'What is {{a}} + {{b}}?', variables: [{ name: 'a', min: 1, max: 9 }, { name: 'b', min: 1, max: 9 }], formula: 'a + b' };
  assert.ok(app.questions.validate({ ...p, tags: ['t'] }).ok);
  assert.match(invalid(app, { ...p, prompt: 'What is {{c}}?' }), /not one of the variables/);
  assert.match(invalid(app, { ...p, formula: 'a + z' }), /unknown name "z"/);
  assert.match(invalid(app, { ...p, prompt: 'Fixed.' }), /same numbers/);
  assert.match(invalid(app, { ...p, constraints: ['a > 20'] }), /no values satisfy/);
  assert.match(invalid(app, { ...p, formula: 'a / (b - b)' }), /finite/);
  assert.match(invalid(app, { ...p, explanation: 'It is {{sum}}' }), /explanation/);
  assert.match(invalid(app, { ...p, variables: [{ name: 'a', min: 1, max: 9, expr: '2' }] }), /exactly one/);
  assert.equal(fillTemplate('$\\frac{{{a}}}{2}$ and {{= a * 2}}', { a: 3 }), '$\\frac{3}{2}$ and 6', 'works inside LaTeX braces');
  const v = instantiate([{ name: 'a', min: 0.5, max: 1.5, step: 0.25 }], [], 3).a as number;
  assert.ok(v >= 0.5 && v <= 1.5 && Number.isInteger(v * 4));
  // 22/7: two decimals are enough, one is not.
  const div = { ...p, prompt: '{{a}} / 7', variables: [{ name: 'a', choices: [22, 23] }], formula: 'a / 7' };
  const spec = (app.questions.validate({ ...div, tags: ['t'] }) as any).spec;
  const seed = [1, 2, 3, 4, 5, 6, 7, 8].find((s) => instantiate(spec.variables, [], s).a === 22)!;
  assert.equal(autoGrade('parametric', spec, { value: '3.14', seed })!.correct, true);
  assert.equal(autoGrade('parametric', spec, { value: '3.1', seed })!.correct, false);
  assert.equal(autoGrade('parametric', spec, { value: '22/7', seed })!.correct, true);
});

test('drills: every generator gives solvable, varied items at every level', () => {
  for (const g of GENERATORS)
    for (const level of [1, 2, 3])
      for (let seed = 1; seed <= 60; seed++) {
        const items = drillItems(g, level, 10, seed);
        assert.equal(items.length, 10);
        assert.ok(new Set(items.map((i) => i.q)).size >= 8, `${g} ${level} repeats itself`);
        for (const it of items) {
          assert.ok(it.ok(it.a), `${g} ${level}: ${it.q} refuses its own answer ${it.a}`);
          assert.ok(!it.ok('') && !it.ok('x'), `${g}: junk accepted`);
          assert.doesNotMatch(it.q + it.a, /NaN|undefined|Infinity/);
        }
      }
  assert.deepEqual(drillItems('tables', 2, 5, 9).map((i) => i.q), drillItems('tables', 2, 5, 9).map((i) => i.q));
  // A switch code really maps the input row to the output row.
  const it = drillItems('switch_challenge', 1, 3, 4)[0];
  const [from, to] = it.q.split('  →  [ ? ]  →  ').map((x) => x.split(' '));
  assert.deepEqual(it.a.split('').map((d) => from[Number(d) - 1]), to);
  // Any correct digit filling counts, a repeated digit does not.
  const swap = drillItems('digit_challenge', 1, 30, 2).find((x) => x.q.startsWith('▢ + ▢ + ▢'))!;
  assert.ok(swap.ok(swap.a.split('').reverse().join('')));
  assert.ok(!swap.ok(swap.a[0].repeat(3)));
});

test('partial credit: groups, errors, lists, tables, output, code lines, dictation', () => {
  const g = (t: QType, over: object, r: unknown) => autoGrade(t, { ...TYPE_DOCS[t].example, ...over }, r)!.score;
  assert.equal(g('categorize', {}, { map: [0, 1, 1, null] }), 0.5);
  assert.equal(g('spot_error', {}, { picks: [1], fixes: {} }), 0.5, 'found but not fixed');
  assert.equal(g('spot_error', {}, { picks: [0, 1, 2], fixes: { 1: 'has finished' } }), 0, 'clicking everything does not pay');
  assert.equal(g('spot_error', { errors: [] }, { picks: [], none: true }), 1);
  assert.equal(g('spot_error', { errors: [] }, { picks: [0] }), 0);
  assert.equal(g('list_recall', {}, { entries: ['mutual exclusion', 'Mutual Exclusion', 'starvation', 'circular wait'] }), 0.5, 'a repeat counts once');
  assert.equal(g('list_recall', { answers: ['a', 'b', 'c'], required: 2 }, { entries: ['c', 'a'] }), 1);
  assert.equal(g('list_recall', { answers: ['a', 'b', 'c', 'd'], in_order: true }, { entries: ['b', 'a', 'c', 'd'] }), 0.75);
  assert.equal(g('table', {}, { blanks: ['4', '0', '7', '9'] }), 0.75);
  assert.equal(g('output', {}, { text: '5\r\n7\n' }), 0.5);
  assert.equal(g('output', {}, { text: '5  \n6\n\n' }), 1, 'trailing space and newline are ignored');
  const py = TYPE_DOCS.parsons.answer as { order: number[]; indents: number[] };
  assert.equal(g('parsons', {}, { ...py, indents: py.indents.map(() => 0) }), 0.563, 'wrong indentation is half');
  assert.ok(g('parsons', {}, { order: [...py.order, 8], indents: [...py.indents, 0] }) < 1, 'a distractor costs');
  assert.equal(g('parsons', { language: 'c', lines: ['{', 'a;', '}', '}'] }, { order: [0, 1, 3, 2], indents: [0, 0, 0, 0] }), 1, 'identical lines are interchangeable');
  assert.equal(g('dictation', {}, { text: 'the meeting has been moved to tuesday afternoon' }), 0.875);
  const two = { parts: [{ type: 'numeric', prompt: 'x', answer: 1, points: 3 }, { type: 'true_false', prompt: 'y', correct: true }] };
  assert.equal(g('multi_part', two, { parts: [{ value: '1' }, { value: false }] }), 0.75, 'parts are weighted by points');
});

test('any valid answer counts, and the example must be one', () => {
  const app = setup();
  const q = TYPE_DOCS.constraint.example;
  const g = (values: string[]) => autoGrade('constraint', q, { values })!;
  assert.ok(g(['5', '4', '3']).correct && g(['2', '9', '5']).correct);
  assert.match((g(['4', '4', '7']).detail as any).why, /once/);
  assert.match((g(['4', '5', '2']).detail as any).why, /does not hold/);
  assert.match(invalid(app, { type: 'constraint', ...q, example: { a: 1, b: 2, c: 3 } }), /example does not work/);
});

test('multi-part: parts are checked like the type they are', () => {
  const app = setup();
  const q = (parts: unknown[], over = {}) => ({ type: 'multi_part', prompt: 'P', parts, ...over });
  assert.match(invalid(app, q([{ type: 'mcq_single', prompt: 'x', options: ['a', 'b'], correct: 4 }])), /parts\.0.*out of range/);
  assert.match(invalid(app, q([{ type: 'speaking', prompt: 'x' }])), /type must be one of/);
  assert.match(invalid(app, q([{ type: 'numeric', prompt: 'x', answer: 1, options: ['a'] }])), /parts\.0/);
  assert.match(invalid(app, q([{ type: 'numeric', prompt: 'x', answer: 1 }], { stimulus_mode: 'listen' })), /needs a stimulus/);
  const v = app.questions.validate({ ...q([{ type: 'cloze', prompt: 'It is {{c1::secret}}.' }]), tags: ['t'] }) as any;
  assert.ok(!JSON.stringify(publicSpec('multi_part', v.spec)).includes('secret'));
});

test('SQL: graded by result, with clear errors and no way out', async () => {
  const app = setup();
  const ex = TYPE_DOCS.sql.example as any;
  const id = await add(app, { type: 'sql', ...ex });
  const ask = (sql: string) => app.study.submitAsync({ question_id: id, response: { sql }, shown_at: Date.now(), time_ms: 30000 });
  assert.equal((await ask(ex.solution_sql)).correct, true);
  const inner = await ask('SELECT d.name, COUNT(*) FROM dept d JOIN emp e ON e.dept_id = d.id GROUP BY d.id');
  assert.equal(inner.score, 0, 'the inner join loses the empty department');
  assert.equal((inner.detail as any).verdict, 'wrong');
  const typo = await ask('SELEC 1');
  assert.match((typo.detail as any).error, /syntax error/);
  const file = process.execPath.replace(/\\/g, '/');
  for (const evil of ['DELETE FROM emp', 'DROP TABLE emp', "ATTACH 'x.db' AS x", "VACUUM INTO 'x.db'", 'PRAGMA table_info(emp)', 'CREATE TABLE z(a)', "SELECT load_extension('x')"])
    assert.equal((await runSql(ex.setup_sql, evil, null)).verdict, 'error', evil);
  for (const evil of [`ATTACH '${file}' AS x;`, "VACUUM INTO 'x.db';", 'PRAGMA hard_heap_limit = 0;'])
    assert.equal((await runSql(evil, 'SELECT 1', null)).setup_failed, true, evil);
  const endless = await runSql(ex.setup_sql, 'WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r) SELECT SUM(n) FROM r', null);
  assert.equal(endless.verdict, 'error');
  const big = await runSql(ex.setup_sql, 'SELECT hex(zeroblob(400000000))', null);
  assert.equal(big.verdict, 'error', 'memory is capped');
  const sorted = [ex.setup_sql, 'SELECT name FROM emp ORDER BY name DESC', 'SELECT name FROM emp ORDER BY name'] as const;
  assert.equal((await runSql(...sorted, true)).verdict, 'wrong_order');
  assert.equal((await runSql(...sorted, false)).verdict, 'right');
  // Broken or pointless solutions never get in, on add or on edit.
  const [bad, none] = await app.questions.addAsync([
    { type: 'sql', ...ex, prompt: 'Broken one', solution_sql: 'SELECT nope FROM emp', tags: ['topic'] },
    { type: 'sql', ...ex, prompt: 'Something with no rows at all', solution_sql: 'SELECT * FROM emp WHERE id > 99', tags: ['topic'] },
  ]) as any[];
  assert.match(bad.errors[0], /no such column/);
  assert.match(none.errors[0], /no rows/);
  await assert.rejects(app.questions.updateAsync(id, { solution_sql: 'SELECT nope FROM emp' }), /no such column/);
});

test('speaking: scored from the transcript, or left for a grade', async () => {
  const app = setup();
  const rep = await add(app, { type: 'speaking', ...TYPE_DOCS.speaking.example });
  const open = await add(app, { type: 'speaking', prompt: 'Describe your last project.', speak_mode: 'respond', rubric: [{ criterion: 'Clear structure', points: 1 }] });
  const say = (id: number, transcript: string, seconds = 10) => app.study.submit({ question_id: id, response: { transcript, seconds }, shown_at: Date.now(), time_ms: 12000 });
  const ok = say(rep, 'Please send me the updated file before noon');
  assert.equal(ok.grade_status, 'auto');
  assert.equal(ok.correct, true);
  assert.equal(say(rep, 'please send the file').score, 0.5);
  assert.equal(say(rep, '').grade_status, 'pending', 'nothing transcribed: the user grades it');
  say(open, 'um I built a a queue you know and it worked', 5);
  const p = app.study.pendingGrades();
  assert.equal(p.length, 2);
  assert.equal(p[0].needs_self_grade, true);
  assert.deepEqual(p[1].speech, { words: 11, seconds: 5, wpm: 132, fillers: 2 });
  assert.equal(p[1].response, 'um I built a a queue you know and it worked');
  assert.equal(compareWords("I've got 5 files, okay?", 'ive got five files okay').accuracy, 0.8);
  assert.equal(compareWords('Well-known fact.', 'well known fact').accuracy, 1);
});

test('MCP: type guide, trying a question out, and the new fields', async () => {
  const app = setup();
  const [a, b] = InMemoryTransport.createLinkedPair();
  await buildMcpServer(app).connect(a);
  const client = new Client({ name: 'test-agent', version: '1' });
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown> = {}) => { const r: any = await client.callTool({ name, arguments: args }); return { error: !!r.isError, data: JSON.parse(r.content[0].text) }; };
  const guide = await call('get_question_types');
  assert.equal(guide.data.types.length, QTYPES.length);
  // Every example goes through the tool's own input schema unchanged.
  const dry = await call('add_questions', { dry_run: true, items: guide.data.types.map((t: any) => ({ ...t.example, tags: ['topic'] })) });
  assert.deepEqual(dry.data.summary, { would_create: QTYPES.length }, JSON.stringify(dry.data.results.filter((r: any) => r.status !== 'would_create')));
  const ex = guide.data.types.find((t: any) => t.type === 'parametric').example;
  const t = await call('test_question', { item: ex });
  assert.equal(t.data.other_runs.length, 3);
  const g = await call('test_question', { item: ex, seed: t.data.seed, response: { value: String(t.data.answer.answer) } });
  assert.equal(g.data.result.score, 1);
  assert.equal((await call('test_question', { item: { type: 'parametric', prompt: 'x' } })).data.valid, false);
  assert.equal((await call('test_question', {})).error, true);
  const js = await call('test_question', { item: { type: 'code', ...TYPE_DOCS.code.example }, response: TYPE_DOCS.code.answer });
  assert.equal(js.data.result.grade_status, 'pending', 'agents cannot run code on the server');
  assert.equal(app.db.prepare('SELECT COUNT(*) n FROM attempts').get()!.n, 0);
  assert.equal(app.questions.search({}).total, 0, 'nothing was saved');
});
