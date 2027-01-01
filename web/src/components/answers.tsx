import { lazy, Suspense, useRef, useState, type MutableRefObject } from 'react';
import { api, type PublicQuestion, type SubmitResult } from '../lib/api';
import { Md } from '../lib/md';
import { useKeys } from '../lib/keys';
import { Kbd, Button, toast } from './ui';
import { ExtraInput } from './answers-extra';

const CodeEditor = lazy(() => import('./CodeEditor'));

/**
 * Shared answer handling for every question type, used by the study runner and the exam runner:
 * state shape, completeness, the response sent to the server, keyboard bindings, and the input
 * with its post-answer feedback.
 */

export interface Answer {
  choice: number | null;
  choices: number[];
  tf: boolean | null;
  blanks: string[];
  text: string;
  map: (number | null)[];
  order: number[];
  moved: boolean;
  code: string;
  point: { x: number; y: number } | null;
  /** Active row, line, part or drill item. */
  cursor: number;
  parts: Answer[];
  entries: string[];
  picks: number[];
  fixes: Record<number, string>;
  none: boolean;
  placed: { i: number; indent: number }[];
  /** Times the audio (or the flashed text) has been played. */
  plays: number;
  /** Length of the recording. */
  seconds: number;
  /** When a drill was started. */
  started: number | null;
}

