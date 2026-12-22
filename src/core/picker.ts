import { type DB, idSet } from './db.ts';
import { cardRetrievability, endOfStudyDay, fsrsDecay } from './srs.ts';

/**
 * Chooses which questions come up, from everything answered so far.
 *
 * It first works out what you know (`Knowledge`), straight from the answers each time, with nothing stored:
 *  - A right answer is not proof. Picking 1 of 4 is right a quarter of the time by luck, and your own confidence says
 *    how likely luck was, so each right answer counts for the chance that you knew it. How far to trust "guess" or
 *    "sure" is learned from how often you turn out right when you say it.
 *  - Skill is estimated per topic, leaning on the parent topic while there are few answers. Old answers fade.
 *
 * Then every question gets one reason to come up, and a session is a mix of reasons:
 *   fix      missed last time, or right by luck
 *   due      about to be forgotten (FSRS)
 *   weak     new question in a topic you are weak in
 *   explore  new question in a topic hardly tested yet
 *   stretch  new, harder or recall-based question in a topic you are good at
 *   extra    not needed yet; only fills a session that would otherwise be short
 *
 * This is separate from the stored mastery (engine.ts), which analytics and rewards use.
 */

export type Reason = 'fix' | 'due' | 'weak' | 'explore' | 'stretch' | 'extra' | 'again';
export interface Why { kind: Reason; text: string }

const DAY = 864e5;
const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));
const logit = (p: number) => Math.log(p / (1 - p));
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));

/** One difficulty level moves the odds of knowing the answer by this much. */
const LEVEL = 0.4;
const HALF_LIFE_DAYS = 45;
/** Below this a topic counts as weak. */
const WEAK = 0.65;
/** Fewer (weighted) answers than this and a topic counts as hardly tested. */
const TESTED = 2;

/** Chance of a right answer without knowing it. */
export function guessChance(q: { type: string; options?: number | null; correct?: number | null; groups?: number | null; segments?: number | null }): number {
  switch (q.type) {
    case 'true_false': return 0.5;
    case 'mcq_single': return 1 / Math.max(2, q.options ?? 4);
    case 'mcq_multi': {
      // The number of right options is shown, so luck means picking the right combination.
      const n = q.options ?? 4, k = clamp(q.correct ?? 1, 1, n);
      let ways = 1;
      for (let i = 1; i <= k; i++) ways = (ways * (n - k + i)) / i;
      return 1 / Math.max(2, ways);
    }
    case 'categorize': return 0.5 / Math.max(2, q.groups ?? 2);
    case 'spot_error': return 1 / ((q.segments ?? 3) + 1);
    case 'matching': case 'ordering': case 'image_label': case 'hotspot': return 0.1;
    default: return 0.02;
  }
}

/** How likely you knew the answer before seeing the question's result, by what you said (0 = said nothing). */
const TRUST = [0.6, 0.15, 0.4, 0.75, 0.92];
/** Your own record replaces these gradually: they count as this many answers. */
const TRUST_WEIGHT = 10;

interface Answered { question_id: number; score: number; confidence: number | null; hints_used: number; answered_at: number; retry: number; type: string; difficulty: number; g: number }
interface Own { credit: number; before: number | null; score: number; confidence: number | null; at: number; misses: number; answers: number }
interface Topic { skill: number; n: number }

export class Knowledge {
  trust: number[];
  topics = new Map<number, Topic>();
  own = new Map<number, Own>();
  private base = 0.5;

