import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation } from 'wouter';
import { api, invalidate, pct, fmtMs, tagLabel, useTagNames, type PublicQuestion, type SubmitResult } from '../lib/api';
import { useKeys } from '../lib/keys';
import { Button, Kbd, toast } from '../components/ui';
import { emptyAnswer, hasAnswer, toResponse, type Answer, type SetAnswer } from '../components/answers';
import { ExamScreen, ReviewList } from '../components/ExamScreen';
import type { SessionData } from './Study';

/**
 * Exam simulation: answer in any order, change answers, mark questions for review,
 * no feedback until you submit. Then a review screen with every answer and explanation.
 */

const CONF = [
  { v: 1, label: 'Guess', key: 'q' },
  { v: 2, label: 'Unsure', key: 'w' },
  { v: 3, label: 'Likely', key: 'e' },
  { v: 4, label: 'Sure', key: 'r' },
];

interface Track { firstShown: number | null; timeMs: number; firstInput: number | null; changes: number }

export default function Exam({ session }: { session: SessionData }) {
  const qs = session.questions;
  const names = useTagNames();
  const [answers, setAnswers] = useState<Record<number, Answer>>(() => Object.fromEntries(qs.map((q) => [q.id, emptyAnswer(q)])));
  const [conf, setConf] = useState<Record<number, number | null>>({});
  const [marked, setMarked] = useState<Set<number>>(new Set());
  const [idx, setIdx] = useState(0);
  const [phase, setPhase] = useState<'taking' | 'submitting' | 'review'>('taking');
  const [results, setResults] = useState<Record<number, SubmitResult>>({});
  const [progress, setProgress] = useState(0);
  const track = useRef<Record<number, Track>>(Object.fromEntries(qs.map((q) => [q.id, { firstShown: null, timeMs: 0, firstInput: null, changes: 0 }])));
  const entered = useRef(Date.now());
  const deadline = session.time_limit_s ? session.started_at + session.time_limit_s * 1000 : null;
  const startedAt = useRef(Date.now());
  const q = qs[idx];

  /** Bank the time spent on the current question. */
  const bank = useCallback(() => {
    const t = track.current[qs[idx]?.id];
    if (t) t.timeMs += Date.now() - entered.current;
    entered.current = Date.now();
  }, [idx, qs]);

  useEffect(() => {
    const t = track.current[q?.id];
    if (t && t.firstShown === null) t.firstShown = Date.now();
    entered.current = Date.now();
  }, [q]);

  const go = (i: number) => {
    if (i < 0 || i >= qs.length || i === idx) return;
    bank();
    setIdx(i);
  };

  const set: SetAnswer = (patch, kind) => {
    setAnswers((prev) => ({ ...prev, [q.id]: { ...prev[q.id], ...patch } }));
    if (!kind) return;
    const t = track.current[q.id];
    const onQ = t.timeMs + (Date.now() - entered.current);
    if (t.firstInput === null) t.firstInput = onQ;
    else if (kind === 'change') t.changes++;
  };

  const submitAll = useCallback(async () => {
    if (phase !== 'taking') return;
    bank();
    setPhase('submitting');
    const out: Record<number, SubmitResult> = {};
    for (let i = 0; i < qs.length; i++) {
      const x = qs[i];
      const a = answers[x.id];
      const t = track.current[x.id];
      const answered = hasAnswer(x, a);
      try {
        out[x.id] = await api.post<SubmitResult>('/attempts', {
          session_id: session.session_id, question_id: x.id, response: toResponse(x, a),
          shown_at: t.firstShown ?? Date.now(), time_ms: Math.round(t.timeMs), first_input_ms: t.firstInput === null ? null : Math.round(t.firstInput),
          answer_changes: t.changes, confidence: conf[x.id] ?? null, unanswered: !answered || undefined,
        });
      } catch (e: any) {
        toast(`Question ${i + 1}: ${e.message}`, 'bad');
      }
      setProgress(i + 1);
    }
    api.post(`/sessions/${session.session_id}/end`).catch(() => {});
    invalidate('/home', '/grades', '/questions', '/analytics', '/recommendations');
    setResults(out);
    setPhase('review');
  }, [phase, bank, qs, answers, conf, session.session_id]);

  if (phase === 'review') return <Review qs={qs} answers={answers} results={results} marked={marked} track={track.current} timeUsed={Date.now() - startedAt.current} />;
  if (phase === 'submitting')
    return (
      <div className="min-h-full grid place-items-center">
        <div className="text-center">
          <div className="text-muted">Grading your exam…</div>
          <div className="mt-3 w-56 h-1 rounded-full bg-elev overflow-hidden"><div className="h-full bg-accent transition-[width]" style={{ width: `${(progress / qs.length) * 100}%` }} /></div>
          <div className="text-faint text-[12px] mt-2 tabular-nums">{progress} / {qs.length}</div>
        </div>
      </div>
    );

  const toggleConf = (v: number) => setConf((p) => ({ ...p, [q.id]: p[q.id] === v ? null : v }));
  return (
    <ExamScreen
      title="Exam" noun="exam" qs={qs} answers={answers} set={set} idx={idx} go={go}
      marked={marked} onMark={(id) => setMarked((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; })}
      deadline={deadline} startedAt={startedAt.current}
      onSubmit={(timeUp) => { if (timeUp) toast("Time's up. Submitting your exam."); submitAll(); }}
      topic={q.tags.map((t) => tagLabel(t, names)).join(', ')}
      keys={Object.fromEntries(CONF.flatMap((c) => [[c.key, () => toggleConf(c.v)], [`alt+${c.v}`, () => setConf((p) => ({ ...p, [q.id]: c.v }))]]))}
      footer={
        <div className="flex items-center gap-1 max-sm:w-full max-sm:justify-between">
          {CONF.map((c) => (
            <button key={c.v} onClick={() => toggleConf(c.v)} className={`h-7 px-2 rounded-md text-[12px] flex items-center gap-1.5 transition-colors ${conf[q.id] === c.v ? 'bg-elev text-text shadow-[inset_0_0_0_1px_var(--line-strong)]' : 'text-faint hover:text-muted'}`}>
              <span className="font-mono text-[10.5px] opacity-70">{c.key}</span>{c.label}
            </button>
          ))}
        </div>
      }
    />
  );
}

