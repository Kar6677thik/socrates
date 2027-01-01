// Sharing tests, the owner's side: mock tests other people take from a link, without an account. Each one is a frozen
// copy of its questions in the shared tests' own database, so later edits never change a test that is already out, and
// the public process (share-run.ts) has no way to the library.
import { randomBytes, randomInt } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { type DB, now, tx } from './db.ts';
import { type Frozen, type RunRow, type Step, type TestRow, openShareDb } from './share-db.ts';
import { hashPassword, makePassword, nameKey } from './share-access.ts';
import { type Levels, levelName } from './share-adapt.ts';
import { type ItemScore, MEDIA, NOT_SHAREABLE, RIGHT, SHARE_LIMITS, SharedRuns, permutation } from './share-run.ts';
import type { Questions, Question } from './questions.ts';
import type { PracticeSets } from './practice.ts';
import type { Study } from './study.ts';
import { publicPrompt, type QType } from './qtypes.ts';
import { rng } from './expr.ts';
import { links } from './links.ts';
import { mediaDir } from './media.ts';

const DAY = 864e5;
/** Questions per run of an adaptive test when nothing is said: enough to cover ten topics and settle on a level. */
const PER_RUN = 30;

const AnswersWhen = z.enum(['after', 'closed', 'never']);
const settings = {
  title: z.string().trim().min(1).max(120).describe('Shown to everyone who gets in, and the test name they have to give'),
  intro: z.string().trim().max(2000).describe('Instructions shown before the start (markdown)'),
  time_limit_s: z.number().int().min(30).max(6 * 3600).describe('Countdown per person; the server enforces it'),
  attempts: z.number().int().min(0).max(100).describe('Tries per person (default 1, or unlimited for adaptive tests; 0 = unlimited)'),
  answers: AnswersWhen.describe('When people see the right answers and explanations: after they submit (default), once the test is closed, or never. Their score and topic breakdown always show'),
};
export const SharedTestInput = z.object({
  title: settings.title.optional().describe('Default: the practice set\'s name'),
  intro: settings.intro.optional(),
  practice_set_id: z.number().int().positive().optional().describe('Take the questions from this practice set'),
  question_ids: z.array(z.number().int().positive()).min(1).max(SHARE_LIMITS.bank).optional().describe(`Or exactly these questions (at most ${SHARE_LIMITS.questions}, or ${SHARE_LIMITS.bank} for an adaptive test)`),
  tags: z.array(z.string().min(1)).min(1).max(20).optional().describe('Or questions from these tags, subtags included'),
  adaptive: z.boolean().optional().describe(`true: the questions become a bank (up to ${SHARE_LIMITS.bank}) and each run adapts to the person: one question at a time, starting at the lowest difficulty, harder as they do well, leaning towards their weak topics. Coming back to the same link carries on from what earlier runs showed, with new questions first. The result is a level per topic. Works best with every topic covered at every difficulty from 1 to 5`),
  limit: z.number().int().min(1).max(SHARE_LIMITS.questions).optional().describe(`How many questions; spread evenly over the topics when there are more. Everyone gets the same ones. With adaptive: questions per run (default ${PER_RUN})`),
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
  closed: z.boolean().optional().describe('true: nobody new can start; false: open again, with the same password'),
}).strict();
/** What an agent may change. Only the owner opens a test to other people. */
export const AgentTestPatch = SharedTestPatch.extend({ closed: z.literal(true).optional().describe('true: nobody new can start') }).strict();

export class Shares {
  db: DB;
  /** File of the shared tests' own database; opened on first use, so trouble with it stays on the sharing pages. */
  path: string;
  questions: Questions;
  study: Study;
  practice: PracticeSets;
  private opened: SharedRuns | null = null;
  constructor(db: DB, path: string, questions: Questions, study: Study, practice: PracticeSets) {
    this.db = db;
    this.path = path;
    this.questions = questions;
    this.study = study;
    this.practice = practice;
  }

  get runs(): SharedRuns { return (this.opened ??= new SharedRuns(openShareDb(this.path))); }
  /** The shared tests' database. this.db is the library. */
  get sdb(): DB { return this.runs.db; }
  close() {
    this.opened?.db.close();
    this.opened = null;
  }

  /** Which questions a shared test would get, and what is left out and why. Saves nothing. */
  preview(raw: unknown) {
    const input = SharedTestInput.parse(raw);
    const { picked, leftOut, available, missing } = this.select(input);
    return { questions: input.adaptive ? perRun(input, picked.length) : picked.length, ...(input.adaptive ? { bank: picked.length, levels: levelCounts(picked) } : {}), available, left_out: leftOut, ...(missing.length ? { not_found: missing } : {}), topics: countBy(this.freeze(picked).map((f) => f.topic)) };
  }

