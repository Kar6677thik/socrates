import { useMemo, type ComponentProps, type ReactNode } from 'react';
import { fmtMs, pct, type PublicQuestion, type SubmitResult } from '../lib/api';
import { fromResponse } from './answers';
import { ReviewList } from './ExamScreen';

/** A finished run of a shared test, as the server sends it to the person who took it and to the owner. */
export interface SharedRunResult {
  phase: 'done'; title: string; name: string; score: number; right: number; of: number; blank: number; time_ms: number; submitted_at: number;
  answers: 'after' | 'closed' | 'never';
  topics: { topic: string; of: number; right: number; score: number; level?: string }[];
  /** Adaptive tests: questions per run, the level reached (null when nothing was answered) and the one before it. */
  planned?: number; level?: string | null; level_before?: string | null;
  /** Null while the answers are held back. */
  questions: (Pick<PublicQuestion, 'id' | 'type' | 'prompt' | 'spec'> & { response: unknown; result: SubmitResult })[] | null;
}

/** Questions in a shared test carry only what is needed to answer them. */
export const sharedQuestion = (q: Pick<PublicQuestion, 'id' | 'type' | 'prompt' | 'spec'>): PublicQuestion => ({ ...q, hints: 0, difficulty: 0, group_id: null, tags: [], version: 1 });

export function SharedResult({ r, heading, children }: { r: SharedRunResult; heading: ReactNode; children?: ReactNode }) {
  const rows = useMemo(() => r.questions?.map((x) => { const q = sharedQuestion(x); return { q, a: fromResponse(q, x.response), result: x.result, score: x.result.score }; }), [r]);
  if (r.planned) return <AdaptiveResult r={r as Adaptive} heading={heading} rows={rows}>{children}</AdaptiveResult>;
  return (
    <>
      <div className="text-[12.5px] text-muted">{heading}</div>
      <div className="text-[30px] font-semibold tracking-[-0.02em] mt-1">{pct(r.score)}</div>
      <div className="text-muted">{r.right} of {r.of} correct{r.blank ? ` · ${r.blank} left blank` : ''} · {fmtMs(r.time_ms)}</div>
      {r.topics.length > 1 && (
        <section className="mt-8" aria-label="Score by topic">
          <div className="text-[12.5px] text-muted mb-2">By topic</div>
          <ul className="space-y-2.5">
            {[...r.topics].sort((a, b) => a.score - b.score).map((t) => (
              <li key={t.topic}>
                <div className="flex justify-between gap-3 text-[13.5px]"><span className="min-w-0 break-words first-letter:uppercase">{t.topic}</span><span className="text-muted tabular-nums whitespace-nowrap">{t.right} of {t.of} · {pct(t.score)}</span></div>
                <div className="mt-1 h-1.5 rounded-full bg-elev overflow-hidden"><div className="h-full rounded-full bg-[var(--chart-1)]" style={{ width: `${t.score * 100}%` }} /></div>
              </li>
            ))}
          </ul>
        </section>
      )}
      {children}
      {rows && <ReviewList rows={rows} />}
    </>
  );
}

type Adaptive = SharedRunResult & { planned: number; level: string | null; level_before: string | null };

/** Questions got harder as the person did well, so the level is the result and the number right is only a detail. */
function AdaptiveResult({ r, heading, rows, children }: { r: Adaptive; heading: ReactNode; rows?: ComponentProps<typeof ReviewList>['rows']; children?: ReactNode }) {
  const facts = [`${r.of} question${r.of === 1 ? '' : 's'}${r.of < r.planned ? ` of ${r.planned}` : ''}`, `${r.right} correct`, ...(r.blank ? [`${r.blank} "I don't know"`] : []), fmtMs(r.time_ms)];
  return (
    <>
      <div className="text-[12.5px] text-muted">{heading}</div>
      <div className="text-[30px] font-semibold tracking-[-0.02em] mt-1">{r.level ?? 'No level yet'}</div>
      <div className="text-muted">{r.level ? `Knows about ${pct(r.score)} of everything this test can ask${r.level_before && r.level_before !== r.level ? `. Last time: ${r.level_before}` : ''}` : 'No questions were answered.'}</div>
      <div className="text-[12.5px] text-faint mt-1 tabular-nums">{facts.join(' · ')}</div>
      {r.topics.length > 1 && (
        <section className="mt-8" aria-label="Level by topic">
          <div className="text-[12.5px] text-muted mb-2">By topic, weakest first. Each rests on a few questions, so read it as a rough guide.</div>
          <ul className="space-y-2.5">
            {[...r.topics].sort((a, b) => a.score - b.score).map((t) => (
              <li key={t.topic}>
                <div className="flex justify-between gap-3 text-[13.5px]"><span className="min-w-0 break-words first-letter:uppercase">{t.topic}</span><span className="text-muted tabular-nums whitespace-nowrap">{t.level} · {t.of ? `${t.right} of ${t.of}` : 'earlier tries'}</span></div>
                <div className="mt-1 h-1.5 rounded-full bg-elev overflow-hidden"><div className="h-full rounded-full bg-[var(--chart-1)]" style={{ width: `${t.score * 100}%` }} /></div>
              </li>
            ))}
          </ul>
        </section>
      )}
      <p className="mt-6 text-[12.5px] text-muted">The questions got harder after right answers and easier after wrong ones, so the number correct is not the score.</p>
      {children}
      {rows && rows.length > 0 && <ReviewList rows={rows} />}
    </>
  );
}
