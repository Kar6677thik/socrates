import { useEffect, useRef, useState, type ReactNode } from 'react';
import { fmtMs, pct, TYPE_LABELS, type PublicQuestion, type SubmitResult } from '../lib/api';
import { Md, MdLine } from '../lib/md';
import { useKeys } from '../lib/keys';
import { Button, Card, Chip, Modal } from './ui';
import { AnswerInput, answerKeys, displayPrompt, hasAnswer, MULTILINE, TEXT_TYPES, type Answer, type SetAnswer } from './answers';
import { Feedback, clock } from './Feedback';

/** Taking an exam: questions in any order, a question list, marking for review, a countdown. Used by your own exams and by shared tests, so nothing here calls the server. */
export function ExamScreen({ title, noun, qs, answers, set, idx, go, marked, onMark, deadline, startedAt, onSubmit, topic, footer, keys, note }: {
  title: string; noun: string; qs: PublicQuestion[]; answers: Record<number, Answer>; set: SetAnswer; idx: number; go: (i: number) => void;
  marked: Set<number>; onMark: (id: number) => void; deadline: number | null; startedAt: number;
  /** Called by the button, and once when time runs out. */
  onSubmit: (timeUp: boolean) => void;
  topic?: string; footer?: ReactNode; keys?: Record<string, () => void>; note?: ReactNode;
}) {
  const [confirm, setConfirm] = useState(false);
  const [, tick] = useState(0);
  const firstField = useRef<any>(null);
  const current = useRef<HTMLButtonElement>(null);
  const q = qs[idx];
  const a = answers[q.id];

  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    if (TEXT_TYPES.has(q.type)) setTimeout(() => firstField.current?.focus(), 0);
    current.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [q]);
  const submit = useRef(onSubmit);
  submit.current = onSubmit;
  useEffect(() => {
    if (!deadline) return;
    const t = setTimeout(() => submit.current(true), Math.max(0, deadline - Date.now()));
    return () => clearTimeout(t);
  }, [deadline]);

  const bindings: Record<string, (e: KeyboardEvent) => unknown> = confirm
    ? {}
    : {
        ArrowRight: () => go(idx + 1), ']': () => go(idx + 1),
        ArrowLeft: () => go(idx - 1), '[': () => go(idx - 1),
        Enter: () => { if (MULTILINE.has(q.type)) return false; go(idx + 1); },
        m: () => onMark(q.id),
        'mod+Enter': () => setConfirm(true),
        Escape: () => { if (document.activeElement instanceof HTMLElement && document.activeElement !== document.body) document.activeElement.blur(); else setConfirm(true); },
        ...keys,
        ...answerKeys(q, a, set, false),
      };
  useKeys(bindings, { allowInInput: ['Escape'] });

  const answeredCount = qs.filter((x) => hasAnswer(x, answers[x.id])).length;
  const remaining = deadline ? deadline - Date.now() : null;

  return (
    <div className="min-h-full flex flex-col">
      <header className="sticky top-0 z-10 flex items-center justify-between gap-3 px-6 max-sm:px-4 h-12 text-[12.5px] text-muted border-b border-line bg-bg/95 backdrop-blur">
        <span className="font-medium text-text truncate">{title}</span>
        <span className="tabular-nums whitespace-nowrap">{answeredCount} of {qs.length} answered{marked.size ? ` · ${marked.size} marked` : ''}</span>
        <span role="timer" className={`tabular-nums ${remaining !== null && remaining < 60_000 ? 'text-bad' : ''}`}>{remaining !== null ? clock(remaining) : fmtMs(Math.floor((Date.now() - startedAt) / 1000) * 1000)}</span>
      </header>
      {note}

      <div className="flex-1 w-full max-w-[1040px] mx-auto px-6 max-sm:px-4 pt-8 max-md:pt-4 pb-24 grid grid-cols-[minmax(0,1fr)_200px] gap-10 max-md:gap-6 max-md:grid-cols-[minmax(0,1fr)] max-md:content-start">
        <div key={q.id} className="min-w-0 fade-in">
          <div className="flex items-center gap-2 text-[12px] text-faint mb-4 flex-wrap">
            <span className="text-muted font-medium">Question {idx + 1}</span>
            <span>·</span>
            <span>{TYPE_LABELS[q.type]}</span>
            {topic && <><span>·</span><span className="truncate">{topic}</span></>}
            {marked.has(q.id) && <span className="ml-auto text-warn">marked</span>}
          </div>
          <Md src={displayPrompt(q)} className="text-[17px] leading-[1.65]" />
          <div className="mt-7"><AnswerInput q={q} a={a} set={set} firstField={firstField} /></div>
        </div>
        <aside className="max-md:order-first min-w-0">
          <div className="text-[12px] text-faint mb-2 max-md:hidden">Questions</div>
          <div className="grid grid-cols-5 gap-1.5 max-md:flex max-md:overflow-x-auto max-md:pb-1.5">
            {qs.map((x, i) => {
              const done = hasAnswer(x, answers[x.id]);
              return (
                <button
                  key={x.id}
                  ref={i === idx ? current : undefined}
                  onClick={() => go(i)}
                  aria-current={i === idx || undefined}
                  aria-label={`Question ${i + 1}${done ? ', answered' : ''}${marked.has(x.id) ? ', marked' : ''}`}
                  className={`relative h-8 max-md:w-9 max-md:shrink-0 rounded-md text-[12px] tabular-nums border transition-colors ${i === idx ? 'border-accent text-text' : done ? 'border-line-strong bg-elev text-text' : 'border-line text-faint hover:text-text'}`}
                >
                  {i + 1}
                  {marked.has(x.id) && <span className="absolute top-0.5 right-0.5 w-1.5 h-1.5 rounded-full bg-warn" />}
                </button>
              );
            })}
          </div>
          <div className="mt-3 space-y-1 text-[11.5px] text-faint max-md:hidden">
            <div className="flex items-center gap-2"><span className="w-3 h-3 rounded-sm border border-line-strong bg-elev" /> answered</div>
            <div className="flex items-center gap-2"><span className="w-1.5 h-1.5 mx-[3px] rounded-full bg-warn" /> marked for review</div>
          </div>
        </aside>
      </div>

      <footer className="sticky bottom-0 border-t border-line bg-bg/95 backdrop-blur">
        <div className="max-w-[1040px] mx-auto px-6 max-sm:px-4 min-h-14 py-2.5 flex flex-wrap items-center gap-x-3 gap-y-2">
          {footer}
          <div className="ml-auto flex items-center gap-2 max-sm:w-full max-sm:justify-between">
            <Button variant="ghost" size="sm" onClick={() => onMark(q.id)} kbd="m">{marked.has(q.id) ? 'Unmark' : 'Mark'}</Button>
            <Button size="sm" onClick={() => go(idx - 1)} disabled={idx === 0} kbd="←">Prev</Button>
            <Button size="sm" onClick={() => go(idx + 1)} disabled={idx === qs.length - 1} kbd="→">Next</Button>
            <Button variant="primary" onClick={() => setConfirm(true)} kbd="Ctrl ↵">Submit {noun}</Button>
          </div>
        </div>
      </footer>

      <Modal open={confirm} onClose={() => setConfirm(false)} title={`Submit ${noun}?`}>
        <div className="text-[13.5px] space-y-1.5">
          <div>{answeredCount} of {qs.length} answered.</div>
          {qs.length - answeredCount > 0 && <div className="text-bad">{qs.length - answeredCount} unanswered: they count as wrong.</div>}
          {marked.size > 0 && <div className="text-muted">{marked.size} still marked for review.</div>}
        </div>
        <div className="flex justify-end gap-2 mt-5">
          <Button variant="ghost" onClick={() => setConfirm(false)}>Keep going</Button>
          <Button variant="primary" onClick={() => { setConfirm(false); onSubmit(false); }} autoFocus>Submit</Button>
        </div>
      </Modal>
    </div>
  );
}

