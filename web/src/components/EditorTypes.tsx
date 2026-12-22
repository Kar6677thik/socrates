import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { api, TYPE_LABELS, type PublicQuestion, type QType, type SubmitResult } from '../lib/api';
import { Md } from '../lib/md';
import { AnswerInput, answerKeys, displayPrompt, emptyAnswer, hasAnswer, toResponse, type Answer, type SetAnswer } from './answers';
import { ImageField, PromptField, Remove } from './EditorExtras';
import { Button, Field, toast } from './ui';

const CodeEditor = lazy(() => import('./CodeEditor'));

/**
 * Editing for the types in src/core/qtypes-extra.ts. Most are described by a list of fields (FORMS); tables, wrong
 * pieces, image labels and parts have their own small forms. Inputs keep raw text; `cleanExtra` turns it into the spec.
 */

type Kind = 'text' | 'mono' | 'area' | 'number' | 'bool' | 'select' | 'lines' | 'code' | 'rows' | 'example';
interface F { k: string; label: string; kind: Kind; hint?: string; options?: [string, string][]; of?: F[]; add?: string; ph?: string; rows?: number; lang?: string }

const LANGS: [string, string][] = ['javascript', 'typescript', 'python', 'java', 'c', 'cpp', 'go', 'rust', 'sql', 'bash'].map((l) => [l, l]);
const VOICE: F = { k: 'lang', label: 'Voice', kind: 'text', ph: 'en-IN' };
const RUBRIC: F = { k: 'rubric', label: 'Rubric', kind: 'rows', add: 'Add criterion', of: [{ k: 'criterion', label: 'Criterion', kind: 'text' }, { k: 'points', label: 'Points', kind: 'number' }] };