  private select(input: SharedTestInput) {
    const sources = [input.practice_set_id, input.question_ids, input.tags].filter((x) => x !== undefined).length;
    if (sources !== 1) throw new Error('Give exactly one of: practice_set_id, question_ids or tags (invalid input).');
    if (!input.adaptive && (input.question_ids?.length ?? 0) > SHARE_LIMITS.questions) throw new Error(`question_ids must be at most ${SHARE_LIMITS.questions}, unless the test is adaptive.`);
    const set = input.practice_set_id ? this.practice.definition(input.practice_set_id) : null;
    for (const t of input.tags ?? []) if (!this.questions.tags.resolve(t).tag_id) throw new Error(`Tag "${t}" not found.`);
    const ids = this.study.poolIds(
      set ? { mode: 'practice', tag_ids: set.tag_ids, question_ids: set.question_ids, types: set.types, difficulty: set.difficulty } : { mode: 'practice', tags: input.tags, question_ids: input.question_ids },
      true,
    );
    const have = new Set(ids);
    const missing = (input.question_ids ?? []).filter((id) => !have.has(id));
    // Chosen questions keep the order they were given in.
    const all = this.questions.getMany(input.question_ids ? [...new Set(input.question_ids)].filter((id) => have.has(id)) : ids);
    const usable = all.filter((q) => !NOT_SHAREABLE[q.type]);
    const leftOut = Object.entries(countBy(all.filter((q) => NOT_SHAREABLE[q.type]).map((q) => q.type))).map(([type, count]) => ({ type, count, why: NOT_SHAREABLE[type as QType]! }));
    const want = input.adaptive ? SHARE_LIMITS.bank : Math.min(SHARE_LIMITS.questions, input.limit ?? (set ? set.limit ?? (set.mode === 'exam' ? 30 : SHARE_LIMITS.questions) : SHARE_LIMITS.questions));
    return { set, picked: usable.length > want ? evenly(usable, want) : usable, leftOut, available: usable.length, missing };
  }

  /** Copies of the questions, each under a short topic name for the score breakdown. */
  private freeze(qs: Question[], adaptive = false): Frozen[] {
    const names = new Map((this.db.prepare('SELECT path, name FROM tags WHERE merged_into_id IS NULL').all() as { path: string; name: string }[]).map((t) => [t.path, t.name]));
    const paths = qs.map((q) => (q.tags[0]?.path ?? '').split('/'));
    // Topics are the first level at which the questions differ: "Percentages" in a quant test, "Quant" in a mixed one.
    let common = 0;
    while (paths.length && paths.every((p) => p.length > common && p[common] === paths[0][common])) common++;
    return qs.map((q, i) => {
      const path = paths[i].slice(0, common + 1).join('/');
      return { qid: q.id, type: q.type, prompt: q.prompt, spec: q.spec, explanation: q.explanation, topic: names.get(path) ?? (path.split('/').pop() || 'General'), difficulty: q.difficulty, ...(adaptive && q.group_id ? { group: q.group_id } : {}) };
    });
  }