  constructor(db: DB, at: number) {
    const rows = (db
      .prepare(
        `SELECT a.question_id, a.score, a.confidence, a.hints_used, a.answered_at, a.retry, q.type, q.difficulty, ${SHAPE}
         FROM attempts a JOIN questions q ON q.id = a.question_id WHERE a.score IS NOT NULL ORDER BY a.answered_at, a.id`,
      )
      .all() as any[]).map((r) => ({ ...r, g: guessChance(r) })) as Answered[];

    this.trust = learnTrust(rows);

    // Every tag with its ancestors, parents before children.
    const tags = (db.prepare('SELECT id, path, parent_id FROM tags WHERE merged_into_id IS NULL').all() as { id: number; path: string; parent_id: number | null }[])
      .sort((a, b) => a.path.length - b.path.length);
    const parent = new Map(tags.map((t) => [t.id, t.parent_id]));
    const lineage = (id: number): number[] => { const out: number[] = []; for (let t: number | null | undefined = id; t && out.length < 20; t = parent.get(t)) out.push(t); return out; };
    const qtags = new Map<number, Set<number>>();
    for (const r of db.prepare('SELECT question_id, tag_id FROM question_tags WHERE question_id IN (SELECT question_id FROM attempts)').all() as { question_id: number; tag_id: number }[]) {
      const s = qtags.get(r.question_id) ?? new Set<number>();
      for (const t of lineage(r.tag_id)) s.add(t);
      qtags.set(r.question_id, s);
    }

    const sum = new Map<number, { w: number; v: number }>();
    let allW = 0, allV = 0;
    for (const a of rows) {
      const credit = this.credit(a);
      // A second try minutes after seeing the answer shows little.
      const repeat = a.retry === 1;
      const sureButWrong = a.score < 0.5 && (a.confidence ?? 0) >= 3;
      const w = 0.5 ** ((at - a.answered_at) / DAY / HALF_LIFE_DAYS) * (repeat ? 0.25 : sureButWrong ? 1.5 : 1);
      // Missing an easy question says more than missing a hard one, and the reverse for knowing it.
      const v = sigmoid(logit(clamp(credit, 0.08, 0.92)) + LEVEL * (a.difficulty - 3));
      allW += w; allV += w * v;
      for (const t of qtags.get(a.question_id) ?? []) { const s = sum.get(t) ?? { w: 0, v: 0 }; s.w += w; s.v += w * v; sum.set(t, s); }

      const o = this.own.get(a.question_id);
      this.own.set(a.question_id, {
        // Getting it right just after a miss does not settle it.
        credit: repeat && o && o.credit < 0.5 ? Math.min(0.45, credit) : credit,
        before: o?.credit ?? null, score: a.score, confidence: a.confidence, at: a.answered_at,
        misses: (o?.misses ?? 0) + (a.score < 0.5 && !repeat ? 1 : 0), answers: (o?.answers ?? 0) + 1,
      });
    }
    this.base = (1 + allV) / (2 + allW);
    for (const t of tags) {
      const prior = (t.parent_id !== null ? this.topics.get(t.parent_id)?.skill : undefined) ?? this.base;
      const s = sum.get(t.id);
      this.topics.set(t.id, { skill: (3 * prior + (s?.v ?? 0)) / (3 + (s?.w ?? 0)), n: s?.w ?? 0 });
    }
  }

  /** Chance that the answer was known, given that it scored this and how sure you were. */
  credit(a: { score: number; confidence: number | null; hints_used: number; g: number }): number {
    const k = this.trust[a.confidence ?? 0];
    const known = k / (k + (1 - k) * a.g);
    return clamp(a.score * known * (a.hints_used > 0 ? 0.6 : 1), 0, 1);
  }

  topic(id: number): Topic {
    return this.topics.get(id) ?? { skill: this.base, n: 0 };
  }

  /** Chance of knowing a question. `recall` = how much of it FSRS expects to be left in memory. */
  known(topicSkill: number, difficulty: number, own: Own | undefined, recall: number): number {
    const s = sigmoid(logit(clamp(topicSkill, 0.03, 0.97)) - LEVEL * (difficulty - 3));
    if (!own) return s;
    const last = own.before === null ? own.credit : 0.7 * own.credit + 0.3 * own.before;
    return 0.75 * (recall * last + (1 - recall) * Math.min(last, s)) + 0.25 * s;
  }
}

