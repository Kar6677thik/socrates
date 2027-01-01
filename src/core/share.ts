// Shared tests: a mock test other people take from a link, without an account. Each one is a frozen copy of its
// questions, so later edits never change a test that is already out. Nothing here touches the owner's attempts,
// schedule, mastery or rewards: takers' answers live only in shared_runs.
//
// What a taker's browser receives before submitting must not give the answer away. publicSpec() alone is not enough:
// the owner's UI shuffles in the browser, so ordering items arrive in the right order, matching pairs line up, and so
// on. Every run therefore gets its own server-side scramble, and answers are translated back before grading.
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { z } from 'zod';
import { type DB, now, tx } from './db.ts';
import type { Questions, Question } from './questions.ts';
import type { PracticeSets } from './practice.ts';
import type { Study } from './study.ts';
import { RESPONSES, autoGrade, publicPrompt, publicSpec, revealAnswer, QTYPES, type GradeResult, type QType } from './qtypes.ts';
import { mixSeed, rng } from './expr.ts';
import { links } from './links.ts';

/**
 * Left out of shared tests. code and sql would run strangers' programs on the server; short_answer, flashcard and
 * speaking need someone to grade them; a dictation has to send its text to the browser to be spoken.
 */
export const NOT_SHAREABLE: Partial<Record<QType, string>> = {
  code: 'would run other people\'s code on this server',
  sql: 'would run other people\'s queries on this server',
  short_answer: 'needs someone to grade it',
  speaking: 'needs someone to grade it',
  flashcard: 'is rated by the person themselves',
  dictation: 'its text has to be sent to the browser to be spoken',
};
export const SHAREABLE_TYPES = QTYPES.filter((t) => !NOT_SHAREABLE[t]);

export const SHARE_LIMITS = { questions: 200, runs: 500, name: 40, text: 5000, graceMs: 15_000, untimedMs: 7 * 864e5 } as const;
const DAY = 864e5;

const AnswersWhen = z.enum(['after', 'closed', 'never']);
const settings = {
  title: z.string().trim().min(1).max(120).describe('Shown to everyone who opens the link'),
  intro: z.string().trim().max(2000).describe('Instructions shown before the start (markdown)'),
  time_limit_s: z.number().int().min(30).max(6 * 3600).describe('Countdown per person; the server enforces it'),
  attempts: z.number().int().min(0).max(100).describe('Tries per person (default 1; 0 = unlimited)'),
  answers: AnswersWhen.describe('When people see the right answers and explanations: after they submit (default), once the test is closed, or never. Their score and topic breakdown always show'),
};
export const SharedTestInput = z.object({
  title: settings.title.optional().describe('Default: the practice set\'s name'),
  intro: settings.intro.optional(),
  practice_set_id: z.number().int().positive().optional().describe('Take the questions from this practice set'),
  question_ids: z.array(z.number().int().positive()).min(1).max(SHARE_LIMITS.questions).optional().describe('Or exactly these questions'),
  tags: z.array(z.string().min(1)).min(1).max(20).optional().describe('Or questions from these tags, subtags included'),
  limit: z.number().int().min(1).max(SHARE_LIMITS.questions).optional().describe('How many questions; spread evenly over the topics when there are more. Everyone gets the same ones'),
  time_limit_s: settings.time_limit_s.nullable().optional().describe('Countdown per person. Default: the practice set\'s; null = none'),
  attempts: settings.attempts.optional(),
  answers: settings.answers.optional(),
  expires_in_days: z.number().min(0.01).max(365).nullable().optional().describe('The link stops working after this (default 30; null = never)'),
  shuffle: z.boolean().optional().describe('Each person gets the questions in their own order (default true)'),
}).strict();
export type SharedTestInput = z.infer<typeof SharedTestInput>;