function Review({ qs, answers, results, marked, track, timeUsed }: {
  qs: PublicQuestion[]; answers: Record<number, Answer>; results: Record<number, SubmitResult>; marked: Set<number>;
  track: Record<number, Track>; timeUsed: number;
}) {
  const [, nav] = useLocation();
  const [self, setSelf] = useState<Record<number, number>>({});
  const score = (id: number) => self[id] ?? results[id]?.score ?? null;
  const graded = qs.filter((x) => score(x.id) !== null);
  const total = graded.reduce((s, x) => s + (score(x.id) ?? 0), 0);
  const pending = qs.filter((x) => results[x.id]?.grade_status === 'pending' && self[x.id] === undefined);
  const wrong = (id: number) => (score(id) ?? 1) < 0.8;
  useKeys({ Escape: () => nav('/') });

  const selfGrade = async (id: number, s: number) => {
    try { await api.post(`/grades/${results[id].attempt_id}`, { score: s }); setSelf((p) => ({ ...p, [id]: s })); }
    catch (e: any) { toast(e.message, 'bad'); }
  };

  return (
    <div className="max-w-[820px] mx-auto px-6 max-sm:px-4 pt-[8vh] pb-16 fade-in">
      <div className="text-[12.5px] text-muted">Exam results</div>
      <div className="text-[30px] font-semibold tracking-[-0.02em] mt-1">{graded.length ? pct(total / graded.length) : '–'}</div>
      <div className="text-muted">
        {graded.filter((x) => !wrong(x.id)).length} of {graded.length} correct · {fmtMs(timeUsed)}
        {pending.length ? ` · ${pending.length} awaiting grade` : ''}
      </div>

      <ReviewList
        rows={qs.map((x) => ({
          q: x, a: answers[x.id], result: results[x.id] ?? null, score: score(x.id), marked: marked.has(x.id), timeMs: track[x.id]?.timeMs ?? 0,
          pending: results[x.id]?.grade_status === 'pending' && self[x.id] === undefined, selfGraded: self[x.id] ?? null, onSelfGrade: (v) => selfGrade(x.id, v),
        }))}
      />

      <div className="flex gap-2 mt-8">
        <Button variant="primary" onClick={() => nav('/')}>Done</Button>
        <Button onClick={() => nav('/analytics')}>Analytics</Button>
        <Button variant="ghost" onClick={() => nav('/study')}>New session</Button>
      </div>
      <p className="text-faint text-[12px] mt-4">Every answer updated your review schedule and mastery. Press <Kbd>Esc</Kbd> to go home.</p>
    </div>
  );
}