const FORMS: Partial<Record<QType, F[]>> = {
  parametric: [
    { k: 'variables', label: 'Variables', kind: 'rows', add: 'Add variable', hint: 'Write {{name}} in the question. Give each one a range (min and max), a list of choices, or a formula from the variables above it.', of: [
      { k: 'name', label: 'Name', kind: 'mono' }, { k: 'min', label: 'Min', kind: 'number' }, { k: 'max', label: 'Max', kind: 'number' }, { k: 'step', label: 'Step', kind: 'number' },
      { k: 'choices', label: 'or choices, one per line', kind: 'lines', rows: 1 }, { k: 'expr', label: 'or formula', kind: 'mono' },
    ] },
    { k: 'constraints', label: 'Conditions', kind: 'lines', hint: 'Optional, one per line, e.g. a > b', rows: 2 },
    { k: 'formula', label: 'Answer formula', kind: 'mono', hint: '+ - * / % ^, round(x, 2), sqrt, gcd, ncr, …' },
    { k: 'tolerance', label: 'Tolerance', kind: 'number', ph: 'automatic' }, { k: 'relative', label: 'Tolerance is a fraction of the answer', kind: 'bool' }, { k: 'unit', label: 'Unit', kind: 'text' },
  ],
  categorize: [{ k: 'categories', label: 'Groups', kind: 'rows', add: 'Add group', of: [{ k: 'name', label: 'Group', kind: 'text' }, { k: 'items', label: 'Its items, one per line', kind: 'lines', rows: 3 }] }],
  list_recall: [
    { k: 'answers', label: 'Answers', kind: 'lines', hint: 'One per line. Separate alternatives with |', rows: 6 },
    { k: 'required', label: 'How many to name', kind: 'number', ph: 'all' }, { k: 'in_order', label: 'Must be in this order', kind: 'bool' },
  ],
  constraint: [
    { k: 'fields', label: 'Numbers to fill in', kind: 'rows', add: 'Add number', of: [{ k: 'name', label: 'Name', kind: 'mono' }, { k: 'label', label: 'Label', kind: 'text' }] },
    { k: 'conditions', label: 'Conditions', kind: 'lines', hint: 'One per line; all must hold, e.g. a * b + c == 23', rows: 3 },
    { k: 'example', label: 'One answer that works', kind: 'example' },
    { k: 'min', label: 'Smallest', kind: 'number' }, { k: 'max', label: 'Largest', kind: 'number' }, { k: 'integer', label: 'Whole numbers only', kind: 'bool' }, { k: 'distinct', label: 'All different', kind: 'bool' },
  ],
  output: [
    { k: 'language', label: 'Language', kind: 'select', options: LANGS }, { k: 'code', label: 'Code', kind: 'code' },
    { k: 'expected_output', label: 'What it prints', kind: 'area', rows: 4 },
  ],
  parsons: [
    { k: 'language', label: 'Language', kind: 'select', options: LANGS }, { k: 'lines', label: 'Program, in the correct order', kind: 'code', hint: 'Shown shuffled, without its indentation.' },
    { k: 'distractors', label: 'Lines that do not belong', kind: 'lines', rows: 2 },
    { k: 'indent', label: 'Indentation must be right', kind: 'select', options: [['', 'Only for Python'], ['true', 'Yes'], ['false', 'No']] },
  ],
  sql: [
    { k: 'setup_sql', label: 'Tables and rows', kind: 'code', lang: 'sql', hint: 'CREATE TABLE and INSERT, SQLite syntax.' }, { k: 'solution_sql', label: 'Solution', kind: 'code', lang: 'sql', hint: 'Run when you save. Answers are compared by their rows.' },
    { k: 'order_matters', label: 'Row order matters', kind: 'bool' },
  ],
  dictation: [
    { k: 'text', label: 'Spoken text', kind: 'area', rows: 3 }, VOICE,
    { k: 'rate', label: 'Speed', kind: 'number', ph: '1' }, { k: 'plays', label: 'Plays', kind: 'number', ph: '3' },
  ],
  speaking: [
    { k: 'speak_mode', label: 'Task', kind: 'select', options: [['read_aloud', 'Read aloud'], ['repeat', 'Listen and repeat'], ['retell', 'Listen and retell'], ['respond', 'Answer freely']] },
    { k: 'text', label: 'Text to read, repeat or retell', kind: 'area', rows: 3 }, { k: 'model_answer', label: 'Model answer', kind: 'area', rows: 4, hint: 'What a good answer contains. For free answers and retelling.' }, RUBRIC,
    { k: 'prep_seconds', label: 'Thinking time (s)', kind: 'number', ph: '0' }, { k: 'speak_seconds', label: 'Speaking time (s)', kind: 'number', ph: '45' }, VOICE,
  ],
  drill: [
    { k: 'generator', label: 'Skill', kind: 'select', options: [['arithmetic', 'Mental arithmetic'], ['tables', 'Times tables'], ['percentages', 'Percentages'], ['number_series', 'Number series'], ['switch_challenge', 'Switch challenge'], ['digit_challenge', 'Digit challenge']] },
    { k: 'level', label: 'Level (1 to 3)', kind: 'number', ph: '1' }, { k: 'count', label: 'Items', kind: 'number', ph: '10' }, { k: 'limit_seconds', label: 'Time limit (s)', kind: 'number', ph: 'none' },
  ],
  multi_part: [
    { k: 'stimulus', label: 'Shared material', kind: 'area', rows: 5, hint: 'A passage, table, chart or scenario for all parts.' },
    { k: 'stimulus_mode', label: 'Shown as', kind: 'select', options: [['', 'Text that stays'], ['listen', 'Spoken, text hidden'], ['flash', 'Shown briefly, then hidden']] },
    { k: 'stimulus_seconds', label: 'Shown for (s)', kind: 'number', ph: '10' }, { k: 'plays', label: 'Plays', kind: 'number', ph: '2' }, VOICE,
  ],
};

