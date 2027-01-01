// Adaptive shared tests: which question comes next, and what level the answers so far show. Pure functions on numbers,
// so the public process needs nothing else and the tests can simulate people of any ability.
//
// Levels are the questions' difficulty, 1 to 5. Ability is on the same scale: someone at 3 knows half of the level 3
// questions, most of level 2 and few of level 4. Each topic has its own ability, which starts from the overall one and
// moves away from it only as far as that topic's answers say.

export const LEVEL_NAMES = ['Basics', 'Working knowledge', 'Intermediate', 'Advanced', 'Expert'] as const;
export const levelName = (level: number) => LEVEL_NAMES[level - 1];

/** One question of the bank, as far as choosing is concerned. */
export interface Item { topic: string; level: number; /** Expected score of a pure guess. */ guess: number; group?: string }
/** One answer. `weight` is below 1 for earlier runs and for questions seen before. */
export interface Answer { topic: string; level: number; guess: number; score: number; weight: number }
export interface Estimate { overall: number; topics: Map<string, number> }

/** How sharply knowing falls off with level: one level below your own you know 82%, one above 18%. */
const SLOPE = 1.5;
/** Before any answer, and how far a topic may differ from the overall ability (standard deviations). */
const START = { mean: 2, sd: 1.8 }, TOPIC_SD = 1.5;
const STEP = 0.25;
const ABILITY = range(-1, 8), OFFSET = range(-3, 3);
const GRID_FROM = ABILITY[0] + OFFSET[0];
const GRID = range(GRID_FROM, ABILITY.at(-1)! + OFFSET.at(-1)!);

function range(from: number, to: number): number[] { return Array.from({ length: Math.round((to - from) / STEP) + 1 }, (_, i) => from + i * STEP); }

/** Chance that someone of this ability knows the answer (luck not counted). */
export const knows = (ability: number, level: number) => 1 / (1 + Math.exp(-SLOPE * (ability - level)));
const expected = (ability: number, a: { level: number; guess: number }) => a.guess + (1 - a.guess) * knows(ability, a.level);

/** Overall ability and every topic's, averaged over everything the answers leave possible. */
export function estimate(answers: Answer[], topics: Iterable<string> = []): Estimate {
  const byTopic = new Map<string, Answer[]>();
  for (const a of answers) byTopic.set(a.topic, [...(byTopic.get(a.topic) ?? []), a]);
  const offset = OFFSET.map((d) => Math.exp(-0.5 * (d / TOPIC_SD) ** 2));
  const total = offset.reduce((s, x) => s + x, 0);
  const post = ABILITY.map((x) => -0.5 * ((x - START.mean) / START.sd) ** 2);
  const means = new Map<string, number[]>(); // topic -> its expected ability, for each overall ability
  for (const [topic, xs] of byTopic) {
    const log = GRID.map((g) => xs.reduce((s, a) => { const p = Math.min(0.995, expected(g, a)); return s + a.weight * (a.score * Math.log(p) + (1 - a.score) * Math.log(1 - p)); }, 0));
    means.set(topic, ABILITY.map((ability, i) => {
      let like = 0, mean = 0;
      for (let j = 0; j < OFFSET.length; j++) { const w = offset[j] * Math.exp(log[i + j]); like += w; mean += w * (ability + OFFSET[j]); }
      post[i] += Math.log(like / total || 1e-300);
      return like ? mean / like : ability;
    }));
  }
  const top = Math.max(...post);
  const w = post.map((x) => Math.exp(x - top));
  const sum = w.reduce((s, x) => s + x, 0);
  const average = (xs: number[]) => xs.reduce((s, x, i) => s + x * w[i], 0) / sum;
  const overall = average(ABILITY);
  return { overall, topics: new Map([...new Set([...topics, ...byTopic.keys()])].map((t) => [t, means.has(t) ? average(means.get(t)!) : overall])) };
}

/** What a run has asked so far: bank position and score. */
export interface Asked { i: number; score: number }
export interface History { /** Earlier runs of the same person, newest first. */ earlier: Asked[][]; now: Asked[] }

const RIGHT = 0.8;
/**
 * What the last run counts when a new one starts, and the one before it relative to that. It shrinks with every new
 * answer (to half after 5), so earlier runs decide where to start and the new one decides the result.
 */
const FADE = 0.5;
/** A question the person has met before says less: they may remember it. */
const REPEAT = 0.5;

export function evidence(bank: Item[], h: History): Answer[] {
  const seen = new Set<number>();
  const out: Answer[] = [];
  const runs = [...h.earlier].reverse();
  runs.push(h.now);
  runs.forEach((run, k) => {
    const fade = run === h.now ? 1 : FADE ** (runs.length - 1 - k) / (1 + h.now.length / 5);
    for (const { i, score } of run) {
      if (!bank[i]) continue;
      if (fade > 0.01) out.push({ ...bank[i], score, weight: fade * (seen.has(i) ? REPEAT : 1) });
    }
    for (const { i } of run) seen.add(i);
  });
  return out;
}

