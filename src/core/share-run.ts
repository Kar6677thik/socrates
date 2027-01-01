// Taking a shared test: everything the public process does. It works on the shared tests' own database only, and knows
// nothing of the library, the owner's attempts, schedule, mastery or rewards.
//
// What a taker's browser receives before submitting must not give the answer away. publicSpec() alone is not enough:
// the owner's UI shuffles in the browser, so ordering items arrive in the right order, matching pairs line up, and so
// on. Every run therefore gets its own server-side scramble, and answers are translated back before grading.
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { type DB, now, tx } from './db.ts';
import type { Frozen, RunRow, Step, TestRow } from './share-db.ts';
import { RESPONSES, autoGrade, publicPrompt, publicSpec, revealAnswer, QTYPES, type GradeResult, type QType } from './qtypes.ts';
import { mixSeed, rng } from './expr.ts';
import { Busy, checkAccess } from './share-access.ts';
import { type History, type Item, type Levels, levelName, levels, next } from './share-adapt.ts';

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

export const SHARE_LIMITS = { questions: 200, bank: 1000, runs: 500, adaptiveRuns: 3000, name: 40, text: 5000, graceMs: 15_000, untimedMs: 7 * 864e5 } as const;
export interface ItemScore { score: number; answered: boolean }

/** An error the taker should read. */
export class ShareError extends Error {
  status: 400 | 403 | 404 | 409 | 429;
  code: string;
  constructor(status: 400 | 403 | 404 | 409 | 429, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// ---------------------------------------------------------------- Scrambling

/** shown[i] = original[p[i]]; null = shown as it is; an array of these for the parts of a multi_part question. */
export type Scramble = number[] | null | { parts: Scramble[] };

export function permutation(n: number, rand: () => number): number[] {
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

/** Expected score of someone who picks at random. */
export function guessScore(type: QType, spec: any): number {
  if (type === 'true_false') return 0.5;
  if (type === 'mcq_single') return 1 / spec.options.length;
  if (type === 'mcq_multi') {
    // Right ones minus wrong ones, over every way to pick as many as there are right ones (that number is shown).
    const n = spec.options.length, k = spec.correct.length;
    const ways = (a: number, b: number) => { let w = b < 0 || b > a ? 0 : 1; for (let i = 1; i <= b; i++) w = (w * (a - b + i)) / i; return w; };
    let sum = 0;
    for (let right = 0; right <= k; right++) sum += ways(k, right) * ways(n - k, k - right) * Math.max(0, (2 * right - k) / k);
    return sum / ways(n, k);
  }
  return type === 'matching' || type === 'ordering' || type === 'categorize' || type === 'image_label' || type === 'spot_error' ? 0.15 : 0.02;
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
const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
export const RIGHT = 0.8; // the same line the exam review draws between right and wrong

function tooLong(v: unknown, depth = 0): boolean {
  if (typeof v === 'string') return v.length > SHARE_LIMITS.text;
  return v !== null && typeof v === 'object' ? depth > 8 || Object.values(v).some((x) => tooLong(x, depth + 1)) : false;
}

export const MEDIA = /(?<![\w.:-])\/media\/([a-f0-9]{32}\.[a-z]+)/g;

export class SharedRuns {
  db: DB;
  constructor(db: DB) { this.db = db; }

  /** An adaptive test's questions, read once: they never change, and one is chosen from all of them at every answer. */
  private banks = new Map<string, { items: Frozen[]; bank: Item[] }>();
  private bank(r: TestRow) {
    let b = this.banks.get(r.token);
    if (!b) {
      const items = JSON.parse(r.items) as Frozen[];
      b = { items, bank: items.map((it) => ({ topic: it.topic, level: it.difficulty, guess: guessScore(it.type, it.spec), group: it.group })) };
      if (this.banks.size >= 8) this.banks.delete(this.banks.keys().next().value!);
      this.banks.set(r.token, b);
    }
    return b;
  }

  status(r: TestRow, at = now()): 'draft' | 'open' | 'closed' | 'expired' {
    return r.pass_hash === null ? 'draft' : r.closed_at !== null ? 'closed' : r.expires_at !== null && r.expires_at <= at ? 'expired' : 'open';
  }

  private byToken(token: string): TestRow | undefined {
    return /^[\w-]{10,64}$/.test(token) ? (this.db.prepare('SELECT * FROM shared_tests WHERE token = ?').get(token) as TestRow | undefined) : undefined;
  }

  /** The link, the test name and the password together. Which one was wrong is never said, and never shows in the time taken. */
  private async enter(token: string, given: { test?: unknown; password?: unknown }): Promise<TestRow> {
    const r = this.byToken(token);
    let ok: boolean;
    try { ok = await checkAccess(given, r); }
    catch (e) { throw e instanceof Busy ? new ShareError(429, 'busy', 'Many people are opening this test right now. Try again in a few seconds.') : e; }
    if (!ok || !r) throw new ShareError(403, 'denied', 'The test name or password is not right, or this link no longer works.');
    return r;
  }

  /** What the start page shows, for someone who has the name and password. */
  async open(token: string, given: { test?: unknown; password?: unknown }) {
    const r = await this.enter(token, given);
    return { title: r.title, intro: r.intro === null ? null : scopeMedia(r.intro, r), status: this.status(r), questions: r.adaptive ?? (JSON.parse(r.items) as Frozen[]).length, adaptive: r.adaptive !== null, time_limit_s: r.time_limit_s, attempts: r.attempts, answers: r.answers, expires_at: r.expires_at };
  }

  /** An image of this test. Its address has a key that only comes with the questions. */
  media(token: string, key: string, file: string): Uint8Array | null {
    const r = this.byToken(token);
    if (!r || sha(key) !== sha(r.media_key)) return null;
    return (this.db.prepare('SELECT data FROM shared_media WHERE test_id = ? AND file = ?').get(r.id, file) as { data: Uint8Array } | undefined)?.data ?? null;
  }

  /** `person` is a random id the browser keeps, to hold people to their number of tries. */
  async start(token: string, input: { test?: unknown; password?: unknown; name?: unknown; person?: unknown }) {
    const entered = await this.enter(token, input);
    const name = cleanName(input.name);
    if (!name) throw new ShareError(400, 'name', 'Enter your name.');
    const person = String(input.person ?? '');
    if (!/^[\w-]{16,64}$/.test(person)) throw new ShareError(400, 'invalid', 'Reload the page and try again.');
    return tx(this.db, () => {
      // Read again: the owner may have closed it or changed the password while this one was being checked.
      const r = this.byToken(token);
      if (!r || r.pass_hash !== entered.pass_hash) throw new ShareError(403, 'denied', 'The password has just been changed. Ask for the new one.');
      const at = now();
      const status = this.status(r, at);
      if (status !== 'open') throw new ShareError(403, status, status === 'closed' ? 'This test is closed.' : 'This test has ended.');
      const rows = this.db.prepare('SELECT name, person_hash FROM shared_runs WHERE test_id = ?').all(r.id) as { name: string; person_hash: string }[];
      if (rows.length >= (r.adaptive ? SHARE_LIMITS.adaptiveRuns : SHARE_LIMITS.runs)) throw new ShareError(403, 'full', 'This test has reached the number of people it can take.');
      const personHash = sha(`${r.id}:${person}`);
      if (r.attempts > 0) {
        if (rows.filter((x) => x.person_hash === personHash).length >= r.attempts) throw new ShareError(409, 'used', r.attempts === 1 ? 'You have already taken this test.' : `You have used all ${r.attempts} tries.`);
        if (rows.filter((x) => sameName(x.name, name)).length >= r.attempts) throw new ShareError(409, 'name_used', `Someone called ${name} has already taken this test. If that was not you, add a last name or initial.`);
      }
      const key = randomBytes(24).toString('base64url');
      const deadline = r.time_limit_s ? at + r.time_limit_s * 1000 : Math.min(r.expires_at ?? Infinity, at + SHARE_LIMITS.untimedMs);
      this.db.prepare('INSERT INTO shared_runs(test_id, key_hash, name, person_hash, started_at, deadline, seed) VALUES(?,?,?,?,?,?,?)').run(r.id, sha(key), name, personHash, at, deadline, randomInt(1, 2 ** 32 - 1));
      if (r.adaptive) this.ask(r, this.find(token, key).run);
      return { key, ...this.run(token, key) };
    });
  }

  /** An attempt opens with its key alone: the browser that started it needs no password to carry on. */
  private find(token: string, key: string): { r: TestRow; run: RunRow } {
    const r = this.byToken(token);
    const run = r && key ? (this.db.prepare('SELECT * FROM shared_runs WHERE key_hash = ? AND test_id = ?').get(sha(key), r.id) as RunRow | undefined) : undefined;
    if (!r || !run) throw new ShareError(404, 'no_run', 'This attempt was not found.');
    return { r, run };
  }

  /** The questions while taking the test, or the result once it is in. */
  run(token: string, key: string) {
    let { r, run } = this.find(token, key);
    if (run.submitted_at === null && run.deadline + SHARE_LIMITS.graceMs < now()) { this.finish(r, run); run = this.find(token, key).run; }
    if (run.submitted_at !== null) {
      const used = (this.db.prepare('SELECT COUNT(*) n FROM shared_runs WHERE test_id = ? AND person_hash = ?').get(r.id, run.person_hash) as { n: number }).n;
      return scoped({ ...this.review(r, run, false), can_retry: this.status(r) === 'open' && (r.attempts === 0 || used < r.attempts) }, r);
    }
    if (r.adaptive) {
      // One question and how many there are in all. Nothing about its level, the person's, or the rest of the bank.
      const asked = JSON.parse(run.asked!) as Step[];
      const { i } = asked.at(-1)!;
      const it = this.bank(r).items[i];
      const p = personal(it, i, run.seed);
      return scoped({
        phase: 'asking' as const, title: r.title, name: run.name, now: now(), started_at: run.started_at, deadline: run.deadline, timed: r.time_limit_s !== null, of: r.adaptive,
        question: { id: asked.length, type: it.type, prompt: p.prompt, spec: applyScramble(it.type, p.view, p.scramble) },
      }, r);
    }
    const items = JSON.parse(r.items) as Frozen[];
    return scoped({
      phase: 'taking' as const, title: r.title, name: run.name, now: now(), started_at: run.started_at, deadline: run.deadline, timed: r.time_limit_s !== null,
      questions: this.order(r, items.length, run.seed).map((i) => {
        const p = personal(items[i], i, run.seed);
        return { id: i + 1, type: items[i].type, prompt: p.prompt, spec: applyScramble(items[i].type, p.view, p.scramble) };
      }),
      answers: JSON.parse(run.answers) as Record<string, unknown>,
    }, r);
  }

  // ---------------- Adaptive tests

  /** What this person answered before this run (newest first) and in it. People are told apart by their browser only: anyone can type a name. */
  private history(r: TestRow, run: RunRow): History {
    const steps = (json: string | null) => (JSON.parse(json ?? '[]') as Step[]).flatMap((x) => (x.s === undefined ? [] : [{ i: x.i, score: x.s }]));
    const rows = this.db.prepare('SELECT asked FROM shared_runs WHERE test_id = ? AND person_hash = ? AND id < ? ORDER BY id DESC LIMIT 50').all(r.id, run.person_hash, run.id) as { asked: string | null }[];
    return { earlier: rows.map((x) => steps(x.asked)).filter((x) => x.length), now: steps(run.asked) };
  }

  /** Choose the next question and store it, so that reloading shows the same one. False when the run is complete. */
  private ask(r: TestRow, run: RunRow): boolean {
    const asked = JSON.parse(run.asked ?? '[]') as Step[];
    if (asked.length >= r.adaptive!) return false;
    const i = next(this.bank(r).bank, this.history(r, run), rng(mixSeed(run.seed, 1_000_000 + asked.length)));
    if (i === null) return false;
    this.db.prepare('UPDATE shared_runs SET asked = ? WHERE id = ?').run(JSON.stringify([...asked, { i }]), run.id);
    return true;
  }

  /**
   * Answer question number n (null: "I don't know") and get the next one, or the result after the last. An answer to
   * any other question than the open one changes nothing, so a double click, a retry or a second tab is harmless.
   */
  answer(token: string, key: string, n: unknown, response: unknown) {
    return tx(this.db, () => {
      const { r, run } = this.find(token, key);
      if (!r.adaptive) throw new ShareError(400, 'invalid', 'This test is answered as a whole.');
      if (response === undefined) throw new ShareError(400, 'invalid', 'Send an answer, or null for "I don\'t know".');
      const asked = JSON.parse(run.asked!) as Step[];
      if (run.submitted_at !== null || run.deadline + SHARE_LIMITS.graceMs < now() || n !== asked.length) return this.run(token, key);
      const { i } = asked.at(-1)!;
      const it = this.bank(r).items[i];
      let step: Step = { i, s: 0, a: false };
      if (response !== null) {
        if (tooLong(response)) throw new ShareError(400, 'invalid', `An answer is too long (at most ${SHARE_LIMITS.text} characters).`);
        const resp = readAnswer(it, response, personal(it, i, run.seed));
        if (!resp) throw new ShareError(400, 'invalid', 'That answer could not be read. Reload the page and try again.');
        step = { i, s: safeGrade(it, resp).score, a: true };
      }
      const answers = { ...JSON.parse(run.answers), ...(response === null ? {} : { [asked.length]: response }) };
      this.db.prepare('UPDATE shared_runs SET asked = ?, answers = ? WHERE id = ?').run(JSON.stringify([...asked.slice(0, -1), step]), JSON.stringify(answers), run.id);
      if (!this.ask(r, this.find(token, key).run)) this.finish(r, this.find(token, key).run);
      return this.run(token, key);
    });
  }

  private order(r: TestRow, n: number, seed: number) {
    return r.shuffle ? permutation(n, rng(mixSeed(seed, 0))) : [...Array(n).keys()];
  }

  /** Answers so far: {question id: response}. Replaces what was saved. Returns false once time is up. */
  save(token: string, key: string, answers: unknown): boolean {
    const { r, run } = this.find(token, key);
    if (r.adaptive) throw new ShareError(400, 'invalid', 'This test is answered one question at a time.');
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
      const { r, run } = this.find(token, key);
      if (answers !== undefined && !r.adaptive) { this.save(token, key, answers); run.answers = this.find(token, key).run.answers; }
      if (run.submitted_at === null) this.finish(r, run);
      return this.run(token, key);
    });
  }

  private finish(r: TestRow, run: RunRow) {
    if (r.adaptive) {
      const asked = (JSON.parse(run.asked ?? '[]') as Step[]).filter((x) => x.s !== undefined);
      const shown = levels(this.bank(r).bank, this.history(r, run));
      this.db.prepare('UPDATE shared_runs SET submitted_at = ?, score = ?, results = ?, asked = ?, levels = ? WHERE id = ? AND submitted_at IS NULL')
        .run(Math.min(now(), run.deadline), shown?.score ?? 0, JSON.stringify(asked.map((x): ItemScore => ({ score: x.s!, answered: x.a! }))), JSON.stringify(asked), shown && JSON.stringify(shown), run.id);
      return;
    }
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
  settle(r: TestRow) {
    const late = this.db.prepare('SELECT * FROM shared_runs WHERE test_id = ? AND submitted_at IS NULL AND deadline + ? < ?').all(r.id, SHARE_LIMITS.graceMs, now()) as unknown as RunRow[];
    if (late.length) tx(this.db, () => late.forEach((x) => this.finish(r, x)));
  }

  /** 'closed' waits for the people still writing too, so nobody can be sent the answers mid-test. */
  private answersOut(r: TestRow): boolean {
    if (r.answers !== 'closed') return r.answers === 'after';
    return this.status(r) !== 'open' && !this.db.prepare('SELECT 1 FROM shared_runs WHERE test_id = ? AND submitted_at IS NULL AND deadline + ? >= ?').get(r.id, SHARE_LIMITS.graceMs, now());
  }

  review(r: TestRow, run: RunRow, owner: boolean) {
    const results = JSON.parse(run.results!) as ItemScore[];
    const given = JSON.parse(run.answers) as Record<string, unknown>;
    const show = owner || this.answersOut(r);
    const done = {
      phase: 'done' as const, title: r.title, name: run.name, score: run.score!, right: results.filter((x) => x.score >= RIGHT).length, blank: results.filter((x) => !x.answered).length,
      time_ms: run.submitted_at! - run.started_at, submitted_at: run.submitted_at!, answers: r.answers,
    };
    if (r.adaptive) {
      const { items } = this.bank(r);
      const asked = JSON.parse(run.asked!) as Step[];
      const shown = JSON.parse(run.levels ?? 'null') as Levels | null;
      const before = this.db.prepare('SELECT levels FROM shared_runs WHERE test_id = ? AND person_hash = ? AND id < ? AND levels IS NOT NULL ORDER BY id DESC LIMIT 1').get(r.id, run.person_hash, run.id) as { levels: string } | undefined;
      return {
        ...done, of: asked.length, planned: r.adaptive, level: shown && levelName(shown.level), level_before: before ? levelName((JSON.parse(before.levels) as Levels).level) : null,
        topics: (shown?.topics ?? []).filter((t) => t.level !== null).map((t) => {
          const mine = asked.filter((x) => items[x.i].topic === t.topic);
          return { topic: t.topic, of: mine.length, right: mine.filter((x) => x.s! >= RIGHT).length, score: t.score, level: levelName(t.level!) };
        }),
        questions: !show ? null : asked.map((x, n) => this.reviewed(items[x.i], x.i, n + 1, run, given)),
      };
    }
    const items = JSON.parse(r.items) as Frozen[];
    const topics = new Map<string, { topic: string; of: number; right: number; score: number }>();
    items.forEach((it, i) => {
      const t = topics.get(it.topic) ?? { topic: it.topic, of: 0, right: 0, score: 0 };
      t.of++; t.score += results[i].score; t.right += results[i].score >= RIGHT ? 1 : 0;
      topics.set(it.topic, t);
    });
    return {
      ...done, of: items.length,
      topics: [...topics.values()].map((t) => ({ ...t, score: +(t.score / t.of).toFixed(3) })),
      questions: !show ? null : this.order(r, items.length, run.seed).map((i) => this.reviewed(items[i], i, i + 1, run, given)),
    };
  }

  /** One question of a finished run with the given and the right answer. `id` is the number its answer was saved under. */
  private reviewed(it: Frozen, index: number, id: number, run: RunRow, given: Record<string, unknown>) {
    const p = personal(it, index, run.seed);
    const resp = readAnswer(it, given[id] ?? null, p);
    const g = resp ? safeGrade(it, resp) : { score: 0, correct: false, detail: undefined };
    return {
      id, type: it.type, prompt: p.prompt, spec: reviewView(it.type, p.view, p.scramble), response: resp,
      result: { score: g.score, correct: g.correct, detail: g.detail, answer: revealAnswer(it.type, it.spec, it.prompt, p.seed), explanation: it.type === 'parametric' && it.explanation ? publicPrompt(it.type, it.explanation, it.spec, p.seed) : it.explanation, grade_status: 'auto' as const },
    };
  }
}

/** A question that cannot be graded (it should not happen) is worth nothing rather than losing the whole run. */
function safeGrade(it: Frozen, resp: any): GradeResult {
  if (NOT_SHAREABLE[it.type]) return { score: 0, correct: false }; // never stored in the first place
  try { return autoGrade(it.type, it.spec, resp, it.prompt) ?? { score: 0, correct: false }; }
  catch (e: any) { console.error(`[socrates] Shared question ${it.qid} could not be graded: ${e.message}`); return { score: 0, correct: false }; }
}

/** Uploaded images are reached through the test's own address. */
const scopeMedia = (s: string, r: TestRow) => s.replace(MEDIA, `/api/shared/${r.token}/media/${r.media_key}/$1`);
const scoped = <T>(v: T, r: TestRow): T => JSON.parse(scopeMedia(JSON.stringify(v), r));
