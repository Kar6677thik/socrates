import { test } from 'node:test';
import assert from 'node:assert/strict';
import { App } from '../src/core/app.ts';
import { Knowledge, Picker, guessChance } from '../src/core/picker.ts';

const DAY = 864e5;
const TOPICS = ['glacier', 'violin', 'mortgage', 'sourdough'];

/** 4 topics x 12 multiple-choice questions, right option first. */
function bank() {
  const app = new App(':memory:');
  const ids: Record<string, number[]> = {};
  for (const t of TOPICS) {
    app.tags.create(`stuff > ${t}`, { force: true, justification: 'test' });
    const added = app.questions.add(Array.from({ length: 12 }, (_, i) => ({
      type: 'mcq_single', prompt: `${t} question ${i}: what is ${t} fact ${i * 7}?`, options: ['a', 'b', 'c', 'd'].map((x) => `${x}${i}${t}`), correct: 0, tags: [`stuff > ${t}`], difficulty: 3,
    })));
    ids[t] = added.map((r: any) => r.id as number);
  }
  app.db.prepare(`UPDATE questions SET status = 'active'`).run();
  return { app, ids };
}
const say = (app: App, id: number, right: boolean, x: Record<string, unknown> = {}) =>
  app.study.submit({ question_id: id, response: { choice: right ? 0 : 1 }, shown_at: Date.now() - 9000, time_ms: 9000, ...x });
const age = (app: App, days: number) => app.db.prepare('UPDATE attempts SET answered_at = answered_at - ?').run(days * DAY);
const topicOf = (ids: Record<string, number[]>, id: number) => TOPICS.find((t) => ids[t].includes(id))!;

test('guess chance follows how many ways there are to be right by luck', () => {
  assert.equal(guessChance({ type: 'true_false' }), 0.5);
  assert.equal(guessChance({ type: 'mcq_single', options: 5 }), 0.2);
  assert.equal(guessChance({ type: 'mcq_multi', options: 5, correct: 2 }), 0.1);
  assert.ok(guessChance({ type: 'numeric' }) < 0.05);
});

test('a lucky guess counts for less than a sure answer, and comes back', () => {
  const { app, ids } = bank();
  for (const id of ids.glacier.slice(0, 5)) say(app, id, true, { confidence: 4 });
  for (const id of ids.violin.slice(0, 5)) say(app, id, true, { confidence: 1 });
  const k = new Knowledge(app.db, Date.now());
  const skill = (t: string) => k.topic((app.db.prepare('SELECT id FROM tags WHERE path = ?').get(`stuff/${t}`) as { id: number }).id).skill;
  assert.ok(skill('glacier') > skill('violin') + 0.1, `${skill('glacier')} vs ${skill('violin')}`);
  // Your own record moves how far each confidence level is trusted.
  assert.ok(k.trust[1] > 0.15 && k.trust[1] < k.trust[4]);

  // Someone whose guesses are often wrong: the right one is most likely luck.
  for (const id of ids.mortgage.slice(0, 9)) say(app, id, false, { confidence: 1 });
  age(app, 1);
  const all = new Picker(app.db, Date.now()).candidates(Object.values(ids).flat());
  const by = new Map(all.map((c) => [c.id, c]));
  assert.equal(by.get(ids.violin[0])!.reason, 'fix');
  assert.match(by.get(ids.violin[0])!.text, /guess/);
  assert.notEqual(by.get(ids.glacier[0])!.reason, 'fix');
});

test('adaptive brings back mistakes, favours weak topics and says why', () => {
  const { app, ids } = bank();
  app.updateSettings({ new_per_day: 100 });
  for (const id of ids.glacier.slice(0, 6)) say(app, id, true, { confidence: 4 });
  for (const id of ids.violin.slice(0, 6)) say(app, id, false, { confidence: 4 });
  age(app, 2);
  const s = app.study.startSession({ mode: 'adaptive', limit: 16 });
  assert.equal(s.questions.length, 16);
  assert.ok(s.questions.every((q) => q.why?.text), 'every question has a reason');
  const missed = s.questions.filter((q) => q.why!.kind === 'fix');
  assert.ok(missed.length >= 3 && missed.every((q) => ids.violin.includes(q.id)));
  assert.match(missed[0].why!.text, /sure/);
  const fresh = s.questions.filter((q) => q.why!.kind === 'weak' || q.why!.kind === 'explore').map((q) => topicOf(ids, q.id));
  assert.ok(new Set(fresh).size >= 3, `new questions cover several topics: ${fresh}`);
  assert.ok(!fresh.includes('glacier'), 'not the topic already known');
  assert.equal(Object.values(s.mix).reduce((a, b) => a + b, 0), 16);
  // The reasons survive reopening the session.
  assert.deepEqual(app.study.loadSession(s.session_id).questions.map((q) => q.why), s.questions.map((q) => q.why));
});

test('weak mode leaves strong topics out; exams stay spread and give no reasons', () => {
  const { app, ids } = bank();
  for (const id of ids.glacier.slice(0, 6)) say(app, id, true, { confidence: 4 });
  for (const id of ids.violin.slice(0, 6)) say(app, id, false);
  age(app, 1);
  const weak = app.study.startSession({ mode: 'weak', limit: 8 });
  assert.ok(weak.questions.length && weak.questions.every((q) => ids.violin.includes(q.id)));
  const exam = app.study.startSession({ mode: 'exam', limit: 12 });
  const n = TOPICS.map((t) => exam.questions.filter((q) => ids[t].includes(q.id)).length);
  assert.deepEqual(n, [3, 3, 3, 3]);
  assert.ok(exam.questions.every((q) => q.why === undefined));
});

test('a missed question comes back once, without moving mastery or accuracy', () => {
  const { app, ids } = bank();
  const s = app.study.startSession({ mode: 'adaptive', limit: 5 });
  const [a, b] = s.questions;
  say(app, b.id, true, { session_id: s.session_id });
  assert.equal(app.study.again(s.session_id, b.id), null, 'nothing to retry when right');
  say(app, a.id, false, { session_id: s.session_id });
  assert.equal(app.study.again(s.session_id, a.id)!.why.kind, 'again');
  assert.equal(app.study.loadSession(s.session_id).questions.filter((q) => q.id === a.id).length, 1, 'still there after a reload');

  const theta = () => app.db.prepare('SELECT tag_id, theta, n FROM ability ORDER BY tag_id').all();
  const before = theta();
  const second = say(app, a.id, true, { session_id: s.session_id, time_ms: 500, confidence: 4 });
  assert.deepEqual(theta(), before);
  assert.ok(second.rating! <= 3, 'never rated Easy');
  assert.equal(app.study.again(s.session_id, a.id), null, 'only once');
  const sum = app.study.sessionSummary(s.session_id) as { answered: number; correct: number };
  assert.deepEqual([sum.answered, sum.correct], [2, 1]);
  // Re-grading a second try, and replaying history, leave mastery alone too.
  app.study.grade(second.attempt_id, { score: 0, grader: 'self' });
  assert.deepEqual(theta(), before);
  const third = say(app, ids.glacier[11] === a.id || ids.glacier[11] === b.id ? ids.violin[11] : ids.glacier[11], true);
  app.study.removeAttempts([third.attempt_id]);
  assert.deepEqual(theta(), before);

  for (const mode of ['exam', 'practice']) {
    const x = app.study.startSession({ mode, limit: 5 });
    say(app, x.questions[0].id, false, { session_id: x.session_id });
    assert.equal(app.study.again(x.session_id, x.questions[0].id), null, mode);
  }
});
