import { z } from 'zod';
import { type Variable, RESERVED, evaluate, fillTemplate, fmtNum, instantiate, roundTo } from './expr.ts';
import { DRILL_HELP, GENERATORS, drillItems } from './drills.ts';
import { compareWords, speechStats } from './words.ts';
// Circular on purpose, used only inside functions: a multi_part question is made of the other types.
import * as base from './qtypes.ts';
import type { GradeResult } from './qtypes.ts';

/**
 * Question types beyond the original twelve, one object each. qtypes.ts dispatches here, so adding a type means
 * adding an entry (plus its docs in qtype-docs.ts and its input in web/src/components/answers-extra.tsx).
 */
export interface TypeDef {
  spec: z.ZodObject<any>;
  response: z.ZodType;
  /** Cross-field checks. Returns an error message or null. */
  check?(prompt: string, spec: any): string | null;
  /** Fields safe to show before answering. `seed` picks the numbers of types that change every run. */
  view(spec: any, seed: number): any;
  /** The prompt as shown, when it is not the stored one. */
  prompt?(prompt: string, spec: any, seed: number): string;
  /** Answer as text, for duplicate detection. */
  answerText(spec: any): string;
  /** Text indexed for search. */
  body?(spec: any): string;
  /** null = needs the user or an agent to grade it. */
  grade?(spec: any, response: any, prompt: string): GradeResult | null;
  /** What to reveal after answering, when it is not the spec itself. */
  reveal?(spec: any, seed: number, prompt: string): any;
  /** What was answered and what was right, in words, for reviewing mistakes. */
  describe(spec: any, response: any, prompt: string): { given: unknown; expected: unknown };
}

const md = z.string().min(1).max(20_000);
const short = z.string().min(1).max(2000);
const seedField = z.number().int().min(0).max(0xffffffff);
const share = (oks: boolean[]): number => (oks.length ? +(oks.filter(Boolean).length / oks.length).toFixed(3) : 0);
const dupes = (xs: string[]) => new Set(xs.map((x) => x.trim().toLowerCase())).size !== xs.length;
const norm = (s: string) => s.normalize('NFKC').trim().replace(/\s+/g, ' ').replace(/[.。]$/, '').toLowerCase();
const list = (x: unknown): any[] => (Array.isArray(x) ? x : []);
const language = z.string().min(1).max(40);

// ---- parametric

const variable = z.object({
  name: z.string().regex(/^[A-Za-z_]\w{0,30}$/, 'letters, digits and _'),
  min: z.number().optional(), max: z.number().optional(), step: z.number().positive().optional().describe('Default 1'),
  choices: z.array(z.union([z.number(), z.string()])).min(1).max(50).optional().describe('Pick one of these instead of a range; text is allowed for names and nouns'),
  expr: z.string().max(500).optional().describe('Computed from earlier variables'),
}).strict();

const values = (spec: any, seed: number) => instantiate(spec.variables as Variable[], spec.constraints ?? [], seed);
const paramAnswer = (spec: any, vals: ReturnType<typeof values>) => {
  const env = Object.fromEntries(Object.entries(vals).filter((e): e is [string, number] => typeof e[1] === 'number'));
  const x = evaluate(spec.formula, env);
  if (!Number.isFinite(x)) throw new Error('the formula does not give a finite number');
  return x;
};
/** Whole answers must match; others may be rounded to 2 decimals unless a tolerance is given. */
const paramTolerance = (spec: any, answer: number) =>
  spec.tolerance !== undefined ? (spec.relative ? spec.tolerance * Math.abs(answer) : spec.tolerance) + 1e-9
    : Number.isInteger(+answer.toFixed(9)) ? 1e-6 * Math.max(1, Math.abs(answer)) : 0.005 + 1e-9;

// ---- table

const CELL = /^\s*\{\{([\s\S]+)\}\}\s*$/;
const tableBlanks = (spec: any) => (spec.rows as string[][]).flat().flatMap((c) => { const m = c.match(CELL); return m ? [{ accept: base.splitAlternatives(m[1]).map((x) => x.trim()).filter(Boolean), case_sensitive: spec.case_sensitive }] : []; });

// ---- parsons

const indentUnit = (lines: string[]) => Math.min(...lines.map((l) => l.replace(/\t/g, '    ').match(/^ */)![0].length).filter((n) => n > 0), Infinity);
const parsonsLines = (spec: any) => {
  const unit = indentUnit(spec.lines);
  return (spec.lines as string[]).map((l) => { const t = l.replace(/\t/g, '    '); return { text: t.trim(), indent: Number.isFinite(unit) ? Math.round(t.match(/^ */)![0].length / unit) : 0 }; });
};
const parsonsPool = (spec: any): string[] => [...parsonsLines(spec).map((l) => l.text), ...(spec.distractors ?? []).map((d: string) => d.trim())];
const gradesIndent = (spec: any) => spec.indent ?? /^py/i.test(spec.language ?? '');