export const EXTRA_DEFAULTS = {
  parametric: { variables: [{ name: 'a', min: 2, max: 20 }, { name: 'b', min: 2, max: 20 }], formula: 'a * b' },
  multi_part: { stimulus: '', parts: [{ type: 'mcq_single', prompt: '', options: ['', '', '', ''], correct: 0 }] },
  categorize: { categories: [{ name: '', items: [''] }, { name: '', items: [''] }] },
  spot_error: { segments: ['', '', ''], errors: [] },
  table: { columns: ['', ''], rows: [['', '{{}}'], ['', '{{}}']] },
  list_recall: { answers: [''] },
  image_label: { image: '', labels: [] },
  constraint: { fields: [{ name: 'a' }, { name: 'b' }], conditions: [''], example: {} },
  output: { language: 'python', code: '', expected_output: '' },
  parsons: { language: 'python', lines: [''] },
  sql: { setup_sql: '', solution_sql: '' },
  dictation: { text: '' },
  speaking: { speak_mode: 'read_aloud', text: '' },
  drill: { generator: 'arithmetic', level: 1, count: 10, limit_seconds: 120 },
};

export const isExtraType = (t: string): t is keyof typeof EXTRA_DEFAULTS => t in EXTRA_DEFAULTS;

const PARTS: QType[] = ['mcq_single', 'mcq_multi', 'true_false', 'fill_blank', 'cloze', 'numeric', 'matching', 'ordering', 'hotspot', 'categorize', 'spot_error', 'table', 'list_recall', 'image_label', 'constraint', 'output', 'parsons'];

// ---------------------------------------------------------------- Raw input → spec

const blank = (v: unknown) => v === undefined || v === null || (typeof v === 'string' && !v.trim());
const asNumber = (v: unknown) => (typeof v === 'string' && Number.isFinite(Number(v)) ? Number(v) : v);

function cleanField(f: F, v: any): any {
  if (f.kind === 'lines' || f.k === 'lines') {
    const xs = (v ?? []).filter((x: unknown) => !blank(x));
    return xs.length ? xs.map((x: any) => (f.k === 'choices' ? asNumber(typeof x === 'string' ? x.trim() : x) : f.k === 'lines' ? x : String(x).trim())) : undefined;
  }
  if (f.kind === 'rows') { const xs = (v ?? []).map((r: any) => cleanFields(f.of!, r)).filter((r: any) => Object.keys(r).length); return xs.length ? xs : undefined; }
  if (blank(v)) return undefined;
  if (f.kind === 'number') return asNumber(v);
  if (f.kind === 'bool') return v || undefined;
  if (f.k === 'indent') return String(v) === 'true';
  if (f.kind === 'example') return Object.fromEntries(Object.entries(v).filter(([, x]) => !blank(x)).map(([k, x]) => [k, asNumber(x)]));
  return f.kind === 'text' || f.kind === 'mono' ? String(v).trim() : v;
}
const cleanFields = (fs: F[], s: any) => Object.fromEntries(fs.map((f) => [f.k, cleanField(f, s[f.k])]).filter(([, v]) => v !== undefined));

export function cleanExtra(type: QType, s: any, cleanPart: (type: QType, spec: any) => any): any {
  const out: any = { ...s, ...Object.fromEntries((FORMS[type] ?? []).map((f) => [f.k, cleanField(f, s[f.k])])) };
  if (type === 'constraint') out.example = Object.fromEntries(Object.entries(out.example ?? {}).filter(([k]) => out.fields?.some((f: any) => f.name === k)));
  if (type === 'spot_error') {
    const keep = s.segments.map((x: string, i: number) => [x, i] as const).filter(([x]: [string]) => !blank(x));
    out.segments = keep.map(([x]: [string]) => (s.language ? x : x.trim()));
    out.errors = s.errors.flatMap((e: any) => {
      const index = keep.findIndex(([, i]: [string, number]) => i === e.index);
      const fix = (e.fix ?? []).map((x: string) => x.trim()).filter(Boolean);
      return index < 0 ? [] : [fix.length ? { index, fix } : { index }];
    });
    if (blank(s.language)) delete out.language;
  }
  if (type === 'image_label') { out.distractors = (s.distractors ?? []).map((x: string) => x.trim()).filter(Boolean); if (!out.distractors.length) delete out.distractors; }
  if (type === 'multi_part') out.parts = s.parts.map(({ type: t, prompt, points, explanation, ...spec }: any) => ({ type: t, prompt, ...(blank(points) ? {} : { points: asNumber(points) }), ...(blank(explanation) ? {} : { explanation }), ...cleanPart(t, spec) }));
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}

