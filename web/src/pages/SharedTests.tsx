import { useState } from 'react';
import { Link, useLocation } from 'wouter';
import { api, useApi, invalidate, ago, fmtMs, pct, TYPE_LABELS, type QType } from '../lib/api';
import { Md, MdLine } from '../lib/md';
import { Badge, Button, Card, CopyBox, Empty, PageHeader, toast } from '../components/ui';
import { NOT_SET_UP, PasswordDialog, ShareDialog, type Opened, type SharedTest } from '../components/ShareDialog';
import { SharedResult, type SharedRunResult } from '../components/SharedResult';
import { parseIds } from '../lib/ids';

interface Results {
  test: SharedTest;
  runs: { id: number; name: string; started_at: number; submitted_at: number | null; time_ms: number | null; score: number | null; correct: number | null; answered?: number; level?: string | null; person_try?: number }[];
  questions: { n: number; question_id: number; type: QType; topic: string; prompt: string; right: number; blank: number; of: number; score: number | null; level?: number }[];
  /** Adaptive tests: questions per topic at difficulty 1 to 5. */
  bank?: { topic: string; levels: number[] }[];
}

const day = (t: number) => new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const settingsLine = (t: SharedTest) => [
  t.adaptive ? `fitted to each person: ${t.questions} questions from a bank of ${t.bank}` : `${t.questions} question${t.questions === 1 ? '' : 's'}`, t.time_limit_s ? `${+(t.time_limit_s / 60).toFixed(1)} min` : 'no time limit',
  t.attempts === 0 ? 'unlimited tries' : t.attempts === 1 ? 'one try' : `${t.attempts} tries`,
  t.answers === 'after' ? 'answers after submitting' : t.answers === 'closed' ? 'answers once closed' : 'answers never shown',
].join(' · ');
const Status = ({ t }: { t: SharedTest }) => <Badge tone={t.status === 'open' ? 'good' : t.status === 'draft' ? 'warn' : 'neutral'}>{{ draft: 'Draft', open: 'Open', closed: 'Closed', expired: 'Expired' }[t.status]}</Badge>;
const until = (t: SharedTest) => (t.status === 'draft' ? `made ${day(t.created_at)}${t.created_by === 'user' ? '' : ' by an agent'}, nobody can open it yet` : t.status === 'open' ? (t.expires_at ? `until ${day(t.expires_at)}` : 'no end date') : t.status === 'expired' ? `since ${day(t.expires_at!)}` : `since ${day(t.closed_at!)}`);

/** Run an action on a shared test and refresh. */
async function act(fn: () => Promise<unknown>, done?: string) {
  try { await fn(); invalidate('/shared-tests'); if (done) toast(done, 'good'); return true; } catch (e: any) { toast(e.message, 'bad'); return false; }
}
const copy = (t: SharedTest) => navigator.clipboard.writeText(t.url!).then(() => toast('Link copied', 'good'), () => toast('The link could not be copied. Open the test to select it.', 'bad'));
const setClosed = (t: SharedTest, closed: boolean) => act(() => api.patch(`/shared-tests/${t.id}`, { closed }), closed ? 'Closed. Nobody new can start it.' : 'Open again');

export default function SharedTests() {
  const { data } = useApi<{ enabled: boolean; items: SharedTest[] }>('/shared-tests');
  const [creating, setCreating] = useState(false);
  return (
    <div className="fade-in">
      <PageHeader title="Shared tests" sub="Mock tests other people take with a link, a test name and a password. Their answers never change your own progress." actions={data?.enabled && <Button variant="primary" onClick={() => setCreating(true)}>New shared test</Button>} />
      {data && !data.enabled && <p className="mb-6 rounded-xl border border-line bg-panel px-4 py-3 text-muted">{NOT_SET_UP}</p>}
      {data?.enabled && !data.items.length && <Empty title="Nothing shared yet">Press Share on a practice set, or make a test from tags or chosen questions. You get a link and a password to send.</Empty>}
      <div className="space-y-3">
        {data?.items.map((t) => (
          <Card key={t.id} className="p-4">
            <div className="flex items-start justify-between gap-3 max-sm:flex-col">
              <div className="min-w-0 max-w-full">
                <div className="flex items-center gap-2"><Link href={`/shared/${t.id}`} className="font-medium truncate hover:underline underline-offset-2">{t.title}</Link><Status t={t} /></div>
                <div className="text-[12.5px] text-muted mt-0.5">{settingsLine(t)}</div>
                <div className="text-[12px] text-faint mt-1 tabular-nums">{t.status !== 'draft' && <>{t.finished ? `${t.finished} finished · average ${pct(t.average)}` : 'Nobody has finished it yet'}{t.started > t.finished ? ` · ${t.started - t.finished} in progress` : ''} · </>}{until(t)}</div>
              </div>
              <div className="flex gap-1.5 shrink-0">
                {t.status === 'open' && t.url && <Button size="sm" onClick={() => copy(t)}>Copy link</Button>}
                <Link href={`/shared/${t.id}`} className="inline-flex items-center h-7 px-2.5 rounded-lg border border-line bg-panel text-[12.5px] font-medium hover:border-line-strong hover:bg-hover">{t.status === 'draft' ? 'Look it over' : 'Results'}</Link>
              </div>
            </div>
          </Card>
        ))}
      </div>
      {creating && <ShareDialog parseIds={parseIds} onClose={() => setCreating(false)} />}
    </div>
  );
}