  /** Makes a draft. Nobody can get in until the owner opens it, which is when it gets its password. */
  create(raw: unknown, actor = 'user') {
    if (!links.sharedTest('x')) throw new Error('Sharing cannot be used yet: this server has no public address for shared tests (SOCRATES_SHARE_ORIGIN).');
    const input = SharedTestInput.parse(raw);
    const { set, picked, leftOut, missing } = this.select(input);
    if (!picked.length) throw new Error(leftOut.length ? 'None of these questions can be shared: invalid selection. Code, SQL, written, spoken, dictation and flashcard questions are left out.' : 'No questions found for this test.');
    if (missing.length) throw new Error(`Question ids not found, or not active: ${missing.slice(0, 20).join(', ')}`);
    const title = input.title ?? set?.name;
    if (!title) throw new Error('A title must be given.');
    checkTitle(title);
    const limit = input.time_limit_s === undefined ? set?.time_limit_s ?? null : input.time_limit_s;
    const days = input.expires_in_days === undefined ? 30 : input.expires_in_days;
    const t = now();
    const frozen = JSON.stringify(this.freeze(picked, input.adaptive));
    const id = tx(this.sdb, () => {
      const info = this.sdb
        .prepare(`INSERT INTO shared_tests(token, media_key, title, intro, practice_set_id, items, time_limit_s, answers, attempts, shuffle, created_by, created_at, expires_at, adaptive) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(randomBytes(18).toString('base64url'), randomBytes(18).toString('base64url'), title, input.intro || null, set?.id ?? null, frozen, limit, input.answers ?? 'after', input.attempts ?? (input.adaptive ? 0 : 1), input.shuffle === false ? 0 : 1, actor, t, days === null ? null : Math.round(t + days * DAY), input.adaptive ? perRun(input, picked.length) : null);
      this.copyMedia(Number(info.lastInsertRowid), frozen + (input.intro ?? ''));
      return Number(info.lastInsertRowid);
    });
    return { ...this.get(id), left_out: leftOut };
  }

  /** The public process cannot read the library's images, so a test carries its own copies. */
  private copyMedia(id: number, text: string) {
    for (const file of new Set([...text.matchAll(MEDIA)].map((m) => m[1]))) {
      const from = join(mediaDir(), file);
      if (existsSync(from)) this.sdb.prepare('INSERT OR IGNORE INTO shared_media(test_id, file, data) VALUES(?,?,?)').run(id, file, readFileSync(from));
    }
  }

  /**
   * Opens a draft to people, or gives an open test a new password. This is the only time the password can be read.
   * People in the middle of the test carry on.
   */
  newPassword(id: number) {
    const r = this.row(id);
    const password = makePassword();
    // A draft's days start counting when it is opened.
    const expires = r.pass_hash === null && r.expires_at !== null ? now() + r.expires_at - r.created_at : r.expires_at;
    this.sdb.prepare('UPDATE shared_tests SET pass_hash = ?, expires_at = ? WHERE id = ?').run(hashPassword(password), expires, id);
    return { test: this.get(id), password };
  }

  private row(id: number): TestRow {
    const r = this.sdb.prepare('SELECT * FROM shared_tests WHERE id = ?').get(id) as TestRow | undefined;
    if (!r) throw new Error(`Shared test ${id} not found.`);
    return r;
  }

  private describe(r: TestRow) {
    this.runs.settle(r);
    const items = JSON.parse(r.items) as Frozen[];
    const s = this.sdb.prepare('SELECT COUNT(*) started, COUNT(submitted_at) finished, AVG(score) average FROM shared_runs WHERE test_id = ?').get(r.id) as { started: number; finished: number; average: number | null };
    return {
      id: r.id, title: r.title, intro: r.intro, url: r.pass_hash === null ? null : links.sharedTest(r.token) ?? null, page: links.sharedTestPage(r.id), status: this.runs.status(r), questions: r.adaptive ?? items.length, ...(r.adaptive ? { adaptive: true, bank: items.length } : {}), time_limit_s: r.time_limit_s,
      attempts: r.attempts, answers: r.answers, shuffle: !!r.shuffle, practice_set_id: r.practice_set_id, created_by: r.created_by, created_at: r.created_at, expires_at: r.expires_at, closed_at: r.closed_at,
      started: s.started, finished: s.finished, average: s.average === null ? null : +s.average.toFixed(3),
    };
  }

  get(id: number) { return this.describe(this.row(id)); }

  list() {
    if (!links.sharedTest('x') && this.path !== ':memory:' && !existsSync(this.path)) return []; // sharing was never used
    return (this.sdb.prepare('SELECT * FROM shared_tests ORDER BY id DESC').all() as unknown as TestRow[]).map((r) => this.describe(r));
  }

  /** An agent may prepare a draft, but of a test that people can take it may only stop it. */
  update(id: number, raw: unknown, by: 'owner' | 'agent' = 'owner') {
    const r = this.row(id);
    const p = (by === 'agent' ? AgentTestPatch : SharedTestPatch).parse(raw);
    if (p.closed !== undefined && r.pass_hash === null) throw new Error('This test is a draft: it must be opened in the app first.');
    if (by === 'agent' && r.pass_hash !== null && Object.keys(p).some((k) => k !== 'closed')) throw new Error(`This test is already out, so its settings must be changed by the user in the app: ${links.sharedTestPage(id)}`);
    const t = now();
    const set: Record<string, string | number | null> = {};
    if (p.title !== undefined) { checkTitle(p.title); set.title = p.title; }
    if (p.intro !== undefined) set.intro = p.intro || null;
    if (p.time_limit_s !== undefined) set.time_limit_s = p.time_limit_s;
    if (p.attempts !== undefined) set.attempts = p.attempts;
    if (p.answers !== undefined) set.answers = p.answers;
    if (p.expires_in_days !== undefined) set.expires_at = p.expires_in_days === null ? null : Math.round(t + p.expires_in_days * DAY);
    if (p.closed !== undefined) set.closed_at = p.closed ? r.closed_at ?? t : null;
    const keys = Object.keys(set);
    if (keys.length) this.sdb.prepare(`UPDATE shared_tests SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => set[k]), id);
    if (p.intro) this.copyMedia(id, p.intro);
    return this.get(id);
  }

  /** Removes the test and everyone's results; the link stops working at once. */
  delete(id: number) {
    this.row(id);
    this.sdb.prepare('DELETE FROM shared_tests WHERE id = ?').run(id);
    return { deleted: id };
  }

  /** Remove one person's run, e.g. to give them another try. */
  deleteRun(id: number, runId: number) {
    if (!this.sdb.prepare('DELETE FROM shared_runs WHERE id = ? AND test_id = ?').run(runId, id).changes) throw new Error(`Run ${runId} not found.`);
    return { deleted: runId };
  }

  results(id: number) {
    const r = this.row(id);
    const test = this.describe(r);
    const items = JSON.parse(r.items) as Frozen[];
    const rows = this.sdb.prepare('SELECT * FROM shared_runs WHERE test_id = ? ORDER BY submitted_at IS NULL, score DESC, submitted_at - started_at').all(id) as unknown as RunRow[];
    if (r.adaptive) return this.adaptiveResults(test, items, rows);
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

  /** People saw different questions, so runs are compared by level and estimated share of the bank known, never by the number right. */
  private adaptiveResults(test: ReturnType<Shares['describe']>, items: Frozen[], rows: RunRow[]) {
    const tries = new Map<number, number>(), seen = new Map<string, number>();
    for (const x of [...rows].sort((a, b) => a.id - b.id)) { const n = (seen.get(x.person_hash) ?? 0) + 1; seen.set(x.person_hash, n); tries.set(x.id, n); }
    const tally = items.map(() => ({ of: 0, right: 0, blank: 0, sum: 0 }));
    const runs = rows.map((x) => {
      const steps = (JSON.parse(x.asked ?? '[]') as Step[]).filter((s) => s.s !== undefined);
      if (x.submitted_at !== null) for (const s of steps) { const t = tally[s.i]; t.of++; t.sum += s.s!; if (s.s! >= RIGHT) t.right++; if (!s.a) t.blank++; }
      const shown = JSON.parse(x.levels ?? 'null') as Levels | null;
      return {
        id: x.id, name: x.name, started_at: x.started_at, submitted_at: x.submitted_at, time_ms: x.submitted_at === null ? null : x.submitted_at - x.started_at, score: x.score,
        correct: x.submitted_at === null ? null : steps.filter((s) => s.s! >= RIGHT).length, answered: steps.length, level: shown && levelName(shown.level), person_try: tries.get(x.id)!,
      };
    });
    const topics = [...new Set(items.map((it) => it.topic))];
    return {
      test, runs, bank: topics.map((topic) => ({ topic, levels: levelCounts(items.filter((it) => it.topic === topic)) })),
      questions: items
        .map((it, i) => ({
          n: i + 1, question_id: it.qid, question_url: links.question(it.qid), type: it.type, topic: it.topic, level: it.difficulty, prompt: publicPrompt(it.type, it.prompt, it.spec, 1),
          right: tally[i].right, blank: tally[i].blank, of: tally[i].of, score: tally[i].of ? +(tally[i].sum / tally[i].of).toFixed(3) : null,
        }))
        .sort((a, b) => (a.score ?? 2) - (b.score ?? 2) || topics.indexOf(a.topic) - topics.indexOf(b.topic) || a.level - b.level || a.n - b.n),
    };
  }

  /** One person's answers, for the owner. */
  runReview(id: number, runId: number) {
    const r = this.row(id);
    this.runs.settle(r);
    const run = this.sdb.prepare('SELECT * FROM shared_runs WHERE id = ? AND test_id = ?').get(runId, id) as RunRow | undefined;
    if (!run) throw new Error(`Run ${runId} not found.`);
    if (run.submitted_at === null) throw new Error('This run is not finished yet, so it cannot be opened.');
    return this.runs.review(r, run, true);
  }
}

function checkTitle(title: string) {
  if (!nameKey(title)) throw new Error('The title must have a letter or a digit: people type it to get in.');
}

const perRun = (input: SharedTestInput, bank: number) => Math.min(input.limit ?? PER_RUN, bank);
/** How many questions there are at difficulty 1, 2, 3, 4 and 5. */
const levelCounts = (qs: { difficulty: number }[]) => [1, 2, 3, 4, 5].map((l) => qs.filter((q) => q.difficulty === l).length);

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