/** What guessChance needs, without loading whole questions. */
const SHAPE = `json_array_length(q.spec, '$.options') options, CASE WHEN q.type = 'mcq_multi' THEN json_array_length(q.spec, '$.correct') END correct,
  json_array_length(q.spec, '$.categories') groups, json_array_length(q.spec, '$.segments') segments`;

function learnTrust(rows: Answered[]): number[] {
  return TRUST.map((prior, c) => {
    const xs = rows.filter((r) => (r.confidence ?? 0) === c);
    if (!xs.length) return prior;
    const right = xs.reduce((s, r) => s + (r.score >= 0.8 ? 1 : 0), 0) / xs.length;
    const luck = xs.reduce((s, r) => s + r.g, 0) / xs.length;
    const knew = clamp((right - luck) / (1 - luck), 0, 1);
    return clamp((TRUST_WEIGHT * prior + xs.length * knew) / (TRUST_WEIGHT + xs.length), 0.05, 0.98);
  });
}

// ---------------------------------------------------------------- Choosing

/** Share of a session given to each reason; a reason with nothing to offer passes its share on. */
const MIX: Record<'adaptive' | 'weak' | 'practice' | 'new', Partial<Record<Reason, number>>> = {
  adaptive: { fix: 0.25, due: 0.35, weak: 0.2, explore: 0.15, stretch: 0.05 },
  weak: { fix: 0.4, weak: 0.45, due: 0.1, explore: 0.05 },
  /** Covers ground; reviews are left to the other modes unless there is nothing else. */
  practice: { fix: 0.2, weak: 0.35, explore: 0.35, stretch: 0.1 },
  /** The new questions of a spaced review. */
  new: { weak: 0.5, explore: 0.35, stretch: 0.15 },
};
const NEW = new Set<Reason>(['weak', 'explore', 'stretch']);

interface Candidate { id: number; topic: number; reason: Reason; score: number; text: string; known: number; right: number; recall: number; seen: boolean; at: number }

export class Picker {
  k: Knowledge;
  private db: DB;
  private at: number;
  private names: Map<number, string>;
  private topicOf = new Map<number, number>();
  private topicSize = new Map<number, number>();

  constructor(db: DB, at: number) {
    this.db = db;
    this.at = at;
    this.k = new Knowledge(db, at);
    this.names = new Map((db.prepare('SELECT id, name FROM tags').all() as { id: number; name: string }[]).map((t) => [t.id, t.name]));
  }