// ---------------------------------------------------------------- Forms

const lines = (v: unknown) => (Array.isArray(v) ? v.join('\n') : '');

function Control({ f, s, spec }: { f: F; s: any; spec: (p: any) => void }) {
  const v = s[f.k];
  const set = (x: unknown) => spec({ [f.k]: x });
  switch (f.kind) {
    case 'area': return f.k === 'stimulus' ? <PromptField value={v ?? ''} rows={f.rows} onChange={set} /> : <textarea className="field" rows={f.rows ?? 4} value={v ?? ''} onChange={(e) => set(e.target.value)} />;
    case 'lines': return <textarea className="field font-mono text-[13px]" rows={Math.max(f.rows ?? 3, Math.min(12, (v ?? []).length))} value={lines(v)} onChange={(e) => set(e.target.value.split('\n'))} />;
    case 'code': return <Suspense fallback={<div className="h-[120px]" />}><CodeEditor value={f.k === 'lines' ? lines(v) : v ?? ''} onChange={(x) => set(f.k === 'lines' ? x.split('\n') : x)} language={f.lang ?? s.language ?? ''} minHeight={90} /></Suspense>;
    case 'select': return <select className="field h-9" value={v === undefined ? '' : String(v)} onChange={(e) => set(e.target.value || undefined)}>{!f.options!.some(([o]) => o === String(v ?? '')) && <option value={String(v ?? '')}>{String(v ?? 'Choose')}</option>}{f.options!.map(([o, l]) => <option key={o} value={o}>{l}</option>)}</select>;
    case 'number': return <input className="field font-mono" inputMode="decimal" value={v ?? ''} placeholder={f.ph} aria-label={f.label} onChange={(e) => set(e.target.value)} />;
    case 'example': return (
      <div className="flex flex-wrap gap-3">
        {(s.fields ?? []).filter((x: any) => x.name).map((x: any, i: number) => <span key={i} className="flex items-center gap-1.5 font-mono text-[13px] text-muted">{x.name} = <input className="field w-20" value={v?.[x.name] ?? ''} aria-label={`Example for ${x.name}`} onChange={(e) => set({ ...v, [x.name]: e.target.value })} /></span>)}
      </div>
    );
    default: return <input className={`field ${f.kind === 'mono' ? 'font-mono' : ''}`} value={v ?? ''} placeholder={f.ph} aria-label={f.label} onChange={(e) => set(e.target.value)} />;
  }
}

function Rows({ f, s, spec }: { f: F; s: any; spec: (p: any) => void }) {
  const rows: any[] = s[f.k] ?? [];
  return (
    <div>
      <div className="text-[12.5px] font-medium text-muted mb-1.5">{f.label}</div>
      <div className="space-y-2">
        {rows.map((r, i) => (
          <div key={i} className="flex items-start gap-2 rounded-lg border border-line p-2.5">
            <div className="flex-1 grid gap-2 grid-cols-[repeat(auto-fit,minmax(84px,1fr))]">
              {f.of!.map((c) => (
                <label key={c.k} className={c.kind === 'lines' || c.kind === 'text' ? 'col-span-2 max-sm:col-span-1' : ''}>
                  <span className="block text-[11.5px] text-faint mb-0.5">{c.label}</span>
                  <Control f={c} s={r} spec={(p) => spec({ [f.k]: rows.map((x, j) => (j === i ? { ...x, ...p } : x)) })} />
                </label>
              ))}
            </div>
            <Remove onClick={() => spec({ [f.k]: rows.filter((_, j) => j !== i) })} />
          </div>
        ))}
        <Button type="button" size="sm" variant="ghost" onClick={() => spec({ [f.k]: [...rows, {}] })}>{f.add}</Button>
      </div>
      {f.hint && <div className="text-[12px] text-faint mt-1">{f.hint}</div>}
    </div>
  );
}