/**
 * The highest level this run may ask now. The first run starts at the lowest; two right answers out of the last three
 * at the highest level open the next, so nobody is thrown at hard questions after one lucky guess. Someone who comes
 * back starts where their earlier runs left them.
 */
export function ceiling(bank: Item[], h: History): number {
  const levels = [...new Set(bank.map((b) => b.level))].sort((a, b) => a - b);
  const before = h.earlier.some((r) => r.length) ? estimate(evidence(bank, { earlier: h.earlier.slice(1), now: h.earlier[0] })).overall : -Infinity;
  let at = Math.max(0, levels.findLastIndex((l) => l <= Math.round(before)));
  let last: boolean[] = [];
  for (const { i, score } of h.now) {
    if (bank[i].level < levels[at]) continue;
    last = [...last, score >= RIGHT].slice(-3);
    if (last.filter(Boolean).length >= 2 && at < levels.length - 1) { at++; last = []; }
  }
  return levels[at];
}

/** Bank position of the next question, or null when this run has used them all. */
export function next(bank: Item[], h: History, rand: () => number): number | null {
  const used = new Set(h.now.map((x) => x.i));
  const groups = new Set(h.now.map((x) => bank[x.i].group).filter(Boolean));
  let open = bank.map((_, i) => i).filter((i) => !used.has(i));
  const variants = open.filter((i) => !bank[i].group || !groups.has(bank[i].group));
  if (variants.length) open = variants;
  if (!open.length) return null;
  const limit = Math.max(ceiling(bank, h), Math.min(...open.map((i) => bank[i].level)));
  open = open.filter((i) => bank[i].level <= limit);

  const { topics, overall } = estimate(evidence(bank, h), bank.map((b) => b.topic));
  // How long ago each question was met, in runs: 1 = the last one.
  const met = new Map<number, number>();
  h.earlier.forEach((run, k) => run.forEach(({ i }) => { if (!met.has(i)) met.set(i, k + 1); }));
  const cost = (i: number) => Math.abs(bank[i].level - Math.min(limit, topics.get(bank[i].topic)!)) + (met.has(i) ? 1.5 + 1 / met.get(i)! : 0);

  // Every topic once, then more often the weaker ones and those asked least; never the same twice in a row.
  const count = new Map<string, number>();
  for (const x of h.now) count.set(bank[x.i].topic, (count.get(bank[x.i].topic) ?? 0) + 1);
  let names = [...new Set(open.map((i) => bank[i].topic))];
  const previous = h.now.length ? bank[h.now.at(-1)!.i].topic : null;
  if (names.length > 1) names = names.filter((t) => t !== previous);
  const fresh = names.filter((t) => !count.has(t));
  const pick = <T>(xs: T[], weight: (x: T) => number): T => {
    const w = xs.map(weight);
    let r = rand() * w.reduce((s, x) => s + x, 0);
    return xs[Math.max(0, w.findIndex((x) => (r -= x) < 0))];
  };
  const topic = fresh.length ? pick(fresh, () => 1) : pick(names, (t) => Math.exp(1.2 * (overall - topics.get(t)!)) / (1 + count.get(t)!) ** 2);
  const mine = open.filter((i) => bank[i].topic === topic);
  const best = Math.min(...mine.map(cost));
  return pick(mine.filter((i) => cost(i) < best + 1e-9), () => 1);
}

export interface TopicLevel { topic: string; /** Null: nothing asked about it yet. */ level: number | null; /** Share of this topic's questions they would know. */ score: number }
export interface Levels { level: number; score: number; topics: TopicLevel[] }

/**
 * What the answers show. Everybody gets questions near their own level, so the share they got right says nothing:
 * `score` is the estimated share of the whole bank they know, which compares people who saw different questions.
 * The level is the highest at which they know at least half, and never above one they got something right at.
 */
export function levels(bank: Item[], h: History): Levels | null {
  if (!h.now.length) return null;
  const all = evidence(bank, h);
  const est = estimate(all, bank.map((b) => b.topic));
  const reached = Math.max(1, ...all.filter((a) => a.score >= RIGHT).map((a) => a.level));
  const level = (ability: number) => Math.max(1, Math.min(5, reached, Math.floor(ability)));
  const asked = new Set(all.map((a) => a.topic));
  const topics = [...est.topics].map(([topic, ability]) => {
    const mine = bank.filter((b) => b.topic === topic);
    return { topic, level: asked.has(topic) ? level(ability) : null, n: mine.length, sum: mine.reduce((s, b) => s + knows(ability, b.level), 0) };
  });
  return {
    level: level(est.overall), score: +(topics.reduce((s, t) => s + t.sum, 0) / bank.length).toFixed(4),
    topics: topics.map(({ topic, level, n, sum }) => ({ topic, level, score: +(sum / n).toFixed(4) })),
  };
}