  /** Every question in the pool with its reason, score and prediction. */
  candidates(pool: number[]): Candidate[] {
    const ids = idSet(this.db, 'picker_ids', pool);
    const qs = this.db.prepare(`SELECT q.id, q.type, q.difficulty, ${SHAPE} FROM questions q WHERE q.id IN (${ids})`).all() as any[];
    const cards = new Map((this.db.prepare(`SELECT question_id, card, due FROM srs_cards WHERE question_id IN (${ids})`).all() as { question_id: number; card: string; due: number }[]).map((r) => [r.question_id, r]));
    const tags = new Map<number, number[]>();
    for (const r of this.db.prepare(`SELECT question_id, tag_id FROM question_tags WHERE question_id IN (${ids})`).all() as { question_id: number; tag_id: number }[])
      tags.set(r.question_id, [...(tags.get(r.question_id) ?? []), r.tag_id]);
    const size = new Map((this.db.prepare(`SELECT tag_id, COUNT(*) n FROM question_tags qt JOIN questions q ON q.id = qt.question_id AND q.status = 'active' GROUP BY tag_id`).all() as { tag_id: number; n: number }[]).map((r) => [r.tag_id, r.n]));
    const decay = fsrsDecay(this.db);
    const horizon = endOfStudyDay(this.at);

    return qs.map((q) => {
      const own = this.k.own.get(q.id);
      const card = cards.get(q.id);
      const recall = card ? cardRetrievability(JSON.parse(card.card), this.at, decay) : 0;
      // The topic is the most specific tag: broad labels ("placement prep") lie across many topics.
      const mine = (tags.get(q.id) ?? []).sort((a, b) => (size.get(a) ?? 0) - (size.get(b) ?? 0) || a - b);
      const topic = mine[0] ?? 0;
      this.topicOf.set(q.id, topic);
      this.topicSize.set(topic, size.get(topic) ?? 1);
      const t = this.k.topic(topic);
      const rest = mine.slice(1).map((x) => this.k.topic(x)).filter((x) => x.n > 0);
      const skill = rest.length ? 0.7 * t.skill + 0.3 * (rest.reduce((s, x) => s + x.skill, 0) / rest.length) : t.skill;
      const g = guessChance(q);
      const known = this.k.known(skill, q.difficulty, own, recall);
      const right = known + (1 - known) * g;
      const name = this.names.get(topic) ?? 'this topic';

      // Best learning is just within reach: most of it known, some of it not.
      const fit = 0.6 * (1 - Math.min(1, Math.abs(known - 0.65) / 0.5));
      // Recognise first, then produce: options while a topic is shaky, recall once it is solid.
      const ladder = skill >= 0.6 ? (g < 0.1 ? 0.2 : 0) : skill < 0.4 && g >= 0.1 ? 0.1 : 0;
      const jitter = Math.random() * 0.15;
      const c = (reason: Reason, score: number, text: string): Candidate => ({ id: q.id, topic, reason, score: score + jitter, text, known, right, recall, seen: !!own, at: own?.at ?? 0 });

      if (own && own.credit < 0.5) {
        const sure = own.score < 0.5 && (own.confidence ?? 0) >= 3;
        const text = own.score >= 0.8 ? 'Right last time, but probably a guess'
          : sure ? `You were sure of this ${ago(this.at - own.at)}, but it was wrong`
            : own.misses > 1 ? `Missed ${own.misses} times` : own.score > 0 ? `Only partly right ${ago(this.at - own.at)}` : `Missed ${ago(this.at - own.at)}`;
        return c('fix', 0.6 * (1 - known) + (sure ? 0.5 : 0) + 0.1 * Math.min(3, own.misses) + 0.2 * (1 - own.credit), text);
      }
      if (card) return card.due <= horizon ? c('due', 1 - recall + 0.3 * (1 - skill), 'Due for review') : c('extra', 1 - recall, 'Ahead of schedule');
      if (own) return c('extra', 0.5, 'Seen before');
      if (t.n < TESTED) return c('explore', 0.5 / (1 + t.n) + 0.4 * (1 - skill) + fit + 0.04 * Math.log2(1 + (size.get(topic) ?? 1)), `Hardly tested yet: ${name}`);
      if (skill < WEAK) return c('weak', 1.2 * (1 - skill) + fit + ladder, `Weak topic: ${name}`);
      return c('stretch', fit + ladder + 0.05 * q.difficulty, `Going further: ${name}`);
    });
  }