function TableForm({ s, spec }: { s: any; spec: (p: any) => void }) {
  const cols: string[] = s.columns, rows: string[][] = s.rows;
  const cell = (i: number, j: number, v: string) => spec({ rows: rows.map((r, a) => (a === i ? r.map((c, b) => (b === j ? v : c)) : r)) });
  return (
    <div>
      <div className="text-[12.5px] font-medium text-muted mb-1.5">Table</div>
      <div className="overflow-x-auto">
        <table className="w-full border-separate border-spacing-1">
          <thead><tr>{cols.map((c, j) => (
            <th key={j} className="min-w-[96px]"><div className="flex items-center"><input className="field h-8 font-medium" value={c} placeholder={`Column ${j + 1}`} aria-label={`Column ${j + 1}`} onChange={(e) => spec({ columns: cols.map((x, b) => (b === j ? e.target.value : x)) })} />
              {cols.length > 1 && <Remove label="Remove column" onClick={() => spec({ columns: cols.filter((_, b) => b !== j), rows: rows.map((r) => r.filter((_, b) => b !== j)) })} />}</div></th>
          ))}<th /></tr></thead>
          <tbody>{rows.map((r, i) => (
            <tr key={i}>{r.map((c, j) => <td key={j}><input className={`field h-8 font-mono text-[12.5px] ${/^\s*\{\{/.test(c) ? 'border-accent/60' : ''}`} value={c} aria-label={`Row ${i + 1}, column ${j + 1}`} onChange={(e) => cell(i, j, e.target.value)} /></td>)}
              <td><Remove label="Remove row" disabled={rows.length <= 1} onClick={() => spec({ rows: rows.filter((_, a) => a !== i) })} /></td></tr>
          ))}</tbody>
        </table>
      </div>
      <div className="flex gap-2 mt-1">
        <Button type="button" size="sm" variant="ghost" onClick={() => spec({ rows: [...rows, cols.map(() => '')] })}>Add row</Button>
        {cols.length < 8 && <Button type="button" size="sm" variant="ghost" onClick={() => spec({ columns: [...cols, ''], rows: rows.map((r) => [...r, '']) })}>Add column</Button>}
      </div>
      <div className="text-[12px] text-faint mt-1">Cells to fill in are written as {'{{answer}}'}, with alternatives after |</div>
    </div>
  );
}

function ErrorForm({ s, spec }: { s: any; spec: (p: any) => void }) {
  const segs: string[] = s.segments;
  const errors: { index: number; fix?: string[] }[] = s.errors ?? [];
  const at = (i: number) => errors.find((e) => e.index === i);
  return (
    <div>
      <div className="text-[12.5px] font-medium text-muted mb-1.5">Text, in pieces</div>
      <div className="space-y-2">
        {segs.map((x, i) => {
          const e = at(i);
          return (
            <div key={i} className="flex items-start gap-2">
              <input className={`field ${s.language ? 'font-mono text-[13px]' : ''}`} value={x} aria-label={`Piece ${i + 1}`} onChange={(ev) => spec({ segments: segs.map((y, j) => (j === i ? ev.target.value : y)) })} />
              <label className="flex items-center gap-1.5 text-[12px] text-muted h-9"><input type="checkbox" checked={!!e} onChange={() => spec({ errors: e ? errors.filter((y) => y.index !== i) : [...errors, { index: i }] })} />wrong</label>
              {e && <textarea className="field" rows={Math.max(1, e.fix?.length ?? 1)} value={lines(e.fix)} placeholder="Correction (optional)" aria-label="Accepted corrections, one per line" onChange={(ev) => spec({ errors: errors.map((y) => (y.index === i ? { ...y, fix: ev.target.value.split('\n') } : y)) })} />}
              <Remove disabled={segs.length <= 2} onClick={() => spec({ segments: segs.filter((_, j) => j !== i), errors: errors.filter((y) => y.index !== i).map((y) => (y.index > i ? { ...y, index: y.index - 1 } : y)) })} />
            </div>
          );
        })}
      </div>
      <div className="flex items-center gap-3 mt-2">
        <Button type="button" size="sm" variant="ghost" onClick={() => spec({ segments: [...segs, ''] })}>Add piece</Button>
        <label className="flex items-center gap-2 text-[12.5px] text-muted">Code in <input className="field h-8 w-32" value={s.language ?? ''} placeholder="not code" onChange={(e) => spec({ language: e.target.value })} /></label>
      </div>
      <div className="text-[12px] text-faint mt-1">Tick none if there is no error. Corrections go one per line.</div>
    </div>
  );
}

