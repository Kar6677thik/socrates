import { fmtDue, pct, type PublicQuestion, type SubmitResult } from '../lib/api';
import { Md } from '../lib/md';
import { Button, Card, SourceLine } from './ui';

export const SELF = [
  { score: 0, label: 'Wrong' },
  { score: 0.5, label: 'Partly' },
  { score: 0.8, label: 'Mostly' },
  { score: 1, label: 'Fully' },
];

/** "4:05" style countdown text. */
export const clock = (ms: number) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
};

/** The verdict, model answer and explanation under an answered question. */
export function Feedback({ q, result, selfGraded, onSelfGrade, showDue = true }: { q: PublicQuestion; result: SubmitResult; selfGraded: number | null; onSelfGrade?: (s: number) => void; showDue?: boolean }) {
  const pending = result.grade_status === 'pending';
  const score = selfGraded ?? result.score;
  const verdict = pending && selfGraded === null ? null : (score ?? 0) >= 1 || result.correct ? 'Correct' : (score ?? 0) > 0 ? `Partly correct · ${pct(score)}` : 'Incorrect';
  const reference = q.type === 'short_answer' ? result.answer.model_answer : q.type === 'code' && !q.spec.auto ? result.answer.reference_solution : q.type === 'speaking' ? result.answer.model_answer : null;
  return (
    <div className="mt-8 fade-in">
      {verdict && (
        <div className={`text-[13px] font-medium ${verdict === 'Correct' ? 'text-good' : 'text-bad'}`}>
          {verdict}
          {showDue && result.next_due && <span className="text-faint font-normal"> · next review in {fmtDue(result.next_due)}</span>}
        </div>
      )}
      {(reference || pending) && (
        <Card className="mt-3 p-4">
          {reference && <div className="text-[12px] text-faint mb-1.5">{q.type === 'code' ? 'Reference solution' : 'Model answer'}</div>}
          {reference && <Md src={q.type === 'code' ? '```' + q.spec.language + '\n' + reference + '\n```' : reference} />}
          {result.answer.rubric?.length > 0 && (
            <ul className="mt-3 text-[13px] text-muted space-y-0.5">
              {result.answer.rubric.map((r: any, i: number) => <li key={i}>· {r.criterion} <span className="text-faint">({r.points})</span></li>)}
            </ul>
          )}
          {pending && onSelfGrade && (
            <div className={reference || result.answer.rubric?.length ? 'mt-4 pt-4 border-t border-line' : ''}>
              {selfGraded === null ? (
                <>
                  <div className="text-[12.5px] text-muted mb-2">{q.type === 'speaking' ? 'Play your recording back and grade yourself.' : 'Grade yourself, or move on and leave it for your AI agent to grade.'}</div>
                  <div className="flex gap-1.5 flex-wrap">
                    {SELF.map((s, i) => <Button key={s.label} size="sm" onClick={() => onSelfGrade(s.score)} kbd={String(i + 1)}>{s.label}</Button>)}
                  </div>
                </>
              ) : (
                <div className="text-[13px] text-muted">Self-graded: {pct(selfGraded)}</div>
              )}
            </div>
          )}
        </Card>
      )}
      {result.explanation && (
        <div className="mt-4 text-[14px]">
          <div className="text-[12px] text-faint mb-1">Explanation</div>
          <Md src={result.explanation} className="text-muted" />
        </div>
      )}
      <SourceLine source={result.source} citation={result.citation} className="mt-3" />
    </div>
  );
}