export function SharedTestPage({ id }: { id: number }) {
  const [, nav] = useLocation();
  const { data, error } = useApi<Results>(`/shared-tests/${id}`, { refetchInterval: 30_000 });
  const [editing, setEditing] = useState(false);
  const [all, setAll] = useState(false);
  const [opened, setOpened] = useState<Opened | null>(null);
  if (error) return <Empty title="Shared test not found"><Link href="/shared" className="underline">All shared tests</Link></Empty>;
  if (!data) return null;
  const { test: t, runs, questions } = data;
  const finished = runs.filter((r) => r.submitted_at !== null);
  const draft = t.status === 'draft';
  const asked = t.adaptive && !draft ? questions.filter((q) => q.of) : questions;
  const shown = all || (draft && !t.adaptive) ? asked : asked.slice(0, 8);
  const password = () => {
    if (draft || window.confirm('Make a new password? The old one stops working. People in the middle of the test carry on.')) act(async () => setOpened(await api.post<Opened>(`/shared-tests/${id}/password`, {})));
  };
  const del = async () => {
    if (window.confirm(`Delete "${t.title}"${runs.length ? ` and ${runs.length} result${runs.length === 1 ? '' : 's'}` : ''}? The link stops working. This cannot be undone.`) && (await act(() => api.del(`/shared-tests/${id}`)))) nav('/shared');
  };
  const removeRun = (r: Results['runs'][number]) => window.confirm(`Remove ${r.name}'s attempt? They can then take the test again.`) && act(() => api.del(`/shared-tests/${id}/runs/${r.id}`));
  return (
    <div className="fade-in">
      <Link href="/shared" className="text-[12.5px] text-muted hover:text-text">← Shared tests</Link>
      <div className="flex items-start justify-between gap-4 mt-2 mb-5 max-sm:flex-col">
        <div className="min-w-0">
          <h1 className="text-[19px] font-semibold tracking-[-0.01em] flex items-center gap-2 flex-wrap">{t.title} <Status t={t} /></h1>
          <div className="text-muted mt-0.5">{settingsLine(t)} · {until(t)}</div>
        </div>
        <div className="flex gap-1.5 shrink-0">
          <Button size="sm" onClick={() => setEditing(true)}>Edit</Button>
          {!draft && <Button size="sm" onClick={password}>New password</Button>}
          {(t.status === 'open' || t.status === 'closed') && <Button size="sm" onClick={() => setClosed(t, t.status === 'open')}>{t.status === 'open' ? 'Close' : 'Open again'}</Button>}
          <Button size="sm" variant="danger" onClick={del}>Delete</Button>
        </div>
      </div>
      {t.url && <CopyBox text={t.url} />}
      {t.intro && draft && <Md src={t.intro} className="mb-4 text-muted" />}
      {draft && (
        <div className="rounded-xl border border-line bg-panel px-4 py-3 flex items-center justify-between gap-4 max-sm:flex-col max-sm:items-start">
          <p className="text-muted">{t.created_by === 'user' ? 'This test' : 'An agent prepared this test. It'} is not open to anyone. Check the questions below, then open it to get the link and password.</p>
          <Button variant="primary" className="shrink-0" onClick={password}>Open to people</Button>
        </div>
      )}

      {!draft && <><h2 className="font-medium mt-8 mb-3">People <span className="text-faint font-normal text-[12px]">{finished.length ? `${finished.length} finished · average ${pct(t.average)}` : ''}</span></h2>
      {!runs.length ? <Empty title="Nobody has taken it yet">Results appear here as people finish.</Empty> : (
        <Card className="overflow-x-auto">
          <table className="w-full text-[13.5px]">
            <thead><tr className="text-left text-[12px] text-faint"><th className="font-normal px-4 h-9">Name</th>{t.adaptive && <th className="font-normal px-3">Level</th>}<th className="font-normal px-3 text-right">{t.adaptive ? 'Knows' : 'Score'}</th><th className="font-normal px-3 text-right max-sm:hidden">Correct</th><th className="font-normal px-3 text-right">Time</th><th className="font-normal px-3 text-right max-sm:hidden">When</th><th /></tr></thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.id} className="border-t border-line h-11">
                  <td className="px-4 max-w-[260px] truncate">{r.submitted_at ? <Link href={`/shared/${id}/runs/${r.id}`} className="hover:underline underline-offset-2">{r.name}</Link> : r.name}{(r.person_try ?? 1) > 1 && <span className="text-faint"> · try {r.person_try}</span>}</td>
                  {t.adaptive && <td className="px-3 whitespace-nowrap">{r.level ?? ''}</td>}
                  <td className="px-3 text-right tabular-nums">{r.submitted_at ? pct(r.score) : <span className="text-faint">in progress</span>}</td>
                  <td className="px-3 text-right tabular-nums text-muted max-sm:hidden">{r.correct === null ? '' : `${r.correct} of ${r.answered ?? t.questions}`}</td>
                  <td className="px-3 text-right tabular-nums text-muted whitespace-nowrap">{r.time_ms === null ? '' : fmtMs(r.time_ms)}</td>
                  <td className="px-3 text-right text-muted whitespace-nowrap max-sm:hidden">{ago(r.submitted_at ?? r.started_at)}</td>
                  <td className="pr-3 text-right"><button className="px-1.5 h-6 rounded text-[12px] text-faint hover:text-bad hover:bg-hover" aria-label={`Remove ${r.name}'s attempt`} onClick={() => removeRun(r)}>Remove</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}</>}

      {data.bank && (
        <>
          <h2 className="font-medium mt-8 mb-3">Question bank <span className="text-faint font-normal text-[12px]">questions per topic and difficulty</span></h2>
          <Card className="overflow-x-auto">
            <table className="w-full text-[13.5px]">
              <thead><tr className="text-[12px] text-faint"><th className="font-normal px-4 h-9 text-left">Topic</th>{['Basics', '2', '3', '4', 'Expert'].map((x) => <th key={x} className="font-normal px-3 text-right">{x}</th>)}</tr></thead>
              <tbody>{data.bank.map((b) => <tr key={b.topic} className="border-t border-line h-9"><td className="px-4 first-letter:uppercase">{b.topic}</td>{b.levels.map((n, i) => <td key={i} className={`px-3 text-right tabular-nums ${n ? 'text-muted' : 'text-warn'}`}>{n}</td>)}</tr>)}</tbody>
            </table>
          </Card>
        </>
      )}

      {(finished.length > 0 || draft) && (
        <>
          <h2 className="font-medium mt-8 mb-3">{draft ? 'Questions' : 'Questions, most missed first'}</h2>
          <Card className="overflow-hidden">
            {shown.map((q, i) => (
              <Link key={q.n} href={`/library/${q.question_id}`} className={`flex items-center gap-3 px-4 h-12 hover:bg-hover ${i ? 'border-t border-line' : ''}`}>
                <MdLine src={q.prompt} className="flex-1 min-w-0 text-[13.5px]" />
                <span className="text-[12px] text-faint whitespace-nowrap max-sm:hidden">{q.level ? <><span className="first-letter:uppercase inline-block">{q.topic}</span> · difficulty {q.level}</> : TYPE_LABELS[q.type]}</span>
                {!draft && <span className="text-[12.5px] text-muted tabular-nums whitespace-nowrap">{q.right} of {q.of} right{q.blank ? ` · ${q.blank} blank` : ''}</span>}
              </Link>
            ))}
          </Card>
          {asked.length > shown.length && <Button variant="ghost" size="sm" className="mt-2" onClick={() => setAll(true)}>Show all {asked.length}</Button>}
        </>
      )}
      {opened && <PasswordDialog {...opened} onClose={() => setOpened(null)} />}
      {editing && <ShareDialog test={t} onClose={() => setEditing(false)} />}
    </div>
  );
}

export function SharedRunPage({ id, run }: { id: number; run: number }) {
  const { data, error } = useApi<SharedRunResult>(`/shared-tests/${id}/runs/${run}`);
  return (
    <div className="max-w-[820px] fade-in">
      <Link href={`/shared/${id}`} className="text-[12.5px] text-muted hover:text-text">← All results</Link>
      <div className="mt-4">{error ? <p className="text-muted">{error.message}</p> : data && <SharedResult r={data} heading={`${data.name} · ${data.title} · ${ago(data.submitted_at)}`} />}</div>
    </div>
  );
}