function ImageLabelForm({ s, spec }: { s: any; spec: (p: any) => void }) {
  const labels: { x: number; y: number; label: string }[] = s.labels ?? [];
  return (
    <>
      <ImageField s={s} spec={spec} />
      {s.image && (
        <div>
          <div className="text-[12.5px] font-medium text-muted mb-1.5">Labels</div>
          <div className="relative inline-block max-w-full rounded-lg overflow-hidden border border-line cursor-crosshair select-none"
            onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); if (labels.length < 12) spec({ labels: [...labels, { x: +((e.clientX - r.left) / r.width).toFixed(4), y: +((e.clientY - r.top) / r.height).toFixed(4), label: '' }] }); }}>
            <img src={s.image} alt="" draggable={false} className="block max-w-full max-h-[50vh]" />
            {labels.map((l, i) => <span key={i} style={{ left: `${l.x * 100}%`, top: `${l.y * 100}%` }} className="absolute -translate-x-1/2 -translate-y-1/2 w-6 h-6 rounded-full bg-accent text-accent-ink text-[12px] font-semibold grid place-items-center">{i + 1}</span>)}
          </div>
          <div className="mt-2 space-y-1.5">
            {labels.map((l, i) => (
              <div key={i} className="flex items-center gap-2"><span className="w-5 text-faint text-right text-[12.5px]">{i + 1}</span>
                <input className="field h-8" value={l.label} placeholder="Label" onChange={(e) => spec({ labels: labels.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)) })} />
                <Remove onClick={() => spec({ labels: labels.filter((_, j) => j !== i) })} /></div>
            ))}
          </div>
          <div className="text-[12px] text-faint mt-1">Click the image to add a point.</div>
        </div>
      )}
      <Field label="Labels that do not belong" hint="Optional, one per line."><Control f={{ k: 'distractors', label: '', kind: 'lines', rows: 2 }} s={s} spec={spec} /></Field>
    </>
  );
}

function PartsForm({ s, spec, Spec, defaults }: { s: any; spec: (p: any) => void; Spec: SpecForm; defaults: (t: QType) => any }) {
  const parts: any[] = s.parts;
  const set = (i: number, p: any) => spec({ parts: parts.map((x, j) => (j === i ? p : x)) });
  return (
    <div className="space-y-4">
      <div className="text-[12.5px] font-medium text-muted mb-1.5">Parts</div>
      {parts.map((p, i) => (
        <div key={i} className="rounded-xl border border-line p-4 space-y-4">
          <div className="flex items-center gap-3">
            <span className="text-faint tabular-nums">{i + 1}</span>
            <select className="field h-9" value={p.type} aria-label={`Type of part ${i + 1}`} onChange={(e) => { const t = e.target.value as QType; set(i, { type: t, prompt: p.prompt, points: p.points, explanation: p.explanation, ...defaults(t) }); }}>
              {PARTS.map((t) => <option key={t} value={t}>{TYPE_LABELS[t]}</option>)}
            </select>
            <input className="field h-9 w-20 font-mono" inputMode="decimal" value={p.points ?? ''} placeholder="1 pt" aria-label="Points" onChange={(e) => set(i, { ...p, points: e.target.value })} />
            <Remove disabled={parts.length <= 1} onClick={() => spec({ parts: parts.filter((_, j) => j !== i) })} />
          </div>
          <PromptField rows={2} value={p.prompt} onChange={(prompt) => set(i, { ...p, prompt })} />
          <Spec type={p.type} prompt={p.prompt} s={p} spec={(patch) => set(i, { ...p, ...patch })} />
          <input className="field" value={p.explanation ?? ''} placeholder="Explanation (optional)" aria-label="Explanation" onChange={(e) => set(i, { ...p, explanation: e.target.value })} />
        </div>
      ))}
      {parts.length < 12 && <Button type="button" size="sm" variant="ghost" onClick={() => spec({ parts: [...parts, { type: parts.at(-1)!.type, prompt: '', ...defaults(parts.at(-1)!.type) }] })}>Add part</Button>}
    </div>
  );
}