// ---- speaking

const spokenTarget = (spec: any) => spec.speak_mode === 'read_aloud' || spec.speak_mode === 'repeat';

export type ExtraType =
  | 'parametric' | 'multi_part' | 'categorize' | 'spot_error' | 'table' | 'list_recall' | 'image_label' | 'constraint'
  | 'output' | 'parsons' | 'sql' | 'dictation' | 'speaking' | 'drill';

export const EXTRA: Record<ExtraType, TypeDef> = {
  parametric: {
    spec: z.object({
      variables: z.array(variable).min(1).max(20).describe('Numbers picked fresh on every run'),
      constraints: z.array(z.string().min(1).max(500)).max(10).optional().describe('Conditions the picked values must meet, e.g. "a > b", "isint(d / s)"'),
      formula: z.string().min(1).max(500).describe('The answer, computed from the variables'),
      tolerance: z.number().min(0).optional().describe('Default: whole answers exact, others to 2 decimals'),
      relative: z.boolean().optional(),
      unit: z.string().max(40).optional(),
    }),
    response: z.object({ value: z.string().max(200), seed: seedField }),
    check(prompt, spec) {
      const names = new Set<string>();
      for (const v of spec.variables as Variable[]) {
        if (RESERVED.has(v.name)) return `variable name "${v.name}" is reserved`;
        if (names.has(v.name)) return `variable "${v.name}" is defined twice`;
        names.add(v.name);
        const kinds = [v.expr !== undefined, !!v.choices, v.min !== undefined || v.max !== undefined].filter(Boolean).length;
        if (kinds !== 1) return `variable "${v.name}" needs exactly one of: min and max, choices, or expr`;
        if (!v.choices && v.expr === undefined && (v.min === undefined || v.max === undefined || v.max < v.min)) return `variable "${v.name}" needs min <= max`;
      }
      const seen = new Set<string>();
      try {
        for (let s = 1; s <= 40; s++) {
          const vals = values(spec, s * 7919);
          paramAnswer(spec, vals);
          seen.add(fillTemplate(prompt, vals));
        }
      } catch (e: any) { return e.message; }
      if (seen.size < 2) return 'every run would show the same numbers; put the variables in the prompt as {{name}} and give them a range';
      return null;
    },
    prompt: (prompt, spec, seed) => fillTemplate(prompt, values(spec, seed)),
    view: (spec, seed) => ({ seed, unit: spec.unit }),
    answerText: (spec) => `${spec.formula} ${JSON.stringify(spec.variables)}`,
    grade(spec, r) {
      const answer = paramAnswer(spec, values(spec, r.seed));
      const n = base.parseNumber(r.value);
      const ok = n !== null && Math.abs(n - answer) <= paramTolerance(spec, answer);
      return { score: ok ? 1 : 0, correct: ok, detail: { parsed: n } };
    },
    reveal(spec, seed) {
      const vals = values(spec, seed);
      return { answer: +roundTo(paramAnswer(spec, vals), 4), tolerance: spec.tolerance, relative: spec.relative, formula: spec.formula, values: vals };
    },
    describe: (spec, r) => ({ given: r.value, expected: fmtNum(roundTo(paramAnswer(spec, values(spec, r.seed)), 4)) }),
  },

  multi_part: {
    spec: z.object({
      stimulus: md.optional().describe('Shared passage, data or scenario (markdown). Plain sentences when it is listened to'),
      stimulus_mode: z.enum(['read', 'listen', 'flash']).optional().describe('read (default): stays visible. listen: spoken aloud, text hidden. flash: shown for stimulus_seconds, then hidden'),
      stimulus_seconds: z.number().int().min(2).max(300).optional().describe('flash: how long it is shown (default 10)'),
      plays: z.number().int().min(1).max(5).optional().describe('listen: how often it can be played (default 2)'),
      lang: z.string().max(20).optional().describe('listen: voice, e.g. en-IN, en-GB'),
      parts: z.array(z.object({ type: z.string(), prompt: md, points: z.number().positive().max(100).optional(), explanation: z.string().max(20_000).optional() }).passthrough()).min(1).max(12),
    }),
    response: z.object({ parts: z.array(z.any()).max(12) }),
    check(_prompt, spec) {
      if (spec.stimulus_mode && spec.stimulus_mode !== 'read' && !spec.stimulus) return `stimulus_mode ${spec.stimulus_mode} needs a stimulus`;
      for (const [i, p] of spec.parts.entries()) {
        const at = `parts.${i}`;
        if (!(PART_TYPES as string[]).includes(p.type)) return `${at}: type must be one of ${PART_TYPES.join(', ')}`;
        const { type, prompt, points: _p, explanation: _e, ...raw } = p;
        const r = base.SPECS[type as base.QType].strict().safeParse(raw);
        if (!r.success) return `${at}: ${r.error.issues.map((x) => `${x.path.join('.') || type}: ${x.message}`).join('; ')}`;
        const c = base.checkSpec(type, prompt, r.data);
        if (c) return `${at}: ${c}`;
      }
      return null;
    },
    view: (spec, seed) => ({
      stimulus: spec.stimulus, stimulus_mode: spec.stimulus_mode ?? 'read', stimulus_seconds: spec.stimulus_seconds ?? 10, plays: spec.plays ?? 2, lang: spec.lang,
      parts: spec.parts.map((p: any) => ({ type: p.type, points: p.points ?? 1, prompt: base.publicPrompt(p.type, p.prompt, partSpec(p), seed), spec: base.publicSpec(p.type, partSpec(p), seed, p.prompt) })),
    }),
    answerText: (spec) => [spec.stimulus ?? '', ...spec.parts.map((p: any) => `${p.prompt} ${base.answerKey(p.type, partSpec(p))}`)].join('\n'),
    body: (spec) => [spec.stimulus ?? '', ...spec.parts.map((p: any) => `${p.prompt} ${base.searchBody(p.type, partSpec(p))}`)].join(' '),
    grade(spec, r) {
      let got = 0, of = 0;
      const parts = spec.parts.map((p: any, i: number) => {
        const w = p.points ?? 1;
        of += w;
        const resp = base.RESPONSES[p.type as base.QType].safeParse(list(r.parts)[i]);
        const g = resp.success ? base.autoGrade(p.type, partSpec(p), resp.data, p.prompt)! : { score: 0, correct: false };
        got += w * g.score;
        return g;
      });
      const score = +(got / of).toFixed(3);
      return { score, correct: parts.every((g: GradeResult) => g.correct), detail: { parts } };
    },
    reveal: (spec, seed) => ({ stimulus: spec.stimulus, parts: spec.parts.map((p: any) => ({ answer: base.revealAnswer(p.type, partSpec(p), p.prompt, seed), explanation: p.explanation ?? null })) }),
    describe(spec, r) {
      const rows = spec.parts.map((p: any, i: number) => {
        const resp = base.RESPONSES[p.type as base.QType].safeParse(list(r.parts)[i]);
        const d = resp.success ? base.describeAnswer(p.type, partSpec(p), resp.data, p.prompt) : { given: null, expected: base.describeAnswer(p.type, partSpec(p), {}, p.prompt).expected };
        return { prompt: p.prompt, ...d, score: resp.success ? base.autoGrade(p.type, partSpec(p), resp.data, p.prompt)!.score : 0 };
      });
      return { given: rows.map((x: any) => ({ part: x.prompt, given: x.given, score: x.score })), expected: rows.map((x: any) => x.expected) };
    },
  },

  categorize: {
    spec: z.object({ categories: z.array(z.object({ name: short, items: z.array(short).max(12) }).strict()).min(2).max(6).describe('Each group with the items that belong in it. Items are shown mixed') }),
    response: z.object({ map: z.array(z.number().int().nullable()).max(72) }),
    check(_p, spec) {
      if (dupes(spec.categories.map((c: any) => c.name))) return 'category names contain duplicates';
      const items = spec.categories.flatMap((c: any) => c.items);
      if (items.length < 3 || items.length > 24) return 'give 3 to 24 items in total';
      if (dupes(items)) return 'an item appears twice';
      return null;
    },
    view: (spec) => ({ categories: spec.categories.map((c: any) => c.name), items: spec.categories.flatMap((c: any) => c.items) }),
    answerText: (spec) => spec.categories.map((c: any) => `${c.name}: ${[...c.items].sort().join(', ')}`).sort().join(' | '),
    body: (spec) => spec.categories.map((c: any) => `${c.name} ${c.items.join(' ')}`).join(' '),
    grade(spec, r) {
      const right = spec.categories.flatMap((c: any, k: number) => c.items.map(() => k));
      const items = right.map((k: number, i: number) => list(r.map)[i] === k);
      const score = share(items);
      return { score, correct: score === 1, detail: { items } };
    },
    describe(spec, r) {
      const items = spec.categories.flatMap((c: any) => c.items);
      return { given: items.map((it: string, i: number) => `${it} → ${spec.categories[list(r.map)[i]]?.name ?? '(none)'}`), expected: spec.categories.flatMap((c: any) => c.items.map((it: string) => `${it} → ${c.name}`)) };
    },
  },

  spot_error: {
    spec: z.object({
      segments: z.array(z.string().min(1).max(500)).min(2).max(40).describe('The text cut into clickable pieces in order: phrases of a sentence, or whole lines of code (with language)'),
      errors: z.array(z.object({ index: z.number().int().min(0), fix: z.array(z.string().min(1).max(500)).min(1).optional().describe('Accepted corrections of that piece; if given, the correction is asked for too') }).strict()).max(10).describe('0-based positions of the wrong pieces. Empty = there is no error'),
      language: language.optional().describe('Set for code: shows the pieces as lines'),
    }),
    response: z.object({ picks: z.array(z.number().int()).max(40), fixes: z.record(z.string(), z.string().max(500)).optional(), none: z.boolean().optional() }),
    check(_p, spec) {
      const idx = spec.errors.map((e: any) => e.index);
      if (idx.some((i: number) => i >= spec.segments.length)) return 'an error index is out of range';
      if (new Set(idx).size !== idx.length) return 'an error index is listed twice';
      if (spec.errors.some((e: any) => e.fix?.some((f: string) => sameFix(spec, f, spec.segments[e.index])))) return 'a fix is the same as the wrong piece';
      return null;
    },
    view: (spec) => ({ segments: spec.segments, language: spec.language, fix: spec.errors.some((e: any) => e.fix) }),
    answerText: (spec) => `${spec.segments.join(' ')} => ${spec.errors.map((e: any) => `${e.index}:${e.fix?.[0] ?? ''}`).sort().join(', ') || 'no error'}`,
    body: (spec) => spec.segments.join(' '),
    grade(spec, r) {
      const picks = [...new Set<number>(list(r.picks))];
      if (!spec.errors.length) { const ok = !!r.none && !picks.length; return { score: ok ? 1 : 0, correct: ok, detail: { fixes: {} } }; }
      let got = 0;
      const fixes: Record<number, boolean> = {};
      for (const e of spec.errors) {
        if (!picks.includes(e.index)) continue;
        if (!e.fix) { got += 1; continue; }
        fixes[e.index] = e.fix.some((f: string) => sameFix(spec, f, r.fixes?.[e.index] ?? ''));
        got += fixes[e.index] ? 1 : 0.5;
      }
      const wrong = picks.filter((i) => !spec.errors.some((e: any) => e.index === i)).length;
      const score = +Math.max(0, (got - wrong) / spec.errors.length).toFixed(3);
      return { score, correct: score === 1, detail: { fixes } };
    },
    describe: (spec, r) => ({
      given: r.none ? 'No error' : list(r.picks).map((i) => `${spec.segments[i]}${r.fixes?.[i] ? ` → ${r.fixes[i]}` : ''}`),
      expected: spec.errors.length ? spec.errors.map((e: any) => `${spec.segments[e.index]}${e.fix ? ` → ${e.fix.join(' / ')}` : ''}`) : 'No error',
    }),
  },

  table: {
    spec: z.object({
      columns: z.array(z.string().max(300)).min(1).max(8),
      rows: z.array(z.array(z.string().max(500))).min(1).max(20).describe('Cell text; a cell to fill in is {{answer}} or {{answer|alternative}}'),
      case_sensitive: z.boolean().optional(),
    }),
    response: z.object({ blanks: z.array(z.string().max(500)).max(160) }),
    check(_p, spec) {
      if (spec.rows.some((r: string[]) => r.length !== spec.columns.length)) return `every row needs ${spec.columns.length} cells, one per column`;
      const b = tableBlanks(spec);
      if (!b.length) return 'mark at least one cell to fill in as {{answer}}';
      if (b.length > 40) return 'at most 40 cells to fill in';
      if (b.some((x) => !x.accept.length)) return 'a {{…}} cell has an empty answer';
      return null;
    },
    view(spec) {
      let n = 0;
      return { columns: spec.columns, rows: spec.rows.map((r: string[]) => r.map((c) => (CELL.test(c) ? { blank: n++ } : c))), blanks: n };
    },
    answerText: (spec) => spec.rows.map((r: string[]) => r.join(' ')).join(' | '),
    body: (spec) => [...spec.columns, ...spec.rows.flat().filter((c: string) => !CELL.test(c))].join(' '),
    grade: (spec, r) => base.autoGrade('fill_blank', { blanks: tableBlanks(spec) }, r),
    describe: (spec, r) => ({ given: list(r.blanks), expected: tableBlanks(spec).map((b) => b.accept) }),
  },

  list_recall: {
    spec: z.object({
      answers: z.array(short).min(2).max(40).describe('The items to recall, alternatives separated by |, e.g. "Transport|Layer 4"'),
      required: z.number().int().min(1).optional().describe('How many to name (default: all)'),
      in_order: z.boolean().optional().describe('They must be given in this order'),
    }),
    response: z.object({ entries: z.array(z.string().max(500)).max(80) }),
    check(_p, spec) {
      if (dupes(spec.answers)) return 'answers contain duplicates';
      if (spec.required > spec.answers.length) return `required=${spec.required} but there are ${spec.answers.length} answers`;
      if (spec.in_order && spec.required && spec.required !== spec.answers.length) return 'in_order needs all answers (leave out required)';
      return null;
    },
    view: (spec) => ({ need: spec.required ?? spec.answers.length, in_order: !!spec.in_order }),
    answerText: (spec) => (spec.in_order ? spec.answers : [...spec.answers].sort()).join(' | '),
    body: (spec) => spec.answers.join(' '),
    grade(spec, r) {
      const accept = spec.answers.map((a: string) => base.splitAlternatives(a).map(norm).filter(Boolean));
      const entries = list(r.entries).map((e) => norm(String(e))).filter(Boolean);
      const need = spec.required ?? spec.answers.length;
      const used = new Set<number>();
      const hits = entries.map((e) => { const k = accept.findIndex((a: string[], i: number) => !used.has(i) && a.includes(e)); if (k >= 0) used.add(k); return k; });
      let good = used.size;
      if (spec.in_order) good = lis(hits.filter((h) => h >= 0));
      const score = +Math.min(1, good / need).toFixed(3);
      return { score, correct: score === 1, detail: { hits, missed: spec.answers.filter((_: string, i: number) => !used.has(i)).map((a: string) => base.splitAlternatives(a)[0].trim()) } };
    },
    describe: (spec, r) => ({ given: list(r.entries), expected: spec.required ? { any: spec.required, of: spec.answers } : spec.answers }),
  },

  image_label: {
    spec: z.object({
      image: z.string().min(1).describe('Image URL (/media/... from `upload_image`, or https)'),
      labels: z.array(z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1), label: short }).strict()).min(2).max(12).describe('Points on the image as fractions (top-left origin) with their correct label'),
      distractors: z.array(short).max(6).optional(),
    }),
    response: z.object({ map: z.array(z.number().int().nullable()).max(12) }),
    check: (_p, spec) => (dupes([...spec.labels.map((l: any) => l.label), ...(spec.distractors ?? [])]) ? 'labels (including distractors) contain duplicates' : null),
    view: (spec) => ({ image: spec.image, points: spec.labels.map((l: any) => ({ x: l.x, y: l.y })), lefts: spec.labels.map((_: any, i: number) => `Point ${i + 1}`), rights: [...spec.labels.map((l: any) => l.label), ...(spec.distractors ?? [])] }),
    answerText: (spec) => spec.image + spec.labels.map((l: any) => l.label).join(' | '),
    body: (spec) => spec.labels.map((l: any) => l.label).join(' '),
    grade: (spec, r) => base.autoGrade('matching', { pairs: spec.labels }, r),
    describe(spec, r) {
      const rights = [...spec.labels.map((l: any) => l.label), ...(spec.distractors ?? [])];
      return { given: spec.labels.map((_: any, i: number) => `${i + 1}: ${rights[list(r.map)[i]] ?? '(none)'}`), expected: spec.labels.map((l: any, i: number) => `${i + 1}: ${l.label}`) };
    },
  },

  constraint: {
    spec: z.object({
      fields: z.array(z.object({ name: z.string().regex(/^[A-Za-z_]\w{0,30}$/, 'letters, digits and _'), label: z.string().max(200).optional() }).strict()).min(1).max(10).describe('Numbers the user fills in'),
      conditions: z.array(z.string().min(1).max(500)).min(1).max(12).describe('Every one must hold, e.g. "a + b * c == 17"'),
      min: z.number().optional(), max: z.number().optional(),
      integer: z.boolean().optional().describe('Whole numbers only'),
      distinct: z.boolean().optional().describe('No value used twice'),
      example: z.record(z.string(), z.number()).describe('One valid solution, by field name; checked when saved and shown after answering'),
    }),
    response: z.object({ values: z.array(z.string().max(100)).max(10) }),
    check(_p, spec) {
      const names = spec.fields.map((f: any) => f.name);
      if (new Set(names).size !== names.length) return 'field names contain duplicates';
      if (names.some((n: string) => RESERVED.has(n))) return 'a field name is reserved (function, pi, e or blank)';
      if (Object.keys(spec.example).some((k) => !names.includes(k))) return 'example has a name that is not a field';
      try {
        const g = checkConstraint(spec, names.map((n: string) => spec.example[n] ?? NaN));
        if (!g.ok) return `the example does not work: ${g.why}`;
      } catch (e: any) { return e.message; }
      return null;
    },
    view: (spec) => ({ fields: spec.fields, rules: [spec.integer && 'whole numbers', spec.min !== undefined && spec.max !== undefined ? `${spec.min} to ${spec.max}` : spec.min !== undefined ? `at least ${spec.min}` : spec.max !== undefined && `at most ${spec.max}`, spec.distinct && 'all different'].filter(Boolean).join(', ') }),
    answerText: (spec) => spec.conditions.join(' && '),
    grade(spec, r) {
      const vals = spec.fields.map((_: any, i: number) => base.parseNumber(list(r.values)[i]) ?? NaN);
      let g: ReturnType<typeof checkConstraint>;
      try { g = checkConstraint(spec, vals); } catch (e: any) { g = { ok: false, why: e.message, conditions: [] }; }
      return { score: g.ok ? 1 : 0, correct: g.ok, detail: { why: g.why, conditions: g.conditions } };
    },
    describe: (spec, r) => ({ given: Object.fromEntries(spec.fields.map((f: any, i: number) => [f.name, list(r.values)[i] ?? null])), expected: { conditions: spec.conditions, example: spec.example } }),
  },

  output: {
    spec: z.object({ code: z.string().min(1).max(20_000).describe('The program shown'), language, expected_output: z.string().min(1).max(10_000).describe('Exactly what it prints') }),
    response: z.object({ text: z.string().max(20_000) }),
    view: (spec) => ({ code: spec.code, language: spec.language }),
    answerText: (spec) => `${spec.code} => ${spec.expected_output}`,
    body: (spec) => spec.code,
    grade(spec, r) {
      const want = outLines(spec.expected_output), got = outLines(String(r.text ?? ''));
      const lines = got.map((l, i) => l === want[i]);
      const score = +(lines.filter(Boolean).length / Math.max(want.length, got.length)).toFixed(3);
      return { score, correct: score === 1, detail: { lines } };
    },
    describe: (spec, r) => ({ given: r.text, expected: spec.expected_output }),
  },

  parsons: {
    spec: z.object({
      lines: z.array(z.string().min(1).max(500)).min(3).max(30).describe('The program in the CORRECT order, with its indentation. Shown shuffled'),
      distractors: z.array(z.string().min(1).max(500)).max(8).optional().describe('Wrong lines that do not belong'),
      language,
      indent: z.boolean().optional().describe('Indentation must be right too (default: only for python)'),
    }),
    response: z.object({ order: z.array(z.number().int()).max(60), indents: z.array(z.number().int().min(0).max(20)).max(60) }),
    check(_p, spec) {
      if (spec.lines.some((l: string) => !l.trim())) return 'leave out blank lines';
      const right = new Set(parsonsLines(spec).map((l) => l.text));
      if ((spec.distractors ?? []).some((d: string) => right.has(d.trim()))) return 'a distractor is the same as a correct line';
      return null;
    },
    view: (spec) => ({ pool: parsonsPool(spec), need: spec.distractors?.length ? null : spec.lines.length, language: spec.language, indent: gradesIndent(spec) }),
    answerText: (spec) => spec.lines.join('\n'),
    body: (spec) => spec.lines.join(' '),
    grade(spec, r) {
      const want = parsonsLines(spec), pool = parsonsPool(spec), checkIndent = gradesIndent(spec);
      const order = [...new Set<number>(list(r.order))].filter((i) => i >= 0 && i < pool.length);
      const got = order.map((i, k) => ({ text: pool[i], indent: list(r.indents)[k] ?? 0 }));
      const ok = lcsMatches(want.map((l) => l.text), got.map((l) => l.text));
      const lines = got.map((l, i) => (ok[i] === undefined ? 'wrong' : checkIndent && want[ok[i]!].indent !== l.indent ? 'indent' : 'ok'));
      const pts = lines.reduce((s, l) => s + (l === 'ok' ? 1 : l === 'indent' ? 0.5 : 0), 0);
      const score = +(pts / Math.max(want.length, got.length)).toFixed(3);
      return { score, correct: score === 1, detail: { lines } };
    },
    describe(spec, r) {
      const pool = parsonsPool(spec);
      return { given: list(r.order).map((i, k) => '  '.repeat(list(r.indents)[k] ?? 0) + (pool[i] ?? '')).join('\n'), expected: spec.lines.join('\n') };
    },
  },

  sql: {
    spec: z.object({
      setup_sql: z.string().min(1).max(50_000).describe('CREATE TABLE and INSERT statements (SQLite syntax). Rows should tell a right query from a nearly right one'),
      solution_sql: z.string().min(1).max(10_000).describe('One correct SELECT; run when saved and compared by result'),
      order_matters: z.boolean().optional().describe('Set when the question asks for an order'),
    }),
    response: z.object({ sql: z.string().max(10_000) }),
    view: (spec) => ({ setup_sql: spec.setup_sql, order_matters: !!spec.order_matters }),
    answerText: (spec) => `${spec.setup_sql} => ${spec.solution_sql}`,
    body: (spec) => spec.setup_sql,
    describe: (spec, r) => ({ given: r.sql, expected: spec.solution_sql }),
  },

  dictation: {
    spec: z.object({
      text: z.string().min(1).max(1000).describe('Spoken aloud by the browser; the user types what they hear'),
      lang: z.string().max(20).optional().describe('Voice, e.g. en-IN, en-GB'),
      rate: z.number().min(0.5).max(1.5).optional().describe('Speed, 1 = normal'),
      plays: z.number().int().min(1).max(10).optional().describe('How often it can be played (default 3)'),
    }),
    response: z.object({ text: z.string().max(4000) }),
    // The browser has to speak it, so the text is sent along; the page never shows it before answering.
    view: (spec) => ({ say: spec.text, lang: spec.lang, rate: spec.rate ?? 1, plays: spec.plays ?? 3 }),
    answerText: (spec) => spec.text,
    body: (spec) => spec.text,
    grade(spec, r) {
      const { accuracy, diff } = compareWords(spec.text, String(r.text ?? ''));
      return { score: +accuracy.toFixed(3), correct: accuracy === 1, detail: { diff } };
    },
    describe: (spec, r) => ({ given: r.text, expected: spec.text }),
  },

  speaking: {
    spec: z.object({
      speak_mode: z.enum(['read_aloud', 'repeat', 'retell', 'respond']).describe('read_aloud: read the shown text. repeat: hear it, say it back. retell: hear a story, retell it. respond: answer the prompt freely'),
      text: z.string().min(1).max(3000).optional().describe('What to read, repeat or retell'),
      model_answer: md.optional().describe('respond / retell: what a good answer contains'),
      rubric: z.array(z.object({ criterion: short, points: z.number().positive() }).strict()).max(12).optional(),
      prep_seconds: z.number().int().min(0).max(300).optional().describe('Time to think before speaking'),
      speak_seconds: z.number().int().min(5).max(300).optional().describe('Recording stops after this (default 45)'),
      lang: z.string().max(20).optional(),
    }),
    response: z.object({ transcript: z.string().max(20_000), seconds: z.number().min(0).max(3600) }),
    check(_p, spec) {
      if (spec.speak_mode !== 'respond' && !spec.text) return `${spec.speak_mode} needs text`;
      if (spec.speak_mode === 'respond' && !spec.model_answer && !spec.rubric) return 'respond needs a model_answer or rubric to grade against';
      return null;
    },
    view: (spec) => ({
      speak_mode: spec.speak_mode, lang: spec.lang, prep_seconds: spec.prep_seconds ?? 0, speak_seconds: spec.speak_seconds ?? 45, rubric: spec.rubric,
      ...(spec.speak_mode === 'read_aloud' ? { text: spec.text } : spec.text ? { say: spec.text } : {}),
    }),
    answerText: (spec) => `${spec.speak_mode} ${spec.text ?? spec.model_answer ?? ''}`,
    body: (spec) => `${spec.text ?? ''} ${spec.model_answer ?? ''}`,
    grade(spec, r) {
      if (!spokenTarget(spec) || !String(r.transcript ?? '').trim()) return null;
      const { accuracy, diff } = compareWords(spec.text, r.transcript);
      // Speech recognition mishears now and then, so 90% of the words counts as a clean pass.
      return { score: accuracy >= 0.9 ? 1 : +accuracy.toFixed(3), correct: accuracy >= 0.9, detail: { diff, accuracy: +accuracy.toFixed(3), ...speechStats(r.transcript, r.seconds) } };
    },
    describe: (spec, r) => ({ given: { transcript: r.transcript || '(spoken, not transcribed)', ...speechStats(r.transcript ?? '', r.seconds ?? 0) }, expected: spec.model_answer ?? spec.text ?? spec.rubric }),
  },

  drill: {
    spec: z.object({
      generator: z.enum(GENERATORS).describe('What to drill; items are generated fresh on every run'),
      level: z.number().int().min(1).max(3).optional().describe('1 easy .. 3 hard (default 1)'),
      count: z.number().int().min(3).max(30).optional().describe('Items per run (default 10)'),
      limit_seconds: z.number().int().min(10).max(900).optional().describe('Countdown for the whole drill; unanswered items count as wrong'),
    }),
    response: z.object({ blanks: z.array(z.string().max(100)).max(30), seed: seedField }),
    view: (spec, seed) => ({ seed, generator: spec.generator, help: DRILL_HELP[spec.generator as keyof typeof DRILL_HELP], limit_seconds: spec.limit_seconds, items: runItems(spec, seed).map((i) => i.q), blanks: spec.count ?? 10 }),
    answerText: (spec) => `${spec.generator} level ${spec.level ?? 1} count ${spec.count ?? 10}`,
    body: (spec) => spec.generator.replace(/_/g, ' '),
    grade(spec, r) {
      const items = runItems(spec, r.seed).map((it, i) => { const a = String(list(r.blanks)[i] ?? '').trim(); return { ok: a !== '' && it.ok(a), answer: it.a }; });
      const score = share(items.map((i) => i.ok));
      return { score, correct: score === 1, detail: { items } };
    },
    reveal: () => ({}),
    describe(spec, r) {
      const items = runItems(spec, r.seed);
      const wrong = items.map((it, i) => ({ item: it.q, given: list(r.blanks)[i] ?? '', expected: it.a, ok: it.ok(String(list(r.blanks)[i] ?? '')) })).filter((x) => !x.ok).map(({ ok: _ok, ...x }) => x);
      return { given: wrong.map((w) => `${w.item} : ${w.given || '(blank)'}`), expected: wrong.map((w) => w.expected) };
    },
  },
};