/** Stable per-question shuffle (seeded by id + salt) so re-renders and revisits keep the order. */
export function shuffleFor(id: number, n: number, salt = 0): number[] {
  let seed = (id * 2654435761 + salt * 97 + new Date().getDate()) >>> 0;
  const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const a = [...Array(n).keys()];
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Display orders: MCQ options and matching rights (indices into the original arrays). */
export function displayOrder(q: PublicQuestion) {
  const n = q.spec.options?.length ?? 0;
  // Shared tests are shuffled by the server, which says what order the person saw.
  const seen: number[] | undefined = q.spec.seen;
  return {
    options: seen ?? (q.spec.shuffle === false ? [...Array(n).keys()] : shuffleFor(q.id, n)),
    rights: seen ?? shuffleFor(q.id, q.spec.rights?.length ?? 0, 1),
  };
}

export function emptyAnswer(q: PublicQuestion): Answer {
  let order: number[] = [];
  if (q.type === 'ordering') {
    const n = q.spec.items.length;
    order = q.spec.seen ?? shuffleFor(q.id, n, 2);
    if (!q.spec.seen && order.every((v, i) => v === i)) order = [...order.slice(1), order[0]]; // never start solved (the server sees to it for shared tests)
  }
  return {
    choice: null, choices: [], tf: null, text: '', moved: false, cursor: 0, point: null, order,
    blanks: Array(q.type === 'constraint' ? q.spec.fields.length : q.spec.blanks ?? 0).fill(''),
    map: Array((q.type === 'categorize' ? q.spec.items : q.spec.lefts)?.length ?? 0).fill(null),
    code: q.spec.starter ?? '',
    parts: q.type === 'multi_part' ? q.spec.parts.map((_: unknown, i: number) => emptyAnswer(partQuestion(q, i))) : [],
    entries: [], picks: [], fixes: {}, none: false, placed: [], plays: 0, seconds: 0, started: null,
  };
}

/** A part of a multi_part question, as a question of its own. */
export const partQuestion = (q: PublicQuestion, i: number): PublicQuestion => ({ ...q, ...q.spec.parts[i], id: q.id * 100 + i + 1, hints: 0 });

export function partResult(r: SubmitResult, i: number): SubmitResult {
  const g = r.detail?.parts?.[i];
  const k = r.answer?.parts?.[i];
  return { ...r, score: g?.score ?? 0, correct: g?.correct ?? false, detail: g?.detail, answer: k?.answer ?? {}, explanation: k?.explanation ?? null };
}

export function hasAnswer(q: PublicQuestion, a: Answer): boolean {
  switch (q.type) {
    case 'mcq_single': return a.choice !== null;
    case 'mcq_multi': return a.choices.length > 0;
    case 'true_false': return a.tf !== null;
    case 'fill_blank':
    case 'cloze': return a.blanks.some((b) => b.trim());
    case 'numeric':
    case 'short_answer': return a.text.trim() !== '';
    case 'matching': return a.map.some((m) => m !== null);
    case 'ordering': return a.moved;
    case 'code': return a.code.trim() !== '' && a.code.trim() !== (q.spec.starter ?? '').trim();
    case 'hotspot': return a.point !== null;
    case 'flashcard': return true;
    case 'parametric':
    case 'output':
    case 'dictation': return a.text.trim() !== '';
    case 'multi_part': return a.parts.some((p, i) => hasAnswer(partQuestion(q, i), p));
    case 'categorize':
    case 'image_label': return a.map.some((m) => m !== null);
    case 'spot_error': return a.none || a.picks.length > 0;
    case 'table':
    case 'constraint': return a.blanks.some((b) => b.trim());
    case 'list_recall': return a.entries.length > 0 || a.text.trim() !== '';
    case 'parsons': return a.placed.length > 0;
    case 'sql': return a.code.trim() !== '';
    case 'speaking': return a.seconds > 0 || a.text.trim() !== '';
    case 'drill': return a.started !== null;
  }
}

export function toResponse(q: PublicQuestion, a: Answer): unknown {
  switch (q.type) {
    case 'mcq_single': return { choice: a.choice };
    case 'mcq_multi': return { choices: a.choices };
    case 'true_false': return { value: a.tf };
    case 'fill_blank':
    case 'cloze': return { blanks: a.blanks };
    case 'numeric': return { value: a.text };
    case 'short_answer': return { text: a.text };
    case 'matching': return { map: a.map };
    case 'ordering': return { order: a.order };
    case 'code': return { code: a.code };
    case 'hotspot': return { x: a.point?.x ?? null, y: a.point?.y ?? null };
    case 'flashcard': return {};
    case 'parametric': return { value: a.text, seed: q.spec.seed };
    case 'multi_part': return { parts: a.parts.map((p, i) => toResponse(partQuestion(q, i), p)) };
    case 'categorize':
    case 'image_label': return { map: a.map };
    case 'spot_error': return { picks: a.picks, fixes: Object.fromEntries(a.picks.map((i) => [i, a.fixes[i] ?? ''])), none: a.none };
    case 'table': return { blanks: a.blanks };
    case 'list_recall': return { entries: a.text.trim() ? [...a.entries, a.text.trim()] : a.entries };
    case 'constraint': return { values: a.blanks };
    case 'output':
    case 'dictation': return { text: a.text };
    case 'parsons': return { order: a.placed.map((p) => p.i), indents: a.placed.map((p) => p.indent) };
    case 'sql': return { sql: a.code };
    case 'speaking': return { transcript: a.text, seconds: a.seconds };
    case 'drill': return { blanks: a.blanks, seed: q.spec.seed };
  }
}

/** The reverse of toResponse: an answer given earlier, back in the inputs. Tolerates anything malformed. */
export function fromResponse(q: PublicQuestion, r: any): Answer {
  const a = emptyAnswer(q);
  if (!r) return a;
  const within = (n: number) => (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) < n;
  const blanks = (given: unknown) => a.blanks.map((_, i) => String((Array.isArray(given) ? given[i] : undefined) ?? ''));
  const map = (n: number) => a.map.map((_, i) => (within(n)(r.map?.[i]) ? r.map[i] : null));
  switch (q.type) {
    case 'mcq_single': return { ...a, choice: r.choice ?? null };
    case 'mcq_multi': return { ...a, choices: r.choices ?? [] };
    case 'true_false': return { ...a, tf: r.value ?? null };
    case 'fill_blank':
    case 'cloze':
    case 'table': return { ...a, blanks: blanks(r.blanks) };
    case 'constraint': return { ...a, blanks: blanks(r.values) };
    case 'drill': return { ...a, blanks: blanks(r.blanks), started: Date.now() };
    case 'numeric':
    case 'parametric': return { ...a, text: String(r.value ?? '') };
    case 'short_answer':
    case 'output':
    case 'dictation': return { ...a, text: String(r.text ?? '') };
    case 'matching':
    case 'image_label': return { ...a, map: map(q.spec.rights.length) };
    case 'categorize': return { ...a, map: map(q.spec.categories.length) };
    case 'ordering': {
      const order = (r.order ?? []).filter(within(a.order.length));
      return new Set(order).size === a.order.length ? { ...a, order, moved: true } : a;
    }
    case 'hotspot': return { ...a, point: r.x === null || r.y === null ? null : { x: r.x, y: r.y } };
    case 'spot_error': return { ...a, picks: (r.picks ?? []).filter(within(q.spec.segments.length)), fixes: r.fixes ?? {}, none: !!r.none };
    case 'list_recall': return { ...a, entries: r.entries ?? [] };
    case 'parsons': return { ...a, placed: (r.order ?? []).map((i: number, k: number) => ({ i, indent: r.indents?.[k] ?? 0 })).filter((p: { i: number }) => within(q.spec.pool.length)(p.i)) };
    // Something heard or memorised has been played once if any part was answered.
    case 'multi_part': return { ...a, parts: a.parts.map((_, i) => fromResponse(partQuestion(q, i), r.parts?.[i])), plays: 1 };
    case 'code': return { ...a, code: r.code ?? '' };
    case 'sql': return { ...a, code: r.sql ?? '' };
    case 'speaking': return { ...a, text: r.transcript ?? '', seconds: r.seconds ?? 0 };
    default: return a;
  }
}

/** Types whose answer is typed into a field (the runner focuses it and Enter shouldn't submit for multi-line ones). */
export const TEXT_TYPES = new Set(['fill_blank', 'cloze', 'numeric', 'short_answer', 'parametric', 'table', 'list_recall', 'constraint', 'output', 'dictation']);
export const MULTILINE = new Set(['short_answer', 'code', 'sql', 'output', 'speaking', 'multi_part']);

/** Prompt with fill-in blanks numbered (⟦n⟧ renders as a numbered slot). */
export function numberBlanks(prompt: string) {
  let n = 0;
  return prompt.replace(/\{\{\s*blank\s*\}\}/g, () => `⟦${++n}⟧`);
}

/** The prompt as shown while answering. */
export const displayPrompt = (q: PublicQuestion) => (q.type === 'fill_blank' || q.type === 'cloze' ? numberBlanks(q.prompt) : q.prompt);

export type SetAnswer = (patch: Partial<Answer>, kind?: string, data?: unknown) => void;

/** Keyboard bindings for answering (digits, t/f, arrows). Runner-level keys are layered on top. */
export function answerKeys(q: PublicQuestion, a: Answer, set: SetAnswer, locked: boolean): Record<string, (e: KeyboardEvent) => unknown> {
  if (locked) return {};
  const ord = displayOrder(q);
  const k: Record<string, (e: KeyboardEvent) => unknown> = {};
  if (q.type === 'mcq_single' || q.type === 'mcq_multi') {
    for (let i = 1; i <= Math.min(9, ord.options.length); i++)
      k[String(i)] = () => {
        const orig = ord.options[i - 1];
        if (q.type === 'mcq_single') set({ choice: orig }, 'change', orig);
        else set({ choices: a.choices.includes(orig) ? a.choices.filter((x) => x !== orig) : [...a.choices, orig] }, 'change', orig);
      };
  }
  if (q.type === 'true_false') {
    k['1'] = k.t = () => set({ tf: true }, 'change', true);
    k['2'] = k.f = () => set({ tf: false }, 'change', false);
  }
  if (q.type === 'matching' || q.type === 'image_label') {
    const rows = a.map.length;
    for (let i = 1; i <= Math.min(9, ord.rights.length); i++)
      k[String(i)] = () => set({ ...assign(a, a.cursor, ord.rights[i - 1]), cursor: Math.min(rows - 1, a.cursor + 1) }, 'change', [a.cursor, ord.rights[i - 1]]);
    k.ArrowDown = () => set({ cursor: Math.min(rows - 1, a.cursor + 1) });
    k.ArrowUp = () => set({ cursor: Math.max(0, a.cursor - 1) });
    k.Backspace = () => { const map = [...a.map]; map[a.cursor] = null; set({ map }, 'change', [a.cursor, null]); };
  }
  if (q.type === 'ordering') {
    const n = a.order.length;
    k.ArrowDown = () => set({ cursor: Math.min(n - 1, a.cursor + 1) });
    k.ArrowUp = () => set({ cursor: Math.max(0, a.cursor - 1) });
    k['alt+ArrowDown'] = () => move(a, set, a.cursor, a.cursor + 1);
    k['alt+ArrowUp'] = () => move(a, set, a.cursor, a.cursor - 1);
  }
  if (q.type === 'multi_part' && (q.spec.stimulus_mode === 'read' || a.plays)) {
    const i = a.cursor;
    return answerKeys(partQuestion(q, i), a.parts[i], (patch, kind, data) => set({ parts: a.parts.map((p, j) => (j === i ? { ...p, ...patch } : p)) }, kind, data), false);
  }
  if (q.type === 'categorize') {
    const rows = shuffleFor(q.id, q.spec.items.length, 4);
    q.spec.categories.forEach((_: string, c: number) => {
      k[String(c + 1)] = () => { const map = [...a.map]; map[rows[a.cursor]] = c; set({ map, cursor: Math.min(rows.length - 1, a.cursor + 1) }, 'change', [rows[a.cursor], c]); };
    });
    k.ArrowDown = () => set({ cursor: Math.min(rows.length - 1, a.cursor + 1) });
    k.ArrowUp = () => set({ cursor: Math.max(0, a.cursor - 1) });
  }
  if (q.type === 'parsons') {
    const left = shuffleFor(q.id, q.spec.pool.length, 5).filter((i) => !a.placed.some((p) => p.i === i));
    left.slice(0, 9).forEach((i, n) => { k[String(n + 1)] = () => set({ placed: [...a.placed, { i, indent: a.placed.at(-1)?.indent ?? 0 }], cursor: a.placed.length }, 'change', i); });
    if (a.placed.length) {
      const c = Math.min(a.cursor, a.placed.length - 1);
      const swap = (to: number) => { if (to < 0 || to >= a.placed.length) return; const p = [...a.placed]; [p[c], p[to]] = [p[to], p[c]]; set({ placed: p, cursor: to }, 'change', [c, to]); };
      const shift = (by: number) => set({ placed: a.placed.map((p, j) => (j === c ? { ...p, indent: Math.max(0, Math.min(8, p.indent + by)) } : p)) }, 'change');
      k.ArrowDown = () => set({ cursor: Math.min(a.placed.length - 1, c + 1) });
      k.ArrowUp = () => set({ cursor: Math.max(0, c - 1) });
      k['alt+ArrowDown'] = () => swap(c + 1);
      k['alt+ArrowUp'] = () => swap(c - 1);
      k.Backspace = () => set({ placed: a.placed.filter((_, j) => j !== c), cursor: Math.max(0, c - 1) }, 'change');
      if (q.spec.indent) { k.ArrowLeft = () => shift(-1); k.ArrowRight = () => shift(1); }
    }
  }
  if (q.type === 'drill' && !a.started) k.Enter = () => set({ started: Date.now(), cursor: 0 }, 'type');
  return k;
}

/** Assign right item r to left row i; a right can only be used once, so it is cleared elsewhere. */
function assign(a: Answer, i: number, r: number): Partial<Answer> {
  const map = a.map.map((m) => (m === r ? null : m));
  map[i] = r;
  return { map };
}

function move(a: Answer, set: SetAnswer, from: number, to: number) {
  if (to < 0 || to >= a.order.length || from === to) return;
  const order = [...a.order];
  const [x] = order.splice(from, 1);
  order.splice(to, 0, x);
  set({ order, cursor: to, moved: true }, 'change', [from, to]);
}

export const tone = (state: 'idle' | 'chosen' | 'right' | 'wrong' | 'dim') =>
  ({
    idle: 'border-line hover:border-line-strong hover:bg-hover',
    chosen: 'border-accent/70 bg-accent-soft',
    right: 'border-good/60 bg-good-soft',
    wrong: 'border-bad/60 bg-bad-soft',
    dim: 'border-line opacity-60',
  })[state];

/**
 * The answer input for any type. With `result`, it shows the correct answer inline.
 * `reveal` is the flashcard back-side toggle. `firstField` receives the first text field for focusing.
 */
export function AnswerInput(props: AnswerInputProps) {
  // The answer key is shown as a right answer.
  const keyed = props.result?.key ? keyAnswer(props.q, props.a, props.result) : null;
  return <Input {...props} {...keyed} />;
}

function keyAnswer(q: PublicQuestion, a: Answer, r: SubmitResult): { a: Answer; result: SubmitResult } | null {
  const k = r.answer;
  const n = (len: number) => [...Array(len).keys()];
  const yes = (len: number) => Array(len).fill(true);
  const ok = (patch: Partial<Answer>, detail?: unknown) => ({ a: { ...a, ...patch }, result: { ...r, score: 1, correct: true, detail } });
  switch (q.type) {
    case 'mcq_single': return ok({ choice: k.correct });
    case 'mcq_multi': return ok({ choices: k.correct });
    case 'true_false': return ok({ tf: k.correct });
    case 'fill_blank':
    case 'cloze': return ok({ blanks: k.blanks.map((b: any) => b.accept[0]) }, { blanks: yes(k.blanks.length) });
    case 'numeric':
    case 'parametric': return ok({ text: String(k.answer) });
    case 'matching': return ok({ map: n(k.pairs.length) }, { pairs: yes(k.pairs.length) });
    case 'ordering': return ok({ order: n(k.items.length) }, { positions: yes(k.items.length) });
    default: return null;
  }
}

interface AnswerInputProps {
  q: PublicQuestion; a: Answer; set: SetAnswer; result?: SubmitResult | null; locked?: boolean;
  firstField?: MutableRefObject<any>; revealed?: boolean;
  /** A timed drill ran out. */
  onTimeUp?: () => void;
}

function Input({ q, a, set, result, locked, firstField, revealed, onTimeUp }: AnswerInputProps) {
  const ord = displayOrder(q);
  const done = !!result || !!locked;

  switch (q.type) {
    case 'mcq_single':
    case 'mcq_multi': {
      const right = new Set<number>(result ? (q.type === 'mcq_single' ? [result.answer.correct] : result.answer.correct) : []);
      const chosen = new Set(q.type === 'mcq_single' ? (a.choice !== null ? [a.choice] : []) : a.choices);
      return (
        <div className="flex flex-col gap-2">
          {q.type === 'mcq_multi' && !result && <div className="text-[12.5px] text-faint mb-1">Select {q.spec.count === 1 ? 'one' : `all that apply (${q.spec.count})`}</div>}
          {ord.options.map((orig, i) => {
            const st = result ? (right.has(orig) ? 'right' : chosen.has(orig) ? 'wrong' : 'dim') : chosen.has(orig) ? 'chosen' : 'idle';
            return (
              <button
                key={orig}
                disabled={done}
                onClick={() => (q.type === 'mcq_single' ? set({ choice: orig }, 'change', orig) : set({ choices: a.choices.includes(orig) ? a.choices.filter((x) => x !== orig) : [...a.choices, orig] }, 'change', orig))}
                className={`flex items-start gap-3 text-left rounded-xl border px-4 py-3 transition-colors duration-100 ${tone(st)}`}
              >
                <Kbd className="mt-[3px] shrink-0">{i + 1}</Kbd>
                <Md src={q.spec.options[orig]} className="flex-1" />
                {result && right.has(orig) && <span className="text-good text-[12px] mt-0.5">correct</span>}
                {result && chosen.has(orig) && !right.has(orig) && <span className="text-bad text-[12px] mt-0.5">your answer</span>}
              </button>
            );
          })}
        </div>
      );
    }

    case 'true_false':
      return (
        <div className="grid grid-cols-2 gap-3">
          {[true, false].map((v, i) => {
            const st = result ? (result.answer.correct === v ? 'right' : a.tf === v ? 'wrong' : 'dim') : a.tf === v ? 'chosen' : 'idle';
            return (
              <button key={String(v)} disabled={done} onClick={() => set({ tf: v }, 'change', v)} className={`h-14 rounded-xl border flex items-center justify-center gap-3 text-[15px] transition-colors ${tone(st)}`}>
                <Kbd>{i + 1}</Kbd> {v ? 'True' : 'False'} <span className="text-faint text-[12px]">({v ? 't' : 'f'})</span>
              </button>
            );
          })}
        </div>
      );

    case 'fill_blank':
    case 'cloze': {
      const accept = (i: number) => (q.type === 'cloze' ? result?.answer.blanks?.[i]?.accept?.[0] : result?.detail?.accept?.[i]);
      return (
        <div className="flex flex-col gap-2.5">
          {a.blanks.map((b, i) => {
            const ok = result?.detail?.blanks?.[i];
            return (
              <div key={i} className="flex items-center gap-3 flex-wrap">
                <span className="w-5 text-right text-faint tabular-nums text-[13px]">{i + 1}</span>
                <input
                  ref={i === 0 ? firstField : undefined}
                  value={b}
                  disabled={done}
                  aria-label={`Blank ${i + 1}`}
                  onChange={(e) => { const v = [...a.blanks]; v[i] = e.target.value; set({ blanks: v }, 'type'); }}
                  className={`field max-w-sm ${result ? (ok ? 'border-good/60' : 'border-bad/60') : ''}`}
                />
                {result && !ok && accept(i) && <span className="text-[13px] text-muted">→ <span className="text-text">{accept(i)}</span></span>}
              </div>
            );
          })}
        </div>
      );
    }

    case 'numeric':
    case 'parametric':
      return (
        <div className="flex items-center gap-3 flex-wrap">
          <input
            ref={firstField}
            value={a.text}
            disabled={done}
            inputMode="decimal"
            placeholder="Your answer"
            onChange={(e) => set({ text: e.target.value }, 'type')}
            className={`field max-w-[240px] font-mono ${result ? (result.correct ? 'border-good/60' : 'border-bad/60') : ''}`}
          />
          {q.spec.unit && <span className="text-muted">{q.spec.unit}</span>}
          {result && !result.correct && (
            <span className="text-[13px] text-muted">→ <span className="text-text font-mono">{result.answer.answer}</span>{result.answer.tolerance ? <span className="text-faint"> (±{result.answer.relative ? `${result.answer.tolerance * 100}%` : result.answer.tolerance})</span> : null}</span>
          )}
        </div>
      );

    case 'short_answer':
      return (
        <div>
          <textarea
            ref={firstField}
            value={a.text}
            disabled={done}
            rows={q.spec.long ? 12 : 5}
            placeholder="Write your answer…  (Ctrl+Enter to submit)"
            onChange={(e) => set({ text: e.target.value }, 'type')}
            className="field text-[14.5px]"
          />
          {!result && q.spec.rubric?.length > 0 && <div className="mt-2 text-[12.5px] text-faint">Graded on: {q.spec.rubric.map((r: any) => `${r.criterion} (${r.points})`).join(' · ')}</div>}
        </div>
      );

    case 'flashcard':
      return revealed ? <div className="border-t border-line pt-6 fade-in"><Md src={q.spec.back} /></div> : null;

    case 'matching':
      return <Matching q={q} a={a} set={set} result={result} done={done} rights={ord.rights} />;

    case 'ordering':
      return <Ordering q={q} a={a} set={set} result={result} done={done} />;

    case 'hotspot':
      return <Hotspot q={q} a={a} set={set} result={result} done={done} />;

    case 'code':
      return <CodeAnswer q={q} a={a} set={set} result={result} done={done} />;

    default:
      return <ExtraInput q={q} a={a} set={set} result={result} done={done} firstField={firstField} onTimeUp={onTimeUp} />;
  }
}

export function Matching({ q, a, set, result, done, rights }: { q: PublicQuestion; a: Answer; set: SetAnswer; result?: SubmitResult | null; done: boolean; rights: number[] }) {
  const pos = new Map(rights.map((r, i) => [r, i + 1]));
  return (
    <div className="grid grid-cols-[1fr_1fr] gap-6 max-sm:grid-cols-1">
      <div className="flex flex-col gap-2">
        {q.spec.lefts.map((l: string, i: number) => {
          const m = a.map[i];
          const ok = result?.detail?.pairs?.[i];
          const st = result ? (ok ? 'right' : 'wrong') : !done && a.cursor === i ? 'chosen' : 'idle';
          return (
            <button key={i} disabled={done} onClick={() => set({ cursor: i })} className={`flex items-center gap-3 text-left rounded-xl border px-4 py-2.5 min-h-12 transition-colors ${tone(st)}`}>
              <Md src={l} className="flex-1 text-[14px]" />
              <span className={`shrink-0 max-w-[45%] text-[13px] ${m === null ? 'text-faint' : ''}`}>
                {m === null ? '—' : <span className="inline-flex items-center gap-1.5"><Kbd>{pos.get(m)}</Kbd><Md src={q.spec.rights[m]} inline className="inline" /></span>}
              </span>
              {result && !ok && <span className="text-[12px] text-muted shrink-0 max-w-[30%]">→ <Md src={q.spec.rights[i]} inline className="inline text-text" /></span>}
            </button>
          );
        })}
      </div>
      <div className="flex flex-col gap-2">
        {!done && <div className="text-[12px] text-faint -mb-0.5">Pick a row, then a match ({rights.length <= 9 ? 'or press its number' : 'click'}). ↑/↓ move rows.</div>}
        {rights.map((r, i) => {
          const used = a.map.includes(r);
          return (
            <button
              key={r}
              disabled={done}
              onClick={() => set({ ...assign(a, a.cursor, r), cursor: Math.min(a.map.length - 1, a.cursor + 1) }, 'change', [a.cursor, r])}
              className={`flex items-start gap-3 text-left rounded-xl border px-4 py-2.5 transition-colors ${done ? 'border-line' : used ? 'border-line opacity-50 hover:opacity-100' : tone('idle')}`}
            >
              <Kbd className="mt-[2px] shrink-0">{i + 1}</Kbd>
              <Md src={q.spec.rights[r]} className="flex-1 text-[14px]" />
            </button>
          );
        })}
      </div>
    </div>
  );
}

function Ordering({ q, a, set, result, done }: { q: PublicQuestion; a: Answer; set: SetAnswer; result?: SubmitResult | null; done: boolean }) {
  const [drag, setDrag] = useState<number | null>(null);
  return (
    <div>
      {!done && <div className="text-[12.5px] text-faint mb-2">Drag, or use ↑/↓ to pick and Alt+↑/↓ to move.</div>}
      <ol className="flex flex-col gap-2">
        {a.order.map((item, i) => {
          const ok = result?.detail?.positions?.[i];
          const st = result ? (ok ? 'right' : 'wrong') : !done && a.cursor === i ? 'chosen' : 'idle';
          return (
            <li
              key={item}
              draggable={!done}
              onDragStart={() => setDrag(i)}
              onDragOver={(e) => e.preventDefault()}
              onDrop={() => { if (drag !== null) move(a, set, drag, i); setDrag(null); }}
              onClick={() => !done && set({ cursor: i })}
              className={`flex items-center gap-3 rounded-xl border px-4 py-2.5 transition-colors ${done ? '' : 'cursor-grab active:cursor-grabbing'} ${drag === i ? 'opacity-40' : ''} ${tone(st)}`}
            >
              <span className="w-5 text-right text-faint tabular-nums text-[13px]">{i + 1}</span>
              <Md src={q.spec.items[item]} className="flex-1 text-[14px]" />
              {!done && (
                <span className="flex gap-0.5">
                  <button aria-label="Move up" className="w-6 h-6 rounded text-faint hover:text-text hover:bg-hover" onClick={(e) => { e.stopPropagation(); move(a, set, i, i - 1); }}>↑</button>
                  <button aria-label="Move down" className="w-6 h-6 rounded text-faint hover:text-text hover:bg-hover" onClick={(e) => { e.stopPropagation(); move(a, set, i, i + 1); }}>↓</button>
                </span>
              )}
            </li>
          );
        })}
      </ol>
      {result && !result.correct && (
        <div className="mt-4 text-[13px]">
          <div className="text-faint mb-1">Correct order</div>
          <ol className="list-decimal pl-5 text-muted space-y-0.5">{q.spec.items.map((it: string, i: number) => <li key={i}><Md src={it} inline /></li>)}</ol>
        </div>
      )}
    </div>
  );
}

function Hotspot({ q, a, set, result, done }: { q: PublicQuestion; a: Answer; set: SetAnswer; result?: SubmitResult | null; done: boolean }) {
  const regions: { x: number; y: number; w: number; h: number; label?: string }[] = result?.answer?.regions ?? [];
  return (
    <div>
      {!done && <div className="text-[12.5px] text-faint mb-2">Click the spot on the image.</div>}
      <div
        className={`relative inline-block max-w-full rounded-lg overflow-hidden border border-line select-none ${done ? '' : 'cursor-crosshair'}`}
        onClick={(e) => {
          if (done) return;
          const r = e.currentTarget.getBoundingClientRect();
          set({ point: { x: +((e.clientX - r.left) / r.width).toFixed(4), y: +((e.clientY - r.top) / r.height).toFixed(4) } }, 'change');
        }}
      >
        <img src={q.spec.image} alt="" draggable={false} className="block max-w-full max-h-[60vh]" />
        {regions.map((g, i) => (
          <div key={i} className="absolute border-2 rounded" style={{ left: `${g.x * 100}%`, top: `${g.y * 100}%`, width: `${g.w * 100}%`, height: `${g.h * 100}%`, borderColor: 'var(--good)', background: 'var(--good-soft)' }} title={g.label} />
        ))}
        {a.point && (
          <div
            className="absolute w-4 h-4 -ml-2 -mt-2 rounded-full border-2"
            style={{ left: `${a.point.x * 100}%`, top: `${a.point.y * 100}%`, borderColor: 'var(--panel)', background: result ? (result.correct ? 'var(--good)' : 'var(--bad)') : 'var(--accent)' }}
          />
        )}
      </div>
    </div>
  );
}

interface RunResult { results: { pass: boolean; hidden?: boolean; args?: unknown[]; expected?: unknown; actual?: string; error?: string; ms: number }[]; passed: number; total: number; error?: string; logs: string[] }

export function TestResults({ r }: { r: RunResult }) {
  return (
    <div className="mt-3 rounded-lg border border-line text-[12.5px] overflow-hidden">
      <div className={`px-3 py-2 flex justify-between ${r.passed === r.total ? 'text-good' : 'text-bad'}`}>
        <span>{r.passed} / {r.total} tests passed</span>
        {r.error && <span className="text-muted truncate ml-3">{r.error}</span>}
      </div>
      {r.results.map((t, i) => (
        <div key={i} className="px-3 py-1.5 border-t border-line font-mono text-[12px] flex gap-3">
          <span className={t.pass ? 'text-good' : 'text-bad'}>{t.pass ? 'pass' : 'fail'}</span>
          {t.hidden ? (
            <span className="text-faint">hidden test</span>
          ) : (
            <span className="text-muted min-w-0 truncate">
              ({(t.args ?? []).map((x) => JSON.stringify(x)).join(', ')}) → {t.error ? <span className="text-bad">{t.error}</span> : t.actual}
              {!t.pass && !t.error && <span className="text-faint"> · expected {JSON.stringify(t.expected)}</span>}
            </span>
          )}
        </div>
      ))}
      {r.logs.length > 0 && <pre className="px-3 py-2 border-t border-line text-[11.5px] text-muted whitespace-pre-wrap">{r.logs.join('\n')}</pre>}
    </div>
  );
}

function CodeAnswer({ q, a, set, result, done }: { q: PublicQuestion; a: Answer; set: SetAnswer; result?: SubmitResult | null; done: boolean }) {
  const [run, setRun] = useState<RunResult | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const runTests = async () => {
    if (!q.spec.auto || busyRef.current || done) return;
    busyRef.current = true;
    setBusy(true);
    try { setRun(await api.post<RunResult>('/code/run', { question_id: q.id, code: a.code })); }
    catch (e: any) { toast(e.message, 'bad'); }
    finally { busyRef.current = false; setBusy(false); }
  };
  useKeys({ "mod+'": runTests }, { allowInInput: ["mod+'"] });
  const visible = (q.spec.tests ?? []).filter((t: any) => !t.hidden);
  const hidden = (q.spec.tests ?? []).length - visible.length;
  return (
    <div>
      <div className="flex items-center justify-between text-[12px] text-faint mb-1.5">
        <span className="font-mono">{q.spec.language}{q.spec.auto ? ` · define ${q.spec.function_name}()` : ''}</span>
        <span>{q.spec.auto ? `${visible.length} visible test${visible.length === 1 ? '' : 's'}${hidden ? ` + ${hidden} hidden` : ''}` : 'graded against a reference solution'}</span>
      </div>
      <Suspense fallback={<div className="h-[180px] rounded-[10px] border border-line bg-[var(--code-bg)]" />}>
        <CodeEditor value={a.code} onChange={(v) => set({ code: v }, 'type')} language={q.spec.language} readOnly={done} autoFocus={!done} />
      </Suspense>
      {!done && q.spec.auto && (
        <div className="mt-2 flex items-center gap-2">
          <Button size="sm" onClick={runTests} disabled={busy} kbd="Ctrl '">{busy ? 'Running…' : 'Run tests'}</Button>
          <span className="text-[12px] text-faint">Ctrl+Enter submits</span>
        </div>
      )}
      {!result && run && <TestResults r={run} />}
      {result?.detail?.results && <TestResults r={result.detail} />}
    </div>
  );
}