export type SpecForm = (p: { type: QType; prompt: string; s: any; spec: (patch: any) => void }) => React.ReactNode;

export function ExtraForm({ type, s, spec, Spec, defaults }: { type: QType; s: any; spec: (p: any) => void; Spec: SpecForm; defaults: (t: QType) => any }) {
  const fields = (FORMS[type] ?? []).filter((f) => !(type === 'multi_part' && ((f.k === 'stimulus_seconds' && s.stimulus_mode !== 'flash') || (['plays', 'lang'].includes(f.k) && s.stimulus_mode !== 'listen'))));
  const small = fields.filter((f) => f.kind === 'number' || (f.kind === 'text' && f.ph) || f.k === 'unit');
  return (
    <>
      {type === 'table' && <TableForm s={s} spec={spec} />}
      {type === 'spot_error' && <ErrorForm s={s} spec={spec} />}
      {type === 'image_label' && <ImageLabelForm s={s} spec={spec} />}
      {fields.filter((f) => !small.includes(f) && f.kind !== 'bool').map((f) => (f.kind === 'rows' ? <Rows key={f.k} f={f} s={s} spec={spec} /> : <Field key={f.k} label={f.label} hint={f.hint}><Control f={f} s={s} spec={spec} /></Field>))}
      {small.length > 0 && <div className="grid gap-3 grid-cols-[repeat(auto-fit,minmax(110px,1fr))]">{small.map((f) => <Field key={f.k} label={f.label} hint={f.hint}><Control f={f} s={s} spec={spec} /></Field>)}</div>}
      {fields.filter((f) => f.kind === 'bool').map((f) => <label key={f.k} className="flex items-center gap-2 text-[13px] text-muted"><input type="checkbox" checked={!!s[f.k]} onChange={(e) => spec({ [f.k]: e.target.checked || undefined })} />{f.label}</label>)}
      {type === 'multi_part' && <PartsForm s={s} spec={spec} Spec={Spec} defaults={defaults} />}
    </>
  );
}

// ---------------------------------------------------------------- Preview and trial

interface Tried {
  valid: boolean; errors?: string[]; seed: number; shown: { prompt: string; spec: any }; answer: any; explanation: string | null;
  result?: { grade_status: 'auto' | 'pending'; score: number | null; correct: boolean | null; detail?: any; note?: string };
  other_runs?: { prompt: string; answer: unknown }[];
}

/** The question as it will be asked, from the server's own validator and grader. `mode` try = answer it; nothing is saved. */
export function TryQuestion({ item, mode }: { item: { type: QType } & Record<string, unknown>; mode: 'key' | 'try' }) {
  const [t, setT] = useState<Tried | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [run, setRun] = useState(0);
  const json = JSON.stringify(item);
  useEffect(() => {
    let live = true;
    const h = setTimeout(async () => {
      try {
        const r = await api.post<Tried>('/questions/try', { item: JSON.parse(json) });
        if (!live) return;
        setErrors(r.valid ? [] : r.errors ?? ['Not finished yet.']);
        setT(r.valid ? r : null);
      } catch (e: any) { if (live) { setErrors([e.message]); setT(null); } }
    }, 400);
    return () => { live = false; clearTimeout(h); };
  }, [json, run]);
  if (errors.length) return <div className="text-[13px] text-muted space-y-1"><div className="text-faint">Still needed:</div>{errors.map((e, i) => <div key={i}>{e.startsWith('prompt:') ? 'The question text' : e}</div>)}</div>;
  if (!t) return <div className="text-[13px] text-faint">Loading…</div>;
  const q: PublicQuestion = { id: 0, type: item.type, prompt: t.shown.prompt, spec: t.shown.spec, hints: 0, difficulty: 3, group_id: null, tags: [], version: 1 };
  return <Trial key={`${mode}-${t.seed}`} q={q} t={t} item={item} mode={mode} again={() => { setT(null); setRun((r) => r + 1); }} />;
}