  /**
   * Fill `limit` places by the mix. Each pick from a topic makes the next one from it less attractive, so a session
   * covers several topics even when one is clearly the weakest.
   */
  choose(all: Candidate[], mode: keyof typeof MIX, limit: number, opts: { newLeft?: number; fill?: boolean } = {}): Candidate[] {
    const mix = MIX[mode];
    let newLeft = opts.newLeft ?? Infinity;
    const left = new Map<Reason, Candidate[]>();
    for (const c of all) if (c.reason in mix) { const l = left.get(c.reason); l ? l.push(c) : left.set(c.reason, [c]); }
    const taken = new Map<Reason, number>();
    const perTopic = new Map<number, number>();
    const out: Candidate[] = [];
    while (out.length < limit) {
      let reason: Reason | null = null, most = -Infinity;
      for (const [r, l] of left) {
        if (!l.length || (NEW.has(r) && newLeft <= 0)) continue;
        // The reason furthest behind its share goes next.
        const behind = (mix[r]! * (out.length + 1) - (taken.get(r) ?? 0)) / Math.sqrt(mix[r]!);
        if (behind > most) { most = behind; reason = r; }
      }
      if (!reason) break;
      const l = left.get(reason)!;
      let best = 0, top = -Infinity;
      for (let i = 0; i < l.length; i++) {
        const s = l[i].score - (NEW.has(reason) ? 0.25 : 0.1) * (perTopic.get(l[i].topic) ?? 0);
        if (s > top) { top = s; best = i; }
      }
      const [c] = l.splice(best, 1);
      if (NEW.has(reason)) newLeft--;
      taken.set(reason, (taken.get(reason) ?? 0) + 1);
      perTopic.set(c.topic, (perTopic.get(c.topic) ?? 0) + 1);
      out.push(c);
    }
    if (opts.fill !== false && out.length < limit) {
      const spare = (c: Candidate) => (c.reason === 'due' && !mix.due ? 2 : c.reason === 'extra' ? 1 : 0);
      const extra = all.filter(spare).sort((a, b) => spare(b) - spare(a) || b.score - a.score);
      out.push(...extra.slice(0, limit - out.length));
    }
    return out;
  }

  /**
   * An exam measures, so it stays a fair sample: topics take turns, whatever you are good at. Topics with more
   * questions, and to a lesser degree weaker ones, are likelier to get in when there is not room for all.
   * Within a topic, questions you have not just seen come first.
   */
  exam(all: Candidate[], limit: number): number[] {
    const topics = new Map<number, Candidate[]>();
    for (const c of all) topics.set(c.topic, [...(topics.get(c.topic) ?? []), c]);
    const lists = [...topics]
      .map(([t, l]) => ({
        // Weighted random order.
        key: Math.random() ** (1 / (Math.sqrt(this.topicSize.get(t) ?? 1) * (1 + 0.8 * (1 - this.k.topic(t).skill)))),
        l: l.map((c) => ({ c, key: Math.random() - (c.seen ? 0.3 : 0) - (this.at - c.at < 3 * DAY ? 1 : 0) })).sort((a, b) => b.key - a.key).map((x) => x.c),
      }))
      .sort((a, b) => b.key - a.key)
      .map((x) => x.l);
    const out: number[] = [];
    for (let i = 0; out.length < limit && lists.some((l) => l.length > i); i++) for (const l of lists) if (l[i] && out.length < limit) out.push(l[i].id);
    return out.sort(() => Math.random() - 0.5);
  }

  /** Topic of a question from the last `candidates` call. */
  topic(id: number): number | undefined {
    return this.topicOf.get(id);
  }

  /** Weakest topics with some evidence, weakest first: only those nearly as weak as the weakest one. */
  weakest(n: number): string[] {
    const leaves = this.db
      .prepare('SELECT t.id, t.path FROM tags t WHERE t.merged_into_id IS NULL AND NOT EXISTS (SELECT 1 FROM tags c WHERE c.parent_id = t.id AND c.merged_into_id IS NULL)')
      .all() as { id: number; path: string }[];
    const rows = leaves.map((l) => ({ ...l, ...this.k.topic(l.id) })).filter((r) => r.n >= TESTED).sort((a, b) => a.skill - b.skill);
    const weak = rows.filter((r) => r.skill < WEAK && r.skill < rows[0].skill + 0.2).slice(0, n);
    return (weak.length ? weak : rows.slice(0, 1)).map((r) => r.path);
  }
}

function ago(ms: number): string {
  const d = Math.floor(ms / DAY);
  return ms < DAY / 2 ? 'earlier today' : d <= 1 ? 'about a day ago' : d < 14 ? `${d} days ago` : d < 60 ? `${Math.round(d / 7)} weeks ago` : `${Math.round(d / 30)} months ago`;
}