export const isExtra = (t: string): t is ExtraType => Object.hasOwn(EXTRA, t);

/** Types a multi_part question can contain: graded on the spot, the same on every run. */
export const PART_TYPES: base.QType[] = [
  'mcq_single', 'mcq_multi', 'true_false', 'fill_blank', 'cloze', 'numeric', 'matching', 'ordering', 'hotspot',
  'categorize', 'spot_error', 'table', 'list_recall', 'image_label', 'constraint', 'output', 'parsons',
];

// ---------------------------------------------------------------- Helpers

const partSpec = ({ type: _t, prompt: _p, points: _w, explanation: _e, ...spec }: any) => spec;
const runItems = (spec: any, seed: number) => drillItems(spec.generator, spec.level ?? 1, spec.count ?? 10, seed);
const outLines = (s: string) => s.replace(/\r\n?/g, '\n').replace(/\s+$/, '').split('\n').map((l) => l.trimEnd());
const sameFix = (spec: any, a: string, b: string) => (spec.language ? a.replace(/\s+/g, '') === b.replace(/\s+/g, '') : norm(a) === norm(b));

function checkConstraint(spec: any, vals: number[]): { ok: boolean; why?: string; conditions: boolean[] } {
  const bad = (why: string) => ({ ok: false, why, conditions: [] as boolean[] });
  if (vals.some((v) => !Number.isFinite(v))) return bad('fill in a number everywhere');
  if (spec.integer && vals.some((v) => !Number.isInteger(v))) return bad('use whole numbers');
  if (spec.min !== undefined && vals.some((v) => v < spec.min)) return bad(`use numbers from ${spec.min}`);
  if (spec.max !== undefined && vals.some((v) => v > spec.max)) return bad(`use numbers up to ${spec.max}`);
  if (spec.distinct && new Set(vals).size !== vals.length) return bad('use each number once');
  const env = Object.fromEntries(spec.fields.map((f: any, i: number) => [f.name, vals[i]]));
  const conditions = spec.conditions.map((c: string) => !!evaluate(c, env));
  const k = conditions.indexOf(false);
  return k < 0 ? { ok: true, conditions } : { ok: false, why: `${spec.conditions[k]} does not hold`, conditions };
}

/** Length of the longest increasing run (not necessarily adjacent). */
function lis(xs: number[]): number {
  const best = xs.map(() => 1);
  xs.forEach((x, i) => { for (let j = 0; j < i; j++) if (xs[j] < x) best[i] = Math.max(best[i], best[j] + 1); });
  return Math.max(0, ...best);
}

/** For each given line, the index of the wanted line it lines up with (longest common subsequence). */
function lcsMatches(want: string[], got: string[]): (number | undefined)[] {
  const d = Array.from({ length: want.length + 1 }, () => Array(got.length + 1).fill(0) as number[]);
  for (let i = want.length - 1; i >= 0; i--) for (let j = got.length - 1; j >= 0; j--) d[i][j] = want[i] === got[j] ? d[i + 1][j + 1] + 1 : Math.max(d[i + 1][j], d[i][j + 1]);
  const out: (number | undefined)[] = got.map(() => undefined);
  for (let i = 0, j = 0; i < want.length && j < got.length; ) {
    if (want[i] === got[j]) out[j++] = i++;
    else if (d[i + 1][j] >= d[i][j + 1]) i++;
    else j++;
  }
  return out;
}