function Trial({ q, t, item, mode, again }: { q: PublicQuestion; t: Tried; item: Record<string, unknown>; mode: 'key' | 'try'; again: () => void }) {
  const [a, setA] = useState<Answer>(() => emptyAnswer(q));
  const [r, setR] = useState<Tried | null>(null);
  const [busy, setBusy] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const set: SetAnswer = (p) => setA((x) => ({ ...x, ...p }));
  const check = async () => {
    if (busy || r) return;
    setBusy(true);
    try { setR(await api.post<Tried>('/questions/try', { item, response: toResponse(q, a), seed: t.seed })); } catch (e: any) { toast(e.message, 'bad'); } finally { setBusy(false); }
  };
  const base = { attempt_id: 0, rating: null, next_due: null };
  const result: SubmitResult | null = mode === 'key'
    ? { ...base, key: true, grade_status: 'auto', score: 1, correct: null, answer: t.answer, explanation: null }
    : r?.result ? { ...base, ...r.result, answer: r.answer, explanation: r.explanation } : null;
  // Arrow and number keys work here only while the panel has focus, so they never clash with the form.
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (mode === 'key' || r || (e.target as HTMLElement).matches('input, textarea, [contenteditable=true]') || e.ctrlKey || e.metaKey) return;
    const fn = answerKeys(q, a, set, false)[`${e.altKey ? 'alt+' : ''}${e.key}`];
    if (fn && !((e.target as HTMLElement).tagName === 'BUTTON' && e.key === 'Enter')) { e.preventDefault(); fn(e.nativeEvent); }
  };
  return (
    <div ref={box} tabIndex={mode === 'try' ? 0 : undefined} onKeyDown={onKeyDown} className="outline-none">
      <Md src={displayPrompt(q)} className="text-[15px]" />
      <div className="mt-4"><AnswerInput q={q} a={a} set={set} result={result} revealed={revealed || mode === 'key'} onTimeUp={check} /></div>
      {mode === 'key' && t.other_runs && (
        <div className="mt-4 text-[13px]"><div className="text-[12px] text-faint mb-1">Other runs</div>{t.other_runs.map((o, i) => <div key={i} className="flex gap-3 text-muted"><Md src={o.prompt} inline className="flex-1" /><span className="font-mono text-good">{String(o.answer)}</span></div>)}</div>
      )}
      {mode === 'try' && (
        <div className="mt-5 flex items-center gap-3">
          {q.type === 'flashcard' ? <Button type="button" onClick={() => setRevealed((x) => !x)}>{revealed ? 'Hide answer' : 'Show answer'}</Button>
            : !r ? <Button type="button" variant="primary" disabled={!hasAnswer(q, a) || busy} onClick={check}>{busy ? 'Checking…' : 'Check'}</Button>
              : <Button type="button" onClick={again}>Try again</Button>}
          {r?.result && <span className={`text-[13px] ${r.result.correct ? 'text-good' : r.result.score === null ? 'text-muted' : 'text-bad'}`}>{r.result.score === null ? r.result.note : `${Math.round(r.result.score * 100)}%`}</span>}
          <span className="text-[12px] text-faint ml-auto">Nothing is saved.</span>
        </div>
      )}
      {mode === 'key' && item.type === 'parametric' && t.explanation && <div className="mt-4"><div className="text-[12px] text-faint mb-1">Explanation</div><Md src={t.explanation} className="text-muted" /></div>}
      {mode === 'try' && r?.explanation && <Md src={r.explanation} className="mt-4 text-[13.5px] text-muted" />}
    </div>
  );
}