export interface ReviewRow {
  q: PublicQuestion; a: Answer; result: SubmitResult | null; score: number | null;
  marked?: boolean; timeMs?: number; pending?: boolean; selfGraded?: number | null; onSelfGrade?: (score: number) => void;
}

const isWrong = (r: ReviewRow) => (r.score ?? 1) < 0.8;

/** Every question of a finished exam with the given and the right answer, filterable. */
export function ReviewList({ rows }: { rows: ReviewRow[] }) {
  const [filter, setFilter] = useState<'all' | 'wrong' | 'marked' | 'pending'>('all');
  const [open, setOpen] = useState<Set<number>>(new Set());
  const count = { wrong: rows.filter(isWrong).length, marked: rows.filter((r) => r.marked).length, pending: rows.filter((r) => r.pending).length };
  const shown = rows.map((r, i) => ({ r, i })).filter(({ r }) => (filter === 'all' ? true : filter === 'wrong' ? isWrong(r) : filter === 'marked' ? r.marked : r.pending));
  return (
    <>
      <div className="flex gap-1.5 mt-8 mb-3 flex-wrap">
        <Chip active={filter === 'all'} onClick={() => setFilter('all')}>All {rows.length}</Chip>
        <Chip active={filter === 'wrong'} onClick={() => setFilter('wrong')}>Incorrect {count.wrong}</Chip>
        {count.marked > 0 && <Chip active={filter === 'marked'} onClick={() => setFilter('marked')}>Marked {count.marked}</Chip>}
        {count.pending > 0 && <Chip active={filter === 'pending'} onClick={() => setFilter('pending')}>To grade {count.pending}</Chip>}
      </div>
      <Card className="overflow-hidden">
        {shown.map(({ r, i }, k) => {
          const { q, a, result, score: s } = r;
          const isOpen = open.has(q.id);
          return (
            <div key={q.id} className={k ? 'border-t border-line' : ''}>
              <button
                onClick={() => setOpen((o) => { const n = new Set(o); n.has(q.id) ? n.delete(q.id) : n.add(q.id); return n; })}
                className="w-full flex items-center gap-3 px-4 h-12 text-left hover:bg-hover"
                aria-expanded={isOpen}
              >
                <span className="w-6 text-faint tabular-nums text-[12.5px]">{i + 1}</span>
                <MdLine src={q.prompt} className="flex-1 min-w-0 text-[13.5px]" />
                {r.marked && <span className="w-1.5 h-1.5 rounded-full bg-warn" title="Marked" />}
                {r.timeMs !== undefined && <span className="text-[12px] text-faint w-12 text-right tabular-nums">{fmtMs(Math.round(r.timeMs))}</span>}
                <span className={`w-16 text-right text-[12.5px] tabular-nums ${!result ? 'text-faint' : s === null ? 'text-faint' : s >= 0.8 ? 'text-good' : s > 0 ? 'text-warn' : 'text-bad'}`}>
                  {!result ? 'error' : s === null ? 'to grade' : !hasAnswer(q, a) ? 'blank' : pct(s)}
                </span>
              </button>
              {isOpen && result && (
                <div className="px-4 pb-5 pt-1 border-t border-line">
                  <Md src={displayPrompt(q)} className="text-[15px] mt-3" />
                  <div className="mt-5"><AnswerInput q={q} a={a} set={() => {}} result={result} locked /></div>
                  <Feedback q={q} result={result} selfGraded={r.selfGraded ?? null} onSelfGrade={r.onSelfGrade} showDue={false} />
                </div>
              )}
            </div>
          );
        })}
        {!shown.length && <div className="px-4 py-8 text-center text-muted text-[13px]">Nothing here.</div>}
      </Card>
    </>
  );
}
