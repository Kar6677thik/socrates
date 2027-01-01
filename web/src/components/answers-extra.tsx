import { lazy, Suspense, useEffect, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { api, type PublicQuestion, type SubmitResult } from '../lib/api';
import { Md } from '../lib/md';
import { useKeys } from '../lib/keys';
import { canTranscribe, onDevice, setTranscribe, speak, stopSpeaking, transcribe, transcribeOn } from '../lib/speech';
import { AnswerInput, Matching, displayPrompt, partQuestion, partResult, shuffleFor, tone, type Answer, type SetAnswer } from './answers';
import { Button, Kbd, toast } from './ui';

const CodeEditor = lazy(() => import('./CodeEditor'));

/** Inputs for the types defined in src/core/qtypes-extra.ts. `result.key` shows the answer key without judging anything. */
interface P { q: PublicQuestion; a: Answer; set: SetAnswer; result?: SubmitResult | null; done: boolean; firstField?: MutableRefObject<any>; onTimeUp?: () => void }

export function ExtraInput(p: P) {
  switch (p.q.type) {
    case 'multi_part': return <MultiPart {...p} />;
    case 'categorize': return <Categorize {...p} />;
    case 'spot_error': return <SpotError {...p} />;
    case 'table': return <TableFill {...p} />;
    case 'list_recall': return <ListRecall {...p} />;
    case 'image_label': return <ImageLabel {...p} />;
    case 'constraint': return <Constraint {...p} />;
    case 'output': return <Output {...p} />;
    case 'parsons': return <Parsons {...p} />;
    case 'sql': return <Sql {...p} />;
    case 'dictation': return <Dictation {...p} />;
    case 'speaking': return <Speaking {...p} />;
    case 'drill': return <Drill {...p} />;
    default: return null;
  }
}

const Hint = ({ children }: { children: ReactNode }) => <div className="text-[12.5px] text-faint mb-2">{children}</div>;
const mark = (ok: boolean) => (ok ? 'border-good/60' : 'border-bad/60');
const fence = (code: string, lang = '') => '```' + lang + '\n' + code + '\n```';

/** Plays spoken text a limited number of times; the count lives in the answer so leaving and coming back keeps it. */
function PlayButton({ text, plays, a, set, done, lang, rate }: { text: string; plays: number; a: Answer; set: SetAnswer; done: boolean; lang?: string; rate?: number }) {
  const [on, setOn] = useState(false);
  useEffect(() => () => stopSpeaking(), [done]);
  const left = plays - a.plays;
  const play = async () => {
    if (on) { stopSpeaking(); return; }
    setOn(true);
    if (!done) set({ plays: a.plays + 1 }, 'type');
    try { await speak(text, { lang, rate }); } catch (e: any) { toast(e.message, 'bad'); } finally { setOn(false); }
  };
  return (
    <div className="flex items-center gap-3">
      <Button onClick={play} disabled={!done && !on && left <= 0}>{on ? '■ Stop' : a.plays || done ? '▶ Play again' : '▶ Play'}</Button>
      {!done && <span className="text-[12.5px] text-faint">{left > 0 ? `${left} play${left === 1 ? '' : 's'} left` : 'No plays left'}</span>}
    </div>
  );
}

function WordDiffView({ diff }: { diff: { w: string; s: string; said?: string }[] }) {
  return (
    <div className="mt-3 text-[14.5px] leading-7">
      {diff.map((d, i) => (
        <span key={i} className="mr-1.5 inline-block">
          {d.s === 'ok' ? d.w : d.s === 'extra' ? <s className="text-bad">{d.w}</s> : (
            <><span className="text-good font-medium">{d.w}</span>{d.said ? <s className="text-bad ml-1 text-[13px]">{d.said}</s> : <span className="text-bad text-[11px] ml-0.5">missed</span>}</>
          )}
        </span>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- Multi-part

function MultiPart({ q, a, set, result, done }: P) {
  const s = q.spec;
  const flash = s.stimulus_mode === 'flash', listen = s.stimulus_mode === 'listen';
  const [showing, setShowing] = useState(false);
  const [left, setLeft] = useState(0);
  useEffect(() => {
    if (!showing) return;
    const end = Date.now() + s.stimulus_seconds * 1000;
    setLeft(s.stimulus_seconds);
    const t = setInterval(() => { const l = Math.ceil((end - Date.now()) / 1000); setLeft(l); if (l <= 0) setShowing(false); }, 200);
    return () => clearInterval(t);
  }, [showing, s.stimulus_seconds]);
  // Memory and listening: the questions only appear once the material has been seen or heard.
  const locked = !done && ((flash && (!a.plays || showing)) || (listen && !a.plays));
  const setPart = (i: number): SetAnswer => (patch, kind, data) => set({ parts: a.parts.map((x, j) => (j === i ? { ...x, ...patch } : x)), cursor: i }, kind, data);
  const total = s.parts.reduce((n: number, p: any) => n + p.points, 0);
  return (
    <div>
      {s.stimulus && (
        <div className="rounded-xl border border-line bg-panel px-5 py-4 mb-6 overflow-x-auto">
          {done || s.stimulus_mode === 'read' || showing ? (
            <>
              {showing && <div className="text-[12.5px] text-warn mb-2 tabular-nums">Hides in {left} s</div>}
              {listen && <div className="text-[12px] text-faint mb-2">Transcript</div>}
              <Md src={s.stimulus} />
            </>
          ) : listen ? (
            <PlayButton text={s.stimulus} plays={s.plays} a={a} set={set} done={false} lang={s.lang} />
          ) : a.plays ? <div className="text-muted text-[13.5px]">Hidden. Answer from memory.</div> : (
            <div className="flex items-center gap-3 flex-wrap">
              <Button variant="primary" onClick={() => { setShowing(true); set({ plays: 1 }, 'type'); }}>Show for {s.stimulus_seconds} s</Button>
              <span className="text-[12.5px] text-faint">You see it once, then answer from memory.</span>
            </div>
          )}
        </div>
      )}
      {!locked && (
        <div className="space-y-8">
          {s.parts.map((p: any, i: number) => {
            const pq = partQuestion(q, i);
            const pr = result ? partResult(result, i) : null;
            return (
              <section key={i} aria-label={`Part ${i + 1}`} onFocusCapture={() => { if (!done && a.cursor !== i) set({ cursor: i }); }} onPointerDown={() => { if (!done && a.cursor !== i) set({ cursor: i }); }}
                className={`border-l-2 pl-4 transition-colors ${!done && a.cursor === i ? 'border-accent' : 'border-line'}`}>
                <div className="flex gap-2.5 mb-3">
                  <span className="text-faint tabular-nums text-[14px] mt-[2px]">{i + 1}.</span>
                  <Md src={displayPrompt(pq)} className="flex-1 text-[15px]" />
                  {p.points * s.parts.length !== total && <span className="text-[12px] text-faint mt-1 whitespace-nowrap">{p.points} pt</span>}
                </div>
                <AnswerInput q={pq} a={a.parts[i]} set={setPart(i)} result={pr} locked={done} />
                {pr?.explanation && <Md src={pr.explanation} className="mt-3 text-[13.5px] text-muted" />}
              </section>
            );
          })}
        </div>
      )}
      {!done && !locked && s.parts.length > 1 && <div className="mt-5 text-[12.5px] text-faint">Number keys answer the highlighted part. <Kbd>Ctrl ↵</Kbd> checks everything.</div>}
    </div>
  );
}

// ---------------------------------------------------------------- Sort into groups

function Categorize({ q, a, set, result, done }: P) {
  const { items, categories } = q.spec as { items: string[]; categories: string[] };
  const right: number[] = result?.answer?.categories?.flatMap((c: any, k: number) => c.items.map(() => k)) ?? [];
  return (
    <div>
      {!done && <Hint>Press a group's number, or click it. ↑/↓ move between rows.</Hint>}
      <div className="flex flex-col gap-2">
        {shuffleFor(q.id, items.length, 4).map((i, row) => {
          const ok = result?.key || a.map[i] === right[i];
          const st = result ? (ok ? 'right' : 'wrong') : !done && a.cursor === row ? 'chosen' : 'idle';
          return (
            <div key={i} onClick={() => !done && set({ cursor: row })} className={`flex items-center gap-3 flex-wrap rounded-xl border px-4 py-2 ${tone(st)}`}>
              <Md src={items[i]} className="flex-1 min-w-[140px] text-[14px]" />
              <div className="flex flex-wrap gap-1.5">
                {categories.map((c, k) => {
                  const on = result?.key ? right[i] === k : a.map[i] === k;
                  const good = result && right[i] === k;
                  return (
                    <button key={k} disabled={done} aria-pressed={on} onClick={(e) => { e.stopPropagation(); const map = [...a.map]; map[i] = on ? null : k; set({ map, cursor: row }, 'change', [i, k]); }}
                      className={`h-7 px-2.5 rounded-md border text-[12.5px] ${good ? 'border-good/60 bg-good-soft text-text' : on ? (result ? 'border-bad/60 bg-bad-soft' : 'border-accent/70 bg-accent-soft text-text') : `border-line text-muted ${done ? 'opacity-50' : 'hover:border-line-strong hover:text-text'}`}`}>
                      {!done && a.cursor === row && <span className="font-mono text-[10.5px] text-faint mr-1.5">{k + 1}</span>}<Md src={c} inline className="inline" />
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- Spot the error

function SpotError({ q, a, set, result, done }: P) {
  const { segments, language, fix } = q.spec as { segments: string[]; language?: string; fix: boolean };
  const errors: { index: number; fix?: string[] }[] = result?.answer?.errors ?? [];
  const wrong = new Map(errors.map((e) => [e.index, e]));
  const toggle = (i: number) => set({ picks: a.picks.includes(i) ? a.picks.filter((x) => x !== i) : [...a.picks, i].sort((x, y) => x - y), none: false }, 'change', i);
  const cls = (i: number) => {
    const on = a.picks.includes(i);
    if (result) return wrong.has(i) ? (on || result.key ? 'border-good/60 bg-good-soft' : 'border-bad/60 border-dashed') : on ? 'border-bad/60 bg-bad-soft' : 'border-transparent';
    return on ? 'border-accent/70 bg-accent-soft' : 'border-transparent hover:bg-hover';
  };
  const noneRight = result && !errors.length;
  return (
    <div>
      {!done && <Hint>Click {language ? 'the wrong line' : 'the wrong part'}{fix ? ', then type it corrected' : ''}. There may be more than one, or none.</Hint>}
      {language ? (
        <div className="rounded-lg border border-line bg-[var(--code-bg)] py-2 font-mono text-[13px] overflow-x-auto">
          {segments.map((s, i) => (
            <button key={i} disabled={done} onClick={() => toggle(i)} aria-pressed={a.picks.includes(i)} className={`flex w-full gap-3 text-left px-3 py-0.5 border whitespace-pre ${cls(i)}`}><span className="w-5 text-right text-faint shrink-0">{i + 1}</span>{s}</button>
          ))}
        </div>
      ) : (
        <div className="text-[17px] leading-[2.1]">
          {segments.map((s, i) => <button key={i} disabled={done} onClick={() => toggle(i)} aria-pressed={a.picks.includes(i)} className={`rounded-md border px-1.5 mr-0.5 ${cls(i)}`}><Md src={s} inline className="inline" /></button>)}
        </div>
      )}
      <div className="mt-3">
        <button disabled={done} aria-pressed={a.none} onClick={() => set({ none: !a.none, picks: [] }, 'change', 'none')} className={`h-8 px-3 rounded-lg border text-[13px] ${tone(result ? (noneRight ? 'right' : a.none ? 'wrong' : 'dim') : a.none ? 'chosen' : 'idle')}`}>No error</button>
      </div>
      {fix && !done && a.picks.map((i) => (
        <label key={i} className="mt-3 flex items-center gap-3 flex-wrap text-[13px]">
          <span className={`text-muted ${language ? 'font-mono' : ''}`}>{segments[i].trim()}</span><span className="text-faint">→</span>
          <input className={`field max-w-sm ${language ? 'font-mono' : ''}`} value={a.fixes[i] ?? ''} placeholder="Corrected" onChange={(e) => set({ fixes: { ...a.fixes, [i]: e.target.value } }, 'type')} />
        </label>
      ))}
      {errors.map((e) => {
        const got = a.fixes[e.index], ok = result?.detail?.fixes?.[e.index];
        return e.fix ? (
          <div key={e.index} className="mt-3 text-[13.5px]">
            <s className="text-muted">{segments[e.index].trim()}</s> → <span className="text-good font-medium">{e.fix[0]}</span>
            {got && !ok && <span className="text-bad ml-2">you wrote: {got}</span>}
          </div>
        ) : null;
      })}
    </div>
  );
}

// ---------------------------------------------------------------- Table

function TableFill({ q, a, set, result, done, firstField }: P) {
  const { columns, rows } = q.spec as { columns: string[]; rows: (string | { blank: number })[][] };
  const key: string[] = result?.answer?.rows?.flat().flatMap((c: string) => { const m = c.match(/^\s*\{\{([\s\S]+)\}\}\s*$/); return m ? [m[1].split('|')[0].trim()] : []; }) ?? [];
  return (
    <div className="overflow-x-auto rounded-xl border border-line">
      <table className="w-full text-[14px] border-collapse [&_.md]:[overflow-wrap:normal]!">
        <thead><tr>{columns.map((c, i) => <th key={i} className="text-left font-medium text-muted text-[13px] px-3 py-2 border-b border-line bg-elev"><Md src={c} inline /></th>)}</tr></thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className="border-t border-line first:border-t-0">
              {r.map((c, j) => {
                if (typeof c === 'string') return <td key={j} className="px-3 py-2 align-middle"><Md src={c} inline /></td>;
                const ok = result?.key || result?.detail?.blanks?.[c.blank];
                return (
                  <td key={j} className="px-2 py-1.5 min-w-[90px] align-top">
                    <input ref={c.blank === 0 ? firstField : undefined} disabled={done} aria-label={`${columns[j]}, row ${i + 1}`} value={result?.key ? key[c.blank] : a.blanks[c.blank] ?? ''}
                      onChange={(e) => { const v = [...a.blanks]; v[c.blank] = e.target.value; set({ blanks: v }, 'type'); }} className={`field h-8 ${result ? mark(ok) : ''}`} />
                    {result && !ok && <div className="text-[12px] text-good mt-0.5 px-1">{key[c.blank]}</div>}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------- Recall a list

function ListRecall({ q, a, set, result, done, firstField }: P) {
  const { need, in_order } = q.spec as { need: number; in_order: boolean };
  const hits: number[] = result?.detail?.hits ?? [];
  const given = done && a.text.trim() ? [...a.entries, a.text] : a.entries;
  const missed: string[] = result?.key ? result.answer.answers.map((x: string) => x.split('|')[0]) : result ? result.detail?.missed ?? result.answer.answers.map((x: string) => x.split('|')[0]) : [];
  return (
    <div>
      <Hint>{done ? '' : `Name ${need}${in_order ? ', in order' : ', in any order'}. Enter adds one.`}</Hint>
      <ol className="flex flex-col gap-1.5 mb-2">
        {given.map((e, i) => (
          <li key={i} className={`flex items-center gap-3 rounded-lg border px-3 py-1.5 text-[14px] ${result ? tone(hits[i] >= 0 ? 'right' : 'wrong') : 'border-line'}`}>
            <span className="w-5 text-right text-faint tabular-nums text-[12.5px]">{i + 1}</span><span className="flex-1">{e}</span>
            {!done && <button aria-label={`Remove ${e}`} className="text-faint hover:text-text px-1" onClick={() => set({ entries: a.entries.filter((_, j) => j !== i) }, 'change')}>×</button>}
          </li>
        ))}
      </ol>
      {!done && (
        <div className="flex items-center gap-3">
          <input ref={firstField} className="field max-w-sm" value={a.text} placeholder={`${Math.min(a.entries.length + 1, need)} of ${need}`} aria-label="Next item" onChange={(e) => set({ text: e.target.value }, 'type')}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && a.text.trim()) { e.preventDefault(); set({ entries: [...a.entries, a.text.trim()], text: '' }, 'type'); } }} />
          <span className="text-[12.5px] text-faint tabular-nums whitespace-nowrap">{a.entries.length} / {need}</span>
        </div>
      )}
      {missed.length > 0 && <div className="mt-3 text-[13.5px]"><span className="text-faint">{result?.key ? 'Answers: ' : 'Not named: '}</span><span className="text-good">{missed.join(' · ')}</span></div>}
    </div>
  );
}

// ---------------------------------------------------------------- Label the image

function ImageLabel({ q, a, set, result, done }: P) {
  const { image, points, rights } = q.spec as { image: string; points: { x: number; y: number }[]; rights: string[] };
  const shown = result?.key ? { ...a, map: points.map((_, i) => i) } : a;
  const r = result?.key ? { ...result, detail: { pairs: points.map(() => true) } } : result;
  return (
    <div>
      <div className="relative inline-block max-w-full rounded-lg overflow-hidden border border-line select-none mb-4">
        <img src={image} alt="" draggable={false} className="block max-w-full max-h-[50vh]" />
        {points.map((p, i) => (
          <button key={i} disabled={done} onClick={() => set({ cursor: i })} aria-label={`Point ${i + 1}`} style={{ left: `${p.x * 100}%`, top: `${p.y * 100}%` }}
            className={`absolute -translate-x-1/2 -translate-y-1/2 w-6 h-6 rounded-full border-2 border-[var(--panel)] text-[12px] font-semibold grid place-items-center text-accent-ink ${!done && a.cursor === i ? 'bg-accent ring-2 ring-accent/40' : 'bg-accent/80'}`}>{i + 1}</button>
        ))}
      </div>
      <Matching q={q} a={shown} set={set} result={r} done={done} rights={q.spec.seen ?? shuffleFor(q.id, rights.length, 1)} />
    </div>
  );
}

// ---------------------------------------------------------------- Any valid answer

function Constraint({ q, a, set, result, done, firstField }: P) {
  const { fields, rules } = q.spec as { fields: { name: string; label?: string }[]; rules: string };
  const ex = result?.answer?.example;
  return (
    <div>
      {!done && <Hint>Any answer that works counts.{rules ? ` Use ${rules}.` : ''}</Hint>}
      <div className="flex flex-wrap gap-4">
        {fields.map((f, i) => (
          <label key={f.name} className="text-[13px] text-muted">
            <span className="block mb-1">{f.label ?? f.name}</span>
            <input ref={i === 0 ? firstField : undefined} disabled={done} inputMode="decimal" className={`field w-24 font-mono ${result ? mark(!!result.key || !!result.correct) : ''}`} value={result?.key ? String(ex?.[f.name] ?? '') : a.blanks[i] ?? ''}
              onChange={(e) => { const v = [...a.blanks]; v[i] = e.target.value; set({ blanks: v }, 'type'); }} />
          </label>
        ))}
      </div>
      {result && !result.key && !result.correct && (
        <div className="mt-3 text-[13.5px] text-muted">
          {result.detail?.why && <div>Not valid: {result.detail.why}.</div>}
          <div>One answer that works: <span className="text-good font-mono">{fields.map((f) => `${f.label ?? f.name} = ${ex?.[f.name]}`).join(', ')}</span></div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- Predict the output

function Output({ q, a, set, result, done, firstField }: P) {
  const want: string[] = result?.answer?.expected_output?.replace(/\s+$/, '').split('\n') ?? [];
  return (
    <div>
      <Md src={fence(q.spec.code, q.spec.language)} className="mb-4" />
      {!result?.key && (
        <>
          <div className="text-[12.5px] text-faint mb-1.5">Output</div>
          <textarea ref={firstField} disabled={done} rows={Math.max(3, Math.min(12, a.text.split('\n').length + 1))} spellCheck={false} value={a.text} placeholder="Exactly what it prints, line by line" onChange={(e) => set({ text: e.target.value }, 'type')} className={`field font-mono text-[13.5px] ${result ? mark(!!result.correct) : ''}`} />
        </>
      )}
      {result && !result.correct && (
        <div className="mt-3">
          <div className="text-[12.5px] text-faint mb-1">Prints</div>
          <pre className="rounded-lg border border-line bg-[var(--code-bg)] px-3 py-2 text-[13px] font-mono overflow-x-auto">
            {want.map((l, i) => <div key={i} className={result.key || result.detail?.lines?.[i] ? '' : 'text-good'}>{l || ' '}</div>)}
          </pre>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- Arrange the code

const INDENT = 24;

function Parsons({ q, a, set, result, done }: P) {
  const { pool, need, indent } = q.spec as { pool: string[]; need: number | null; indent: boolean };
  const [drag, setDrag] = useState<number | null>(null);
  const left = shuffleFor(q.id, pool.length, 5).filter((i) => !a.placed.some((p) => p.i === i));
  const move = (from: number, to: number) => {
    if (to < 0 || to >= a.placed.length || from === to) return;
    const placed = [...a.placed]; const [x] = placed.splice(from, 1); placed.splice(to, 0, x);
    set({ placed, cursor: to }, 'change', [from, to]);
  };
  const shift = (k: number, by: number) => set({ placed: a.placed.map((p, j) => (j === k ? { ...p, indent: Math.max(0, Math.min(8, p.indent + by)) } : p)), cursor: k }, 'change');
  const add = (i: number) => set({ placed: [...a.placed, { i, indent: a.placed.at(-1)?.indent ?? 0 }], cursor: a.placed.length }, 'change', i);
  const line = 'font-mono text-[13px] whitespace-pre-wrap break-words';
  const lines: string[] = result?.detail?.lines ?? [];
  return (
    <div>
      {!done && <Hint>Click lines in the order they run{need ? '' : '; some do not belong'}. {indent ? 'Indentation counts: use ← →. ' : ''}Drag or ↑ ↓ to reorder.</Hint>}
      {!result?.key && (
        <ol className="rounded-xl border border-line bg-[var(--code-bg)] p-2 min-h-16 space-y-1">
          {!a.placed.length && <li className="text-faint text-[13px] px-2 py-3">Your program appears here.</li>}
          {a.placed.map((p, k) => (
            <li key={p.i} draggable={!done} onDragStart={() => setDrag(k)} onDragOver={(e) => e.preventDefault()} onDrop={() => { if (drag !== null) move(drag, k); setDrag(null); }} onClick={() => !done && set({ cursor: k })}
              className={`flex items-center gap-2 rounded-md border px-2 py-1 ${done ? '' : 'cursor-grab'} ${tone(result ? (lines[k] === 'ok' ? 'right' : 'wrong') : a.cursor === k ? 'chosen' : 'idle')}`}>
              <span className={`flex-1 min-w-0 ${line}`} style={{ paddingLeft: p.indent * INDENT }}>{pool[p.i]}</span>
              {lines[k] === 'indent' && <span className="text-[11.5px] text-warn whitespace-nowrap">indentation</span>}
              {!done && (
                <span className="flex shrink-0">
                  {([['←', 'Indent less', () => shift(k, -1)], ['→', 'Indent more', () => shift(k, 1)], ['↑', 'Move up', () => move(k, k - 1)], ['↓', 'Move down', () => move(k, k + 1)], ['×', 'Take out', () => set({ placed: a.placed.filter((_, j) => j !== k), cursor: Math.max(0, k - 1) }, 'change')]] as const).map(([t, label, fn]) => (
                    <button key={t} aria-label={label} title={label} className="w-6 h-6 rounded text-faint hover:text-text hover:bg-hover" onClick={(e) => { e.stopPropagation(); fn(); }}>{t}</button>
                  ))}
                </span>
              )}
            </li>
          ))}
        </ol>
      )}
      {!done && left.length > 0 && (
        <div className="mt-3 flex flex-col gap-1.5">
          {left.map((i, n) => <button key={i} onClick={() => add(i)} className={`flex items-start gap-2.5 text-left rounded-md border px-2.5 py-1.5 ${tone('idle')} ${line}`}>{n < 9 && <Kbd className="shrink-0">{n + 1}</Kbd>}<span>{pool[i]}</span></button>)}
        </div>
      )}
      {result && !result.correct && <div className="mt-4"><div className="text-[12.5px] text-faint mb-1">{result.key ? 'Program' : 'Correct program'}</div><Md src={fence(result.answer.lines.join('\n'), q.spec.language)} /></div>}
    </div>
  );
}

// ---------------------------------------------------------------- SQL

interface Rows { columns: string[]; rows: unknown[][]; truncated?: boolean }
function ResultTable({ t, title }: { t: Rows; title: string }) {
  return (
    <div className="min-w-0">
      <div className="text-[12px] text-faint mb-1">{title}{t.truncated ? ' (first rows)' : ''}</div>
      <div className="overflow-auto max-h-72 rounded-lg border border-line">
        <table className="text-[12.5px] font-mono w-full">
          <thead><tr>{t.columns.map((c, i) => <th key={i} className="text-left font-medium text-muted px-2.5 py-1.5 bg-elev sticky top-0 whitespace-nowrap">{c}</th>)}</tr></thead>
          <tbody>{t.rows.map((r, i) => <tr key={i} className="border-t border-line">{r.map((v, j) => <td key={j} className={`px-2.5 py-1 whitespace-nowrap ${v === null ? 'text-faint' : ''}`}>{v === null ? 'NULL' : String(v)}</td>)}</tr>)}</tbody>
        </table>
        {!t.rows.length && <div className="px-2.5 py-2 text-[12.5px] text-faint">No rows</div>}
      </div>
    </div>
  );
}

function Sql({ q, a, set, result, done }: P) {
  const saved = q.id > 0;
  const [tables, setTables] = useState<(Rows & { name: string })[] | null>(null);
  const [run, setRun] = useState<{ actual?: Rows; error?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (saved) api.post<any>('/code/run', { question_id: q.id }).then((r) => setTables(r.tables)).catch(() => {}); }, [q.id, saved]);
  const go = async () => {
    if (busy || done || !saved || !a.code.trim()) return;
    setBusy(true);
    try { setRun(await api.post('/code/run', { question_id: q.id, sql: a.code })); } catch (e: any) { toast(e.message, 'bad'); } finally { setBusy(false); }
  };
  useKeys({ "mod+'": go }, { allowInInput: ["mod+'"] });
  const d = result?.detail;
  return (
    <div>
      {tables?.length ? <div className="grid gap-4 mb-3 grid-cols-[repeat(auto-fit,minmax(220px,1fr))]">{tables.map((t) => <ResultTable key={t.name} t={t} title={t.name} />)}</div> : null}
      <details className="mb-4 text-[13px]" open={!saved}><summary className="cursor-pointer text-muted hover:text-text">Table definitions</summary><Md src={fence(q.spec.setup_sql, 'sql')} className="mt-2" /></details>
      {!result?.key && (
        <Suspense fallback={<div className="h-[120px] rounded-[10px] border border-line bg-[var(--code-bg)]" />}>
          <CodeEditor value={a.code} onChange={(v) => set({ code: v }, 'type')} language="sql" readOnly={done} autoFocus={!done && saved} minHeight={110} />
        </Suspense>
      )}
      {!done && <div className="mt-2 flex items-center gap-2">{saved && <Button size="sm" onClick={go} disabled={busy} kbd="Ctrl '">{busy ? 'Running…' : 'Run query'}</Button>}<span className="text-[12px] text-faint">SQLite syntax. Column names do not matter{q.spec.order_matters ? '; row order does' : ''}. Ctrl+Enter checks.</span></div>}
      {!result && run && <div className="mt-3">{run.error ? <div className="text-bad text-[13px] font-mono">{run.error}</div> : run.actual && <ResultTable t={run.actual} title="Your result" />}</div>}
      {result && (
        <div className="mt-4 space-y-4">
          {d?.error && <div className="text-bad text-[13px] font-mono">{d.error}</div>}
          {d?.verdict === 'wrong_order' && <div className="text-warn text-[13.5px]">Right rows, wrong order.</div>}
          {d && d.verdict !== 'right' && <div className="grid grid-cols-2 gap-4 max-sm:grid-cols-1">{d.actual && <ResultTable t={d.actual} title="Your result" />}{d.expected && <ResultTable t={d.expected} title="Expected" />}</div>}
          <div><div className="text-[12.5px] text-faint mb-1">{result.key ? 'Solution' : 'One solution'}</div><Md src={fence(result.answer.solution_sql, 'sql')} /></div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- Dictation

function Dictation({ q, a, set, result, done, firstField }: P) {
  const s = q.spec;
  return (
    <div>
      <PlayButton text={s.say} plays={s.plays} a={a} set={set} done={done} lang={s.lang} rate={s.rate} />
      {!result?.key && <textarea ref={firstField} rows={3} disabled={done} spellCheck={false} autoComplete="off" value={a.text} placeholder="Type what you hear" onChange={(e) => set({ text: e.target.value }, 'type')} className={`field mt-4 text-[15px] ${result ? mark(!!result.correct) : ''}`} />}
      {result?.key ? <div className="mt-3 text-[14.5px]">{s.say}</div> : result && !result.correct && (result.detail?.diff ? <WordDiffView diff={result.detail.diff} /> : <div className="mt-3 text-[14.5px] text-good">{s.say}</div>)}
    </div>
  );
}

// ---------------------------------------------------------------- Speaking

const SPEAK_HELP: Record<string, string> = {
  read_aloud: 'Read the text aloud.', repeat: 'Listen, then say it back word for word.', retell: 'Listen once, then retell it in your own words.', respond: 'Answer out loud.',
};

function Speaking({ q, a, set, result, done }: P) {
  const s = q.spec;
  const lang = s.lang ?? 'en-IN';
  const [phase, setPhase] = useState<'idle' | 'prep' | 'rec'>('idle');
  const [left, setLeft] = useState(0);
  const [audio, setAudio] = useState<string | null>(null);
  const [auto, setAuto] = useState(transcribeOn);
  const live = useRef<{ rec?: MediaRecorder; stream?: MediaStream; sr?: { stop: () => void }; started: number; timer?: ReturnType<typeof setInterval>; gone: boolean }>({ started: 0, gone: false });
  const setRef = useRef(set); setRef.current = set;

  const stop = () => {
    const l = live.current;
    clearInterval(l.timer);
    if (l.rec?.state === 'recording') { setRef.current({ seconds: Math.max(1, Math.round((Date.now() - l.started) / 1000)) }, 'change', 'recorded'); l.rec.stop(); }
    l.sr?.stop();
    l.stream?.getTracks().forEach((t) => t.stop());
    if (!l.gone) setPhase('idle');
  };
  useEffect(() => { live.current.gone = false; return () => { live.current.gone = true; stop(); stopSpeaking(); }; }, []);
  useEffect(() => () => { if (audio) URL.revokeObjectURL(audio); }, [audio]);

  useEffect(() => { if (done) stop(); }, [done]);

  const countdown = (sec: number, then: () => void) => {
    const end = Date.now() + sec * 1000;
    setLeft(sec);
    clearInterval(live.current.timer);
    live.current.timer = setInterval(() => { const l = Math.ceil((end - Date.now()) / 1000); setLeft(Math.max(0, l)); if (l <= 0) { clearInterval(live.current.timer); then(); } }, 200);
  };
  const record = async () => {
    stopSpeaking();
    const l = live.current;
    try {
      l.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch { setPhase('idle'); toast('The microphone is not available. Allow it for this site, or speak and grade yourself.', 'bad'); return; }
    if (l.gone) { l.stream.getTracks().forEach((t) => t.stop()); return; }
    const chunks: Blob[] = [];
    const rec = (l.rec = new MediaRecorder(l.stream));
    rec.ondataavailable = (e) => chunks.push(e.data);
    rec.onstop = () => { if (!l.gone) setAudio(URL.createObjectURL(new Blob(chunks, { type: rec.mimeType }))); };
    setRef.current({ text: '', seconds: 0 }, 'type');
    l.started = Date.now();
    rec.start();
    setPhase('rec');
    countdown(s.speak_seconds, stop);
    if (auto && canTranscribe()) {
      const local = await onDevice(lang);
      if (!l.gone && l.rec === rec && rec.state === 'recording') l.sr = transcribe(lang, local, (t) => setRef.current({ text: t }, 'type'), (m) => toast(m, 'bad'));
    }
  };
  const begin = () => { if (s.prep_seconds > 0 && !a.seconds) { setPhase('prep'); countdown(s.prep_seconds, record); } else record(); };
  const heard = !s.say || a.plays > 0;
  const d = result?.detail;

  return (
    <div>
      {!done && <Hint>{SPEAK_HELP[s.speak_mode]} Up to {s.speak_seconds} s{s.prep_seconds ? `, after ${s.prep_seconds} s to think` : ''}.</Hint>}
      {s.text && <div className="rounded-xl border border-line bg-panel px-5 py-4 text-[17px] leading-[1.7] mb-4">{s.text}</div>}
      {s.say && <div className="mb-4"><PlayButton text={s.say} plays={s.speak_mode === 'repeat' ? 2 : 1} a={a} set={set} done={done} lang={s.lang} /></div>}
      {!done && (
        <div className="flex items-center gap-3 flex-wrap">
          {phase === 'idle' && <Button variant={a.seconds ? 'secondary' : 'primary'} disabled={!heard} onClick={begin}>{a.seconds ? '● Record again' : '● Record'}</Button>}
          {phase === 'prep' && <><span className="text-warn tabular-nums">Think: {left} s</span><Button onClick={() => { clearInterval(live.current.timer); record(); }}>Start now</Button></>}
          {phase === 'rec' && <><span className="text-bad tabular-nums">● Recording, {left} s left</span><Button variant="primary" onClick={stop}>■ Stop</Button></>}
          {!heard && <span className="text-[12.5px] text-faint">Listen first.</span>}
          {heard && phase === 'idle' && !a.seconds && <Button variant="ghost" onClick={() => set({ seconds: 1 }, 'change')}>I said it without recording</Button>}
        </div>
      )}
      {audio && phase === 'idle' && <audio controls src={audio} className="mt-4 w-full max-w-md" />}
      {!done && canTranscribe() && phase === 'idle' && (
        <label className="mt-4 flex items-start gap-2 text-[12.5px] text-muted max-w-lg">
          <input type="checkbox" className="mt-0.5" checked={auto} onChange={(e) => { setAuto(e.target.checked); setTranscribe(e.target.checked); }} />
          <span>Turn my speech into text, so it can be scored. Unless your browser can do this on the device, it sends the audio to its own speech service. The recording itself never leaves this tab.</span>
        </label>
      )}
      {!done && (a.text || (a.seconds > 0 && auto)) && phase !== 'prep' && <div className="mt-3"><div className="text-[12.5px] text-faint mb-1">What was heard (correct it if it misheard you)</div><textarea rows={3} className="field text-[14px]" value={a.text} readOnly={phase === 'rec'} onChange={(e) => set({ text: e.target.value }, 'type')} /></div>}
      {result && !result.key && (
        <div className="mt-3">
          {d?.wpm != null && <div className="text-[13px] text-muted">{Math.round(d.accuracy * 100)}% of the words · {d.wpm} words per minute{d.fillers ? ` · ${d.fillers} filler${d.fillers === 1 ? '' : 's'}` : ''}</div>}
          {d?.diff ? <WordDiffView diff={d.diff} /> : a.text && <div className="text-[14px] text-muted whitespace-pre-wrap">{a.text}</div>}
        </div>
      )}
      {result && s.say && <div className="mt-3 text-[13.5px]"><span className="text-faint">Text: </span>{s.say}</div>}
    </div>
  );
}

// ---------------------------------------------------------------- Drill

function Drill({ q, a, set, result, done, onTimeUp }: P) {
  const { items, help, limit_seconds } = q.spec as { items: string[]; help: string; limit_seconds?: number };
  const [now, setNow] = useState(Date.now());
  const input = useRef<HTMLInputElement>(null);
  const timeUp = useRef(onTimeUp); timeUp.current = onTimeUp;
  const end = a.started && limit_seconds ? a.started + limit_seconds * 1000 : null;
  const over = end !== null && now >= end;
  const running = !done && !!a.started && !over;
  useEffect(() => { if (!running) return; const t = setInterval(() => setNow(Date.now()), 200); return () => clearInterval(t); }, [running]);
  useEffect(() => { if (over && !done) timeUp.current?.(); }, [over, done]);
  useEffect(() => { if (running) input.current?.focus(); }, [running, a.cursor]);

  if (result) {
    const d: { ok: boolean; answer: string }[] = result.detail?.items ?? [];
    return (
      <div className="rounded-xl border border-line overflow-hidden">
        {items.map((it, i) => (
          <div key={i} className={`flex items-center gap-4 px-4 py-1.5 text-[14px] ${i ? 'border-t border-line' : ''}`}>
            <span className="flex-1 font-mono">{it}</span>
            {!result.key && <span className={`font-mono ${d[i]?.ok ? 'text-good' : 'text-bad'}`}>{a.blanks[i]?.trim() || '–'}</span>}
            {!d[i]?.ok && d[i] && <span className="font-mono text-muted">→ {d[i].answer}</span>}
          </div>
        ))}
      </div>
    );
  }
  if (!a.started)
    return (
      <div>
        <p className="text-muted text-[14px] mb-4 max-w-xl">{items.length} items{limit_seconds ? `, ${limit_seconds} s` : ''}. {help} Enter goes to the next one; leave it empty to skip.</p>
        {!done && <Button variant="primary" size="lg" kbd="↵" onClick={() => { setNow(Date.now()); set({ started: Date.now(), cursor: 0 }, 'type'); }}>Start</Button>}
      </div>
    );
  const last = a.cursor === items.length - 1;
  return (
    <div>
      <div className="flex justify-between text-[12.5px] text-faint tabular-nums mb-2"><span>{a.cursor + 1} / {items.length}</span>{end !== null && <span className={end - now < 10_000 ? 'text-bad' : ''}>{Math.max(0, Math.ceil((end - now) / 1000))} s</span>}</div>
      <div className="h-1 rounded-full bg-elev overflow-hidden mb-6"><div className="h-full bg-accent" style={{ width: `${(a.cursor / items.length) * 100}%` }} /></div>
      <div className="font-mono text-[26px] max-sm:text-[20px] text-center py-4 break-words">{items[a.cursor]}</div>
      <form className="flex justify-center gap-2" onSubmit={(e) => e.preventDefault()}>
        <input ref={input} className="field w-48 text-center font-mono text-[18px] h-11" autoComplete="off" inputMode={/challenge/.test(q.spec.generator) ? 'numeric' : 'text'} aria-label="Answer" disabled={!running} value={a.blanks[a.cursor] ?? ''}
          onChange={(e) => { const v = [...a.blanks]; v[a.cursor] = e.target.value; set({ blanks: v }, 'type'); }}
          onKeyDown={(e) => { if (e.key === 'Enter' && !last && !e.ctrlKey && !e.metaKey) { e.preventDefault(); set({ cursor: a.cursor + 1 }); } }} />
        {!last && <Button type="button" className="h-11" onClick={() => set({ cursor: a.cursor + 1 })}>Next item</Button>}
      </form>
      <p className="text-center text-[12.5px] text-faint mt-3">{over ? 'Time is up.' : help}</p>
      {a.cursor > 0 && !over && <div className="text-center mt-2"><button className="text-[12.5px] text-muted hover:text-text" onClick={() => set({ cursor: a.cursor - 1 })}>← Back</button></div>}
    </div>
  );
}