export const SharedTestPatch = z.object({
  title: settings.title.optional(),
  intro: settings.intro.nullable().optional(),
  time_limit_s: settings.time_limit_s.nullable().optional(),
  attempts: settings.attempts.optional(),
  answers: settings.answers.optional(),
  expires_in_days: z.number().min(0.01).max(365).nullable().optional().describe('Counted from now; null = never'),
  closed: z.boolean().optional().describe('true: nobody new can start; false: open again'),
}).strict();

interface Frozen { qid: number; type: QType; prompt: string; spec: any; explanation: string | null; topic: string; difficulty: number }
interface TestRow {
  id: number; token: string; title: string; intro: string | null; practice_set_id: number | null; items: string; time_limit_s: number | null;
  answers: z.infer<typeof AnswersWhen>; attempts: number; shuffle: number; created_by: string; created_at: number; expires_at: number | null; closed_at: number | null;
}
interface RunRow {
  id: number; test_id: number; key_hash: string; name: string; person_hash: string; started_at: number; deadline: number;
  submitted_at: number | null; seed: number; answers: string; score: number | null; results: string | null;
}
interface ItemScore { score: number; answered: boolean }

/** An error the taker should read. */
export class ShareError extends Error {
  status: 400 | 403 | 404 | 409;
  code: string;
  constructor(status: 400 | 403 | 404 | 409, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// ---------------------------------------------------------------- Scrambling

/** shown[i] = original[p[i]]; null = shown as it is; an array of these for the parts of a multi_part question. */
export type Scramble = number[] | null | { parts: Scramble[] };

function permutation(n: number, rand: () => number): number[] {
  const a = [...Array(n).keys()];
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** The field of the public view whose order would give something away. */
const SCRAMBLED: Partial<Record<QType, string>> = { mcq_single: 'options', mcq_multi: 'options', matching: 'rights', image_label: 'rights', ordering: 'items', categorize: 'items', parsons: 'pool' };

export function scrambleFor(type: QType, view: any, rand: () => number): Scramble {
  if (type === 'multi_part') return { parts: view.parts.map((p: any) => scrambleFor(p.type, p.spec, rand)) };
  const field = SCRAMBLED[type];
  if (!field || ((type === 'mcq_single' || type === 'mcq_multi') && view.shuffle === false)) return null;
  const p = permutation(view[field].length, rand);
  // Never start solved: an ordering left untouched counts as blank, so nobody should have to leave it as it is.
  return type === 'ordering' && p.every((v, i) => v === i) ? [...p.slice(1), p[0]] : p;
}

/** `seen` tells the page the order to show; the same field in the review keeps the order the person answered in. */
function applyScramble(type: QType, view: any, s: Scramble): any {
  if (s === null) return view;
  if (!Array.isArray(s)) return { ...view, parts: view.parts.map((p: any, i: number) => ({ ...p, spec: applyScramble(p.type, p.spec, s.parts[i]) })) };
  const field = SCRAMBLED[type]!;
  return { ...view, [field]: s.map((i) => view[field][i]), seen: s.map((_, i) => i) };
}
function reviewView(type: QType, view: any, s: Scramble): any {
  if (s === null) return view;
  if (!Array.isArray(s)) return { ...view, parts: view.parts.map((p: any, i: number) => ({ ...p, spec: reviewView(p.type, p.spec, s.parts[i]) })) };
  return { ...view, seen: s };
}

/** A response given against the scrambled view, in terms of the original question. */
export function unscramble(type: QType, r: any, s: Scramble): any {
  if (!Array.isArray(s)) return r; // shown as it is (the parts of a multi_part answer are translated one by one)
  const at = (v: unknown) => (Number.isInteger(v) ? s[v as number] ?? -1 : -1);
  switch (type) {
    case 'mcq_single': return { ...r, choice: r.choice === null ? null : at(r.choice) };
    case 'mcq_multi': return { ...r, choices: r.choices.map(at) };
    case 'matching':
    case 'image_label': return { ...r, map: r.map.map((v: number | null) => (v === null ? null : at(v))) };
    case 'ordering':
    case 'parsons': return { ...r, order: r.order.map(at) };
    case 'categorize': {
      const map: (number | null)[] = s.map(() => null);
      s.forEach((orig, i) => { map[orig] = r.map[i] ?? null; });
      return { ...r, map };
    }
    default: return r;
  }
}

/** Everything that depends on who is taking the test, derived from the run's seed. */
function personal(it: Frozen, index: number, runSeed: number) {
  const seed = mixSeed(runSeed, index + 1);
  const view = publicSpec(it.type, it.spec, seed, it.prompt);
  const s = scrambleFor(it.type, view, rng(mixSeed(seed, 77)));
  // The seed is what the numbers were made from; the browser has no use for it and the server keeps its own.
  const shown = 'seed' in view ? { ...view, seed: 0 } : view;
  return { seed, scramble: s, view: shown, prompt: publicPrompt(it.type, it.prompt, it.spec, seed) };
}

/** A stored answer in original terms, or null when it was left blank or makes no sense. */
function readAnswer(it: Frozen, raw: unknown, p: ReturnType<typeof personal>): any {
  if (raw === null || typeof raw !== 'object') return null;
  const withSeed = it.type === 'parametric' || it.type === 'drill' ? { ...raw, seed: p.seed } : raw;
  const parsed = RESPONSES[it.type].safeParse(withSeed);
  if (!parsed.success) return null;
  if (it.type !== 'multi_part') return unscramble(it.type, parsed.data, p.scramble);
  // Parts are validated one by one: a malformed part is a blank part.
  const parts = it.spec.parts.map((x: any, i: number) => {
    const r = RESPONSES[x.type as QType].safeParse((parsed.data as any).parts[i]);
    return r.success ? unscramble(x.type, r.data, (p.scramble as { parts: Scramble[] }).parts[i]) : null;
  });
  return { parts };
}

// ---------------------------------------------------------------- Helpers

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const cleanName = (s: unknown) => String(s ?? '').normalize('NFKC').replace(/\p{C}/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, SHARE_LIMITS.name).trim();
const nameKey = (s: string) => s.toLowerCase();
const RIGHT = 0.8; // the same line the exam review draws between right and wrong

function tooLong(v: unknown): boolean {
  if (typeof v === 'string') return v.length > SHARE_LIMITS.text;
  return v !== null && typeof v === 'object' ? Object.values(v).some(tooLong) : false;
}

const MEDIA = /(?<![\w.:-])\/media\/([a-f0-9]{32}\.[a-z]+)/g;

export class Shares {
  db: DB;
  questions: Questions;
  study: Study;
  practice: PracticeSets;
  constructor(db: DB, questions: Questions, study: Study, practice: PracticeSets) {
    this.db = db;
    this.questions = questions;
    this.study = study;
    this.practice = practice;
  }

  // ======================================================================== Owner side

  /** Which questions a shared test would get, and what is left out and why. Saves nothing. */
  preview(raw: unknown) {
    const { picked, leftOut, available, missing } = this.select(SharedTestInput.parse(raw));
    return { questions: picked.length, available, left_out: leftOut, ...(missing.length ? { not_found: missing } : {}), topics: countBy(this.freeze(picked).map((f) => f.topic)) };
  }

  private select(input: SharedTestInput) {
    const sources = [input.practice_set_id, input.question_ids, input.tags].filter((x) => x !== undefined).length;
    if (sources !== 1) throw new Error('Give exactly one of: practice_set_id, question_ids or tags (invalid input).');
    const set = input.practice_set_id ? this.practice.definition(input.practice_set_id) : null;
    for (const t of input.tags ?? []) if (!this.questions.tags.resolve(t).tag_id) throw new Error(`Tag "${t}" not found.`);
    const ids = this.study.poolIds(
      set ? { mode: 'practice', tag_ids: set.tag_ids, question_ids: set.question_ids, types: set.types, difficulty: set.difficulty } : { mode: 'practice', tags: input.tags, question_ids: input.question_ids },
    );
    const have = new Set(ids);
    const missing = (input.question_ids ?? []).filter((id) => !have.has(id));
    // Chosen questions keep the order they were given in.
    const all = this.questions.getMany(input.question_ids ? [...new Set(input.question_ids)].filter((id) => have.has(id)) : ids);
    const usable = all.filter((q) => !NOT_SHAREABLE[q.type]);
    const leftOut = Object.entries(countBy(all.filter((q) => NOT_SHAREABLE[q.type]).map((q) => q.type))).map(([type, count]) => ({ type, count, why: NOT_SHAREABLE[type as QType]! }));
    const want = Math.min(SHARE_LIMITS.questions, input.limit ?? (set ? set.limit ?? (set.mode === 'exam' ? 30 : SHARE_LIMITS.questions) : SHARE_LIMITS.questions));
    return { set, picked: usable.length > want ? evenly(usable, want) : usable, leftOut, available: usable.length, missing };
  }

  /** Copies of the questions, each under a short topic name for the score breakdown. */
  private freeze(qs: Question[]): Frozen[] {
    const names = new Map((this.db.prepare('SELECT path, name FROM tags WHERE merged_into_id IS NULL').all() as { path: string; name: string }[]).map((t) => [t.path, t.name]));
    const paths = qs.map((q) => (q.tags[0]?.path ?? '').split('/'));
    // Topics are the first level at which the questions differ: "Percentages" in a quant test, "Quant" in a mixed one.
    let common = 0;
    while (paths.length && paths.every((p) => p.length > common && p[common] === paths[0][common])) common++;
    return qs.map((q, i) => {
      const path = paths[i].slice(0, common + 1).join('/');
      return { qid: q.id, type: q.type, prompt: q.prompt, spec: q.spec, explanation: q.explanation, topic: names.get(path) ?? (path.split('/').pop() || 'General'), difficulty: q.difficulty };
    });
  }

  create(raw: unknown, actor = 'user') {
    if (!links.sharedTest('x')) throw new Error('Sharing cannot be used yet: this server has no public address for shared tests (SOCRATES_SHARE_PORT and SOCRATES_SHARE_ORIGIN).');
    const input = SharedTestInput.parse(raw);
    const { set, picked, leftOut, missing } = this.select(input);
    if (!picked.length) throw new Error(leftOut.length ? 'None of these questions can be shared: invalid selection. Code, SQL, written, spoken, dictation and flashcard questions are left out.' : 'No questions found for this test.');
    if (missing.length) throw new Error(`Question ids not found, or not active: ${missing.slice(0, 20).join(', ')}`);
    const title = input.title ?? set?.name;
    if (!title) throw new Error('A title must be given.');
    const limit = input.time_limit_s === undefined ? set?.time_limit_s ?? null : input.time_limit_s;
    const days = input.expires_in_days === undefined ? 30 : input.expires_in_days;
    const t = now();
    const info = this.db
      .prepare(`INSERT INTO shared_tests(token, title, intro, practice_set_id, items, time_limit_s, answers, attempts, shuffle, created_by, created_at, expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(randomBytes(18).toString('base64url'), title, input.intro || null, set?.id ?? null, JSON.stringify(this.freeze(picked)), limit, input.answers ?? 'after', input.attempts ?? 1, input.shuffle === false ? 0 : 1, actor, t, days === null ? null : Math.round(t + days * DAY));
    return { ...this.get(Number(info.lastInsertRowid)), left_out: leftOut };
  }

  private row(id: number): TestRow {
    const r = this.db.prepare('SELECT * FROM shared_tests WHERE id = ?').get(id) as TestRow | undefined;
    if (!r) throw new Error(`Shared test ${id} not found.`);
    return r;
  }

  private describe(r: TestRow) {
    this.settle(r);
    const items = JSON.parse(r.items) as Frozen[];
    const s = this.db.prepare('SELECT COUNT(*) started, COUNT(submitted_at) finished, AVG(score) average FROM shared_runs WHERE test_id = ?').get(r.id) as { started: number; finished: number; average: number | null };
    return {
      id: r.id, title: r.title, intro: r.intro, url: links.sharedTest(r.token) ?? null, status: this.status(r), questions: items.length, time_limit_s: r.time_limit_s,
      attempts: r.attempts, answers: r.answers, shuffle: !!r.shuffle, practice_set_id: r.practice_set_id, created_by: r.created_by, created_at: r.created_at, expires_at: r.expires_at, closed_at: r.closed_at,
      started: s.started, finished: s.finished, average: s.average === null ? null : +s.average.toFixed(3),
    };
  }

  get(id: number) { return this.describe(this.row(id)); }

  list() {
    return (this.db.prepare('SELECT * FROM shared_tests ORDER BY id DESC').all() as unknown as TestRow[]).map((r) => this.describe(r));
  }

  update(id: number, raw: unknown) {
    const r = this.row(id);
    const p = SharedTestPatch.parse(raw);
    const t = now();
    const set: Record<string, string | number | null> = {};
    if (p.title !== undefined) set.title = p.title;
    if (p.intro !== undefined) set.intro = p.intro || null;
    if (p.time_limit_s !== undefined) set.time_limit_s = p.time_limit_s;
    if (p.attempts !== undefined) set.attempts = p.attempts;
    if (p.answers !== undefined) set.answers = p.answers;
    if (p.expires_in_days !== undefined) set.expires_at = p.expires_in_days === null ? null : Math.round(t + p.expires_in_days * DAY);
    if (p.closed !== undefined) set.closed_at = p.closed ? r.closed_at ?? t : null;
    const keys = Object.keys(set);
    if (keys.length) this.db.prepare(`UPDATE shared_tests SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => set[k]), id);
    return this.get(id);
  }

  /** Removes the test and everyone's results; the link stops working at once. */
  delete(id: number) {
    this.row(id);
    this.db.prepare('DELETE FROM shared_tests WHERE id = ?').run(id);
    return { deleted: id };
  }

  /** Remove one person's run, e.g. to give them another try. */
  deleteRun(id: number, runId: number) {
    if (!this.db.prepare('DELETE FROM shared_runs WHERE id = ? AND test_id = ?').run(runId, id).changes) throw new Error(`Run ${runId} not found.`);
    return { deleted: runId };
  }

  results(id: number) {
    const r = this.row(id);
    const test = this.describe(r);
    const items = JSON.parse(r.items) as Frozen[];
    const rows = this.db.prepare('SELECT * FROM shared_runs WHERE test_id = ? ORDER BY submitted_at IS NULL, score DESC, submitted_at - started_at').all(id) as unknown as RunRow[];
    const done = rows.filter((x) => x.submitted_at !== null).map((x) => JSON.parse(x.results!) as ItemScore[]);
    return {
      test,
      runs: rows.map((x) => ({ id: x.id, name: x.name, started_at: x.started_at, submitted_at: x.submitted_at, time_ms: x.submitted_at === null ? null : x.submitted_at - x.started_at, score: x.score, correct: x.results ? (JSON.parse(x.results) as ItemScore[]).filter((s) => s.score >= RIGHT).length : null })),
      questions: items
        .map((it, i) => ({
          n: i + 1, question_id: it.qid, question_url: links.question(it.qid), type: it.type, topic: it.topic, prompt: publicPrompt(it.type, it.prompt, it.spec, 1),
          right: done.filter((d) => d[i].score >= RIGHT).length, blank: done.filter((d) => !d[i].answered).length, of: done.length,
          score: done.length ? +(done.reduce((s, d) => s + d[i].score, 0) / done.length).toFixed(3) : null,
        }))
        .sort((a, b) => (a.score ?? 0) - (b.score ?? 0) || a.n - b.n),
    };
  }

  /** One person's answers, for the owner. */
  runReview(id: number, runId: number) {
    const r = this.row(id);
    this.settle(r);
    const run = this.db.prepare('SELECT * FROM shared_runs WHERE id = ? AND test_id = ?').get(runId, id) as RunRow | undefined;
    if (!run) throw new Error(`Run ${runId} not found.`);
    if (run.submitted_at === null) throw new Error('This run is not finished yet, so it cannot be opened.');
    return this.review(r, run, true);
  }

  // ======================================================================== Public side

  private status(r: TestRow, at = now()): 'open' | 'closed' | 'expired' {
    return r.closed_at !== null ? 'closed' : r.expires_at !== null && r.expires_at <= at ? 'expired' : 'open';
  }

  private byToken(token: string): TestRow {
    const r = /^[\w-]{10,64}$/.test(token) ? (this.db.prepare('SELECT * FROM shared_tests WHERE token = ?').get(token) as TestRow | undefined) : undefined;
    if (!r) throw new ShareError(404, 'not_found', 'This link does not work. It may have been removed.');
    return r;
  }

  info(token: string) {
    const r = this.byToken(token);
    return { title: r.title, intro: r.intro === null ? null : scopeMedia(r.intro, token), status: this.status(r), questions: (JSON.parse(r.items) as Frozen[]).length, time_limit_s: r.time_limit_s, attempts: r.attempts, answers: r.answers, expires_at: r.expires_at };
  }

  /** Whether an uploaded image is part of this test; nothing else in the library is reachable. */
  hasMedia(token: string, file: string): boolean {
    const r = this.byToken(token);
    return [...`${r.items}${r.intro ?? ''}`.matchAll(MEDIA)].some((m) => m[1] === file);
  }

  /** `person` is a random id the browser keeps, to hold people to their number of tries. */
  start(token: string, input: { name?: unknown; person?: unknown }) {
    const name = cleanName(input?.name);
    if (!name) throw new ShareError(400, 'name', 'Enter your name.');
    const person = String(input?.person ?? '');
    if (!/^[\w-]{16,64}$/.test(person)) throw new ShareError(400, 'invalid', 'Reload the page and try again.');
    return tx(this.db, () => {
      const r = this.byToken(token);
      const at = now();
      const status = this.status(r, at);
      if (status !== 'open') throw new ShareError(403, status, status === 'closed' ? 'This test is closed.' : 'This test has ended.');
      const rows = this.db.prepare('SELECT name, person_hash FROM shared_runs WHERE test_id = ?').all(r.id) as { name: string; person_hash: string }[];
      if (rows.length >= SHARE_LIMITS.runs) throw new ShareError(403, 'full', 'This test has reached the number of people it can take.');
      const personHash = sha(`${r.id}:${person}`);
      if (r.attempts > 0) {
        if (rows.filter((x) => x.person_hash === personHash).length >= r.attempts) throw new ShareError(409, 'used', r.attempts === 1 ? 'You have already taken this test.' : `You have used all ${r.attempts} tries.`);
        if (rows.filter((x) => nameKey(x.name) === nameKey(name)).length >= r.attempts) throw new ShareError(409, 'name_used', `Someone called ${name} has already taken this test. If that was not you, add a last name or initial.`);
      }
      const key = randomBytes(24).toString('base64url');
      const deadline = r.time_limit_s ? at + r.time_limit_s * 1000 : Math.min(r.expires_at ?? Infinity, at + SHARE_LIMITS.untimedMs);
      this.db.prepare('INSERT INTO shared_runs(test_id, key_hash, name, person_hash, started_at, deadline, seed) VALUES(?,?,?,?,?,?,?)').run(r.id, sha(key), name, personHash, at, deadline, randomInt(1, 2 ** 32 - 1));
      return { key, ...this.run(token, key) };
    });
  }

  private runRow(r: TestRow, key: string): RunRow {
    const run = key ? (this.db.prepare('SELECT * FROM shared_runs WHERE key_hash = ? AND test_id = ?').get(sha(key), r.id) as RunRow | undefined) : undefined;
    if (!run) throw new ShareError(404, 'no_run', 'This attempt was not found.');
    return run;
  }

  /** The questions while taking the test, or the result once it is in. */
  run(token: string, key: string) {
    const r = this.byToken(token);
    let run = this.runRow(r, key);
    if (run.submitted_at === null && run.deadline + SHARE_LIMITS.graceMs < now()) { this.finish(r, run); run = this.runRow(r, key); }
    if (run.submitted_at !== null) return scoped(this.review(r, run, false), token);
    const items = JSON.parse(r.items) as Frozen[];
    return scoped({
      phase: 'taking' as const, title: r.title, name: run.name, now: now(), started_at: run.started_at, deadline: run.deadline, timed: r.time_limit_s !== null,
      questions: this.order(r, items.length, run.seed).map((i) => {
        const p = personal(items[i], i, run.seed);
        return { id: i + 1, type: items[i].type, prompt: p.prompt, spec: applyScramble(items[i].type, p.view, p.scramble) };
      }),
      answers: JSON.parse(run.answers) as Record<string, unknown>,
    }, token);
  }

  private order(r: TestRow, n: number, seed: number) {
    return r.shuffle ? permutation(n, rng(mixSeed(seed, 0))) : [...Array(n).keys()];
  }

  /** Answers so far: {question id: response}. Replaces what was saved. Returns false once time is up. */
  save(token: string, key: string, answers: unknown): boolean {
    const r = this.byToken(token);
    const run = this.runRow(r, key);
    if (run.submitted_at !== null || run.deadline + SHARE_LIMITS.graceMs < now()) return false;
    if (answers === null || typeof answers !== 'object' || Array.isArray(answers)) throw new ShareError(400, 'invalid', 'answers must be an object.');
    const n = (JSON.parse(r.items) as Frozen[]).length;
    const keep = Object.entries(answers).filter(([id, v]) => /^\d{1,3}$/.test(id) && Number(id) >= 1 && Number(id) <= n && v !== null && typeof v === 'object');
    if (keep.some(([, v]) => tooLong(v))) throw new ShareError(400, 'invalid', `An answer is too long (at most ${SHARE_LIMITS.text} characters).`);
    this.db.prepare('UPDATE shared_runs SET answers = ? WHERE id = ?').run(JSON.stringify(Object.fromEntries(keep)), run.id);
    return true;
  }

  /** Grade the run. Answers that arrive after the deadline are ignored: the last saved ones count. */
  submit(token: string, key: string, answers: unknown) {
    return tx(this.db, () => {
      if (answers !== undefined) this.save(token, key, answers);
      const r = this.byToken(token);
      const run = this.runRow(r, key);
      if (run.submitted_at === null) this.finish(r, run);
      return this.run(token, key);
    });
  }

  private finish(r: TestRow, run: RunRow) {
    const items = JSON.parse(r.items) as Frozen[];
    const given = JSON.parse(run.answers) as Record<string, unknown>;
    const results: ItemScore[] = items.map((it, i) => {
      const resp = readAnswer(it, given[i + 1] ?? null, personal(it, i, run.seed));
      return { score: resp ? safeGrade(it, resp).score : 0, answered: !!resp };
    });
    const score = results.reduce((s, x) => s + x.score, 0) / results.length;
    this.db.prepare('UPDATE shared_runs SET submitted_at = ?, score = ?, results = ? WHERE id = ? AND submitted_at IS NULL').run(Math.min(now(), run.deadline), +score.toFixed(4), JSON.stringify(results), run.id);
  }

  /** Grade runs whose time ran out without a submit (the tab was closed). */
  private settle(r: TestRow) {
    const late = this.db.prepare('SELECT * FROM shared_runs WHERE test_id = ? AND submitted_at IS NULL AND deadline + ? < ?').all(r.id, SHARE_LIMITS.graceMs, now()) as unknown as RunRow[];
    if (late.length) tx(this.db, () => late.forEach((x) => this.finish(r, x)));
  }

  /** 'closed' waits for the people still writing too, so nobody can be sent the answers mid-test. */
  private answersOut(r: TestRow): boolean {
    if (r.answers !== 'closed') return r.answers === 'after';
    return this.status(r) !== 'open' && !this.db.prepare('SELECT 1 FROM shared_runs WHERE test_id = ? AND submitted_at IS NULL AND deadline + ? >= ?').get(r.id, SHARE_LIMITS.graceMs, now());
  }

  private review(r: TestRow, run: RunRow, owner: boolean) {
    const items = JSON.parse(r.items) as Frozen[];
    const results = JSON.parse(run.results!) as ItemScore[];
    const given = JSON.parse(run.answers) as Record<string, unknown>;
    const topics = new Map<string, { topic: string; of: number; right: number; score: number }>();
    items.forEach((it, i) => {
      const t = topics.get(it.topic) ?? { topic: it.topic, of: 0, right: 0, score: 0 };
      t.of++; t.score += results[i].score; t.right += results[i].score >= RIGHT ? 1 : 0;
      topics.set(it.topic, t);
    });
    const show = owner || this.answersOut(r);
    return {
      phase: 'done' as const, title: r.title, name: run.name, score: run.score!, right: results.filter((x) => x.score >= RIGHT).length, of: items.length, blank: results.filter((x) => !x.answered).length,
      time_ms: run.submitted_at! - run.started_at, submitted_at: run.submitted_at!, answers: r.answers,
      topics: [...topics.values()].map((t) => ({ ...t, score: +(t.score / t.of).toFixed(3) })),
      questions: !show ? null : this.order(r, items.length, run.seed).map((i) => {
        const it = items[i];
        const p = personal(it, i, run.seed);
        const resp = readAnswer(it, given[i + 1] ?? null, p);
        const g = resp ? safeGrade(it, resp) : { score: 0, correct: false, detail: undefined };
        return {
          id: i + 1, type: it.type, prompt: p.prompt, spec: reviewView(it.type, p.view, p.scramble), response: resp,
          result: { score: g.score, correct: g.correct, detail: g.detail, answer: revealAnswer(it.type, it.spec, it.prompt, p.seed), explanation: it.type === 'parametric' && it.explanation ? publicPrompt(it.type, it.explanation, it.spec, p.seed) : it.explanation, grade_status: 'auto' as const },
        };
      }),
    };
  }
}

/** A question that cannot be graded (it should not happen) is worth nothing rather than losing the whole run. */
function safeGrade(it: Frozen, resp: any): GradeResult {
  try { return autoGrade(it.type, it.spec, resp, it.prompt) ?? { score: 0, correct: false }; }
  catch (e: any) { console.error(`[socrates] Shared question ${it.qid} could not be graded: ${e.message}`); return { score: 0, correct: false }; }
}

const countBy = (xs: string[]): Record<string, number> => { const o: Record<string, number> = {}; for (const x of xs) o[x] = (o[x] ?? 0) + 1; return o; };

/** n questions spread over the topics, at most one from each group of variants while others are left. */
function evenly(qs: Question[], n: number): Question[] {
  const rand = rng(randomInt(1, 2 ** 32 - 1));
  const byTopic = new Map<string, Question[]>();
  for (const i of permutation(qs.length, rand)) { const k = qs[i].tags[0]?.path ?? ''; byTopic.set(k, [...(byTopic.get(k) ?? []), qs[i]]); }
  const out: Question[] = [], spare: Question[] = [], groups = new Set<string>();
  const piles = [...byTopic.values()];
  while (out.length < n && piles.some((p) => p.length)) {
    for (const p of piles) {
      for (let q = p.pop(); q; q = p.pop()) {
        if (q.group_id && groups.has(q.group_id)) { spare.push(q); continue; }
        if (q.group_id) groups.add(q.group_id);
        out.push(q);
        break;
      }
      if (out.length === n) break;
    }
  }
  return [...out, ...spare.slice(0, n - out.length)];
}

/** Uploaded images are reached through the test's own address. */
const scopeMedia = (s: string, token: string) => s.replace(MEDIA, `/api/shared/${token}/media/$1`);
const scoped = <T>(v: T, token: string): T => JSON.parse(scopeMedia(JSON.stringify(v), token));
