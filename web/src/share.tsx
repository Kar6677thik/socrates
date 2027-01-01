// The page behind a shared test's link. People who open it have no account: it only talks to /api/shared/<token>.
import { StrictMode, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import type { PublicQuestion } from './lib/api';
import { Md } from './lib/md';
import { Button, Field, Modal, Toaster, toast } from './components/ui';
import { AnswerInput, MULTILINE, TEXT_TYPES, answerKeys, displayPrompt, emptyAnswer, fromResponse, hasAnswer, toResponse, type Answer, type SetAnswer } from './components/answers';
import { clock } from './components/Feedback';
import { useKeys } from './lib/keys';
import { fmtMs } from './lib/api';
import { ExamScreen } from './components/ExamScreen';
import { SharedResult, sharedQuestion, type SharedRunResult } from './components/SharedResult';

interface Entry { test: string; password: string }
interface Info { title: string; intro: string | null; status: 'open' | 'closed' | 'expired'; questions: number; adaptive: boolean; time_limit_s: number | null; attempts: number; answers: 'after' | 'closed' | 'never'; expires_at: number | null }
interface Taking { phase: 'taking'; title: string; name: string; now: number; started_at: number; deadline: number; timed: boolean; questions: Pick<PublicQuestion, 'id' | 'type' | 'prompt' | 'spec'>[]; answers: Record<string, unknown> }
/** An adaptive test shows one question at a time; the server picks the next from the answers so far. */
interface Asking { phase: 'asking'; title: string; name: string; now: number; started_at: number; deadline: number; timed: boolean; of: number; question: Taking['questions'][number] }
type Run = Taking | Asking | (SharedRunResult & { can_retry: boolean });

const token = location.pathname.split('/')[2] ?? '';
const RUN_KEY = `run:${token}`;

// Private browsing can refuse storage: the attempt then lasts as long as the tab.
const memory = new Map<string, string>();
const store = {
  get: (k: string) => { try { return localStorage.getItem(k) ?? memory.get(k) ?? null; } catch { return memory.get(k) ?? null; } },
  set: (k: string, v: string) => { memory.set(k, v); try { localStorage.setItem(k, v); } catch { /* kept in memory */ } },
  del: (k: string) => { memory.delete(k); try { localStorage.removeItem(k); } catch { /* nothing stored */ } },
};
/** A random id for this browser, so the server can count tries without accounts. */
function person(): string {
  let p = store.get('person');
  if (!p) { p = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join(''); store.set('person', p); }
  return p;
}

class CallError extends Error {
  code: string;
  constructor(message: string, code: string) { super(message); this.code = code; }
}
async function call<T>(method: string, path: string, body?: unknown, key?: string): Promise<T> {
  let r: Response;
  try {
    r = await fetch(`/api/shared/${token}${path}`, {
      method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(key ? { 'X-Run-Key': key } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch { throw new CallError('No connection.', 'offline'); }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new CallError(data.error ?? 'Something went wrong. Try again.', data.code ?? 'error');
  return data as T;
}

const minutes = (s: number) => (s < 60 ? `${s} seconds` : `${+(s / 60).toFixed(1)} minute${s === 60 ? '' : 's'}`);
const date = (t: number) => new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const Page = ({ children }: { children: ReactNode }) => <main className="max-w-[820px] mx-auto px-6 max-sm:px-4 pt-[8vh] pb-16 fade-in">{children}</main>;

function App() {
  const [entered, setEntered] = useState<{ info: Info; entry: Entry } | null>(null);
  const [ready, setReady] = useState(false);
  const [run, setRun] = useState<Run | null>(null);
  const [key, setKey] = useState(() => store.get(RUN_KEY));
  const [error, setError] = useState<CallError | null>(null);
  const [again, setAgain] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      const k = store.get(RUN_KEY);
      if (k) {
        try { setRun(await call<Run>('GET', '/run', undefined, k)); }
        catch (e: any) { if (e.code !== 'no_run') throw e; store.del(RUN_KEY); setKey(null); }
      }
      setReady(true);
    } catch (e: any) { setError(e); }
  }, []);
  useEffect(() => { load(); }, [load]);

  if (error)
    return (
      <Page>
        <h1 className="text-[22px] font-semibold tracking-[-0.01em]">The test could not be opened</h1>
        <p className="text-muted mt-2">{error.message}</p>
        <Button className="mt-5" onClick={load}>Try again</Button>
      </Page>
    );
  if (!ready) return null;
  if (run?.phase === 'asking' && key && !again) return <Ask key={key} run={run} runKey={key} onNext={setRun} />;
  if (run?.phase === 'taking' && key) return <Take key={key} run={run} runKey={key} onDone={setRun} />;
  if (run?.phase === 'done' && !again)
    return (
      <Page>
        <SharedResult r={run} heading={`${run.title} · ${run.name}`}>
          {!run.questions && <p className="mt-8 text-muted">{run.answers === 'never' ? 'The answers are not shown for this test.' : 'You can see the answers once the test has closed. Open this link again then, in this browser.'}</p>}
          {run.can_retry && <Button className="mt-6" onClick={() => setAgain(true)}>Take it again</Button>}
        </SharedResult>
      </Page>
    );
  const onBack = run ? () => setAgain(false) : undefined;
  if (!entered) return <Enter onEnter={(info, entry) => setEntered({ info, entry })} onBack={onBack} />;
  return <Start {...entered} name={run?.name ?? ''} onStart={(k, r) => { store.set(RUN_KEY, k); setKey(k); setRun(r); setAgain(false); }} onBack={onBack} />;
}

/** The link alone opens nothing: the name of the test and its password come from the person who shared it. */
function Enter({ onEnter, onBack }: { onEnter: (info: Info, entry: Entry) => void; onBack?: () => void }) {
  const [test, setTest] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const enter = async () => {
    setBusy(true);
    setProblem(null);
    const entry = { test: test.trim(), password: password.trim() };
    try { onEnter(await call<Info>('POST', '/open', entry), entry); }
    catch (e: any) { setProblem(e.message); setBusy(false); }
  };
  return (
    <Page>
      <form className="max-w-sm" onSubmit={(e) => { e.preventDefault(); enter(); }}>
        <h1 className="text-[26px] font-semibold tracking-[-0.02em]">Open the test</h1>
        <p className="mt-2 text-muted">Type the test name and password you were given with this link.</p>
        <div className="mt-7 space-y-4">
          <Field label="Test name"><input className="field h-10 text-[15px]" value={test} maxLength={200} autoFocus autoComplete="off" onChange={(e) => setTest(e.target.value)} aria-invalid={!!problem} /></Field>
          <Field label="Password"><input className="field h-10 text-[15px] font-mono" value={password} maxLength={100} autoComplete="off" autoCapitalize="characters" autoCorrect="off" spellCheck={false} placeholder="XXXX-XXXX-XXXX" onChange={(e) => setPassword(e.target.value)} aria-invalid={!!problem} /></Field>
        </div>
        {problem && <p role="alert" className="mt-4 text-bad">{problem}</p>}
        <div className="mt-6 flex gap-2">
          <Button type="submit" variant="primary" size="lg" disabled={busy || !test.trim() || !password.trim()}>{busy ? 'Opening…' : 'Continue'}</Button>
          {onBack && <Button type="button" variant="ghost" size="lg" onClick={onBack}>Back to my result</Button>}
        </div>
      </form>
    </Page>
  );
}

function Start({ info, entry, name: known, onStart, onBack }: { info: Info; entry: Entry; name: string; onStart: (key: string, run: Run) => void; onBack?: () => void }) {
  const [name, setName] = useState(known);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const start = async () => {
    setBusy(true);
    setProblem(null);
    try { const { key, ...run } = await call<Run & { key: string }>('POST', '/start', { ...entry, name, person: person() }); onStart(key, run as Run); }
    catch (e: any) { setProblem(e.message); setBusy(false); }
  };
  const facts = [
    `${info.questions} question${info.questions === 1 ? '' : 's'}${info.adaptive ? ', one at a time. You cannot go back to an earlier one' : ''}`,
    ...(info.adaptive ? ['It starts with the basics and gets harder as you do well. If you do not know an answer, say so: a guess only gives you questions that do not fit you', 'Come back in this browser and it carries on from your level, with new questions'] : []),
    info.time_limit_s ? `${minutes(info.time_limit_s)}. The clock starts when you press Start and keeps running if you leave the page` : 'No time limit',
    info.attempts === 0 ? 'Take it as often as you like' : info.attempts === 1 ? 'One try' : `${info.attempts} tries`,
    info.answers === 'after' ? 'You see your score, the answers and explanations at the end' : info.answers === 'closed' ? 'You see your score at the end, and the answers once the test has closed' : 'You see your score at the end',
    ...(info.expires_at && info.status === 'open' ? [`Open until ${date(info.expires_at)}`] : []),
  ];
  return (
    <Page>
      <div className="max-w-[560px]">
        <h1 className="text-[26px] font-semibold tracking-[-0.02em]">{info.title}</h1>
        {info.intro && <Md src={info.intro} className="mt-3 text-muted" />}
        {info.status !== 'open' ? (
          <p className="mt-6 rounded-xl border border-line bg-panel px-4 py-3">{info.status === 'closed' ? 'This test is closed.' : 'This test has ended.'} Nobody new can start it.</p>
        ) : (
          <>
            <ul className="mt-6 space-y-1.5 list-disc pl-5 marker:text-faint">{facts.map((f) => <li key={f}>{f}</li>)}</ul>
            <form className="mt-8" onSubmit={(e) => { e.preventDefault(); start(); }}>
              <Field label="Your name" hint="Your name, answers and score go to the person who shared this test.">
                <input className="field h-10 max-w-sm text-[15px]" value={name} maxLength={40} autoFocus autoComplete="name" onChange={(e) => setName(e.target.value)} aria-invalid={!!problem} />
              </Field>
              {problem && <p role="alert" className="mt-3 text-bad">{problem}</p>}
              <div className="mt-5 flex gap-2">
                <Button type="submit" variant="primary" size="lg" disabled={busy || !name.trim()}>{busy ? 'Starting…' : 'Start'}</Button>
                {onBack && <Button type="button" variant="ghost" size="lg" onClick={onBack}>Back to my result</Button>}
              </div>
            </form>
          </>
        )}
      </div>
    </Page>
  );
}

/** One question of an adaptive test. Answering it brings the next; there is no way back. */
function Ask({ run, runKey, onNext }: { run: Asking; runKey: string; onNext: (r: Run) => void }) {
  const q = useMemo(() => sharedQuestion(run.question), [run.question]);
  const [given, setGiven] = useState<{ id: number; a: Answer } | null>(null);
  const a = given?.id === q.id ? given.a : emptyAnswer(q);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [ending, setEnding] = useState(false);
  const [skew] = useState(() => Date.now() - run.now);
  const [, tick] = useState(0);
  const firstField = useRef<any>(null);
  const buttons = useRef<HTMLElement>(null);
  const sending = useRef(false);
  const ready = hasAnswer(q, a);
  const left = run.timed ? run.deadline + skew - Date.now() : null;

  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    window.scrollTo(0, 0);
    // Else Enter would press the button used for the question before.
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    if (TEXT_TYPES.has(q.type)) setTimeout(() => firstField.current?.focus(), 0);
  }, [q]);
  const set: SetAnswer = (patch) => setGiven((g) => ({ id: q.id, a: { ...(g?.id === q.id ? g.a : emptyAnswer(q)), ...patch } }));

  /** The number of the question goes along, so sending twice (a retry, a second tab) never skips one. */
  const send = async (answer: unknown, end = false) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setProblem(null);
    try {
      const r = answer === undefined ? null : await call<Run>('POST', '/run/answer', { n: q.id, answer }, runKey);
      onNext(end && r?.phase !== 'done' ? await call<Run>('POST', '/run/submit', {}, runKey) : r!);
    } catch (e: any) { setProblem(e.code === 'offline' ? 'No connection. Your answer was not sent. Try again.' : e.message); }
    sending.current = false;
    setBusy(false);
  };
  const late = useRef(() => {});
  late.current = () => {
    if (sending.current) { setTimeout(() => late.current(), 300); return; } // an answer is on its way: let it land first
    toast("Time's up. Marking your answers."); 
    setEnding(false);
    send(ready ? toResponse(q, a) : undefined, true);
  };
  useEffect(() => {
    if (!run.timed) return;
    const t = setTimeout(() => late.current(), Math.max(0, run.deadline + skew - Date.now()));
    return () => clearTimeout(t);
  }, [run.timed, run.deadline, skew]);

  const next = () => { if (ready) send(toResponse(q, a)); };
  useKeys(ending || busy ? {} : { Enter: () => { if (MULTILINE.has(q.type) || buttons.current?.contains(document.activeElement)) return false; next(); }, 'mod+Enter': next, ...answerKeys(q, a, set, false) });
  return (
    <div className="min-h-full flex flex-col">
      <header className="sticky top-0 z-10 flex items-center justify-between gap-3 px-6 max-sm:px-4 h-12 text-[12.5px] text-muted border-b border-line bg-bg/95 backdrop-blur">
        <span className="font-medium text-text truncate">{run.title}</span>
        <span className="tabular-nums whitespace-nowrap">Question {q.id} of {run.of}</span>
        <span role="timer" className={`tabular-nums ${left !== null && left < 60_000 ? 'text-bad' : ''}`}>{left !== null ? clock(left) : fmtMs(Math.floor((Date.now() - run.started_at - skew) / 1000) * 1000)}</span>
      </header>
      <div className="h-0.5 bg-elev" aria-hidden><div className="h-full bg-accent transition-[width]" style={{ width: `${((q.id - 1) / run.of) * 100}%` }} /></div>
      <div key={q.id} className="flex-1 w-full max-w-[760px] mx-auto px-6 max-sm:px-4 pt-8 max-md:pt-5 pb-24 fade-in">
        <Md src={displayPrompt(q)} className="text-[17px] leading-[1.65]" />
        <div className="mt-7"><AnswerInput q={q} a={a} set={busy ? () => {} : set} firstField={firstField} /></div>
        {problem && <p role="alert" className="mt-5 text-bad">{problem}</p>}
      </div>
      <footer ref={buttons} className="sticky bottom-0 border-t border-line bg-bg/95 backdrop-blur">
        <div className="max-w-[760px] mx-auto px-6 max-sm:px-4 min-h-14 py-2.5 flex flex-wrap items-center gap-2">
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => setEnding(true)}>End test</Button>
          <div className="ml-auto flex items-center gap-2">
            <Button disabled={busy} onClick={() => send(null)}>I don't know</Button>
            <Button variant="primary" disabled={busy || !ready} onClick={next} kbd="↵">{busy ? 'Sending…' : q.id === run.of ? 'Finish' : 'Next'}</Button>
          </div>
        </div>
      </footer>
      <Modal open={ending} onClose={() => setEnding(false)} title="End the test now?">
        <p className="text-[13.5px]">{q.id === 1 ? 'You have not answered anything yet.' : `Your level will come from the ${q.id - 1} question${q.id === 2 ? '' : 's'} you have answered. The open question does not count.`}</p>
        <div className="flex justify-end gap-2 mt-5">
          <Button variant="ghost" onClick={() => setEnding(false)}>Keep going</Button>
          <Button variant="primary" autoFocus onClick={() => { setEnding(false); send(undefined, true); }}>End test</Button>
        </div>
      </Modal>
    </div>
  );
}

const SAVE_AFTER_MS = 2000;

function Take({ run, runKey, onDone }: { run: Taking; runKey: string; onDone: (r: Run) => void }) {
  const [qs] = useState(() => run.questions.map(sharedQuestion));
  const [answers, setAnswers] = useState<Record<number, Answer>>(() => Object.fromEntries(qs.map((q) => [q.id, run.answers[q.id] ? fromResponse(q, run.answers[q.id]) : emptyAnswer(q)])));
  const [idx, setIdx] = useState(0);
  const [marked, setMarked] = useState<Set<number>>(new Set());
  const [sending, setSending] = useState<'no' | 'busy' | 'failed'>('no');
  const [unsaved, setUnsaved] = useState(false);
  // The server's clock decides; this computer's may be wrong.
  const [skew] = useState(() => Date.now() - run.now);
  const latest = useRef(answers);
  latest.current = answers;
  const dirty = useRef(false);
  const saving = useRef<Promise<unknown>>(Promise.resolve());
  const q = qs[idx];

  const given = () => Object.fromEntries(qs.filter((x) => hasAnswer(x, latest.current[x.id])).map((x) => [x.id, toResponse(x, latest.current[x.id])]));
  const save = useCallback(async () => {
    if (!dirty.current) return;
    dirty.current = false;
    try {
      const { saved } = await call<{ saved: boolean }>('PUT', '/run/answers', { answers: given() }, runKey);
      setUnsaved(false);
      if (!saved) onDone(await call<Run>('GET', '/run', undefined, runKey));
    } catch { dirty.current = true; setUnsaved(true); }
  }, [runKey]);
  // One save at a time, so an older one can never land on top of a newer one.
  useEffect(() => {
    const t = setInterval(() => { saving.current = saving.current.then(save); }, SAVE_AFTER_MS);
    return () => clearInterval(t);
  }, [save]);

  const set: SetAnswer = (patch, kind) => {
    setAnswers((prev) => ({ ...prev, [q.id]: { ...prev[q.id], ...patch } }));
    if (kind) dirty.current = true;
  };
  const submit = async () => {
    setSending('busy');
    await saving.current;
    try { onDone(await call<Run>('POST', '/run/submit', { answers: given() }, runKey)); window.scrollTo(0, 0); }
    catch (e: any) { toast(e.message, 'bad'); setSending('failed'); }
  };

  if (sending !== 'no')
    return (
      <Page>
        <h1 className="text-[22px] font-semibold tracking-[-0.01em]">{sending === 'busy' ? 'Marking your answers…' : 'Your answers were not sent'}</h1>
        {sending === 'failed' && (
          <>
            <p className="text-muted mt-2">Check your connection and try again. Keep this page open.</p>
            <div className="flex gap-2 mt-5">
              <Button variant="primary" onClick={submit}>Send again</Button>
              {(!run.timed || Date.now() < run.deadline + skew) && <Button variant="ghost" onClick={() => setSending('no')}>Back to the questions</Button>}
            </div>
          </>
        )}
      </Page>
    );
  return (
    <ExamScreen
      title={run.title} noun="test" qs={qs} answers={answers} set={set} idx={idx} go={(i) => { if (i >= 0 && i < qs.length) { setIdx(i); window.scrollTo(0, 0); } }}
      marked={marked} onMark={(id) => setMarked((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; })}
      deadline={run.timed ? run.deadline + skew : null} startedAt={run.started_at + skew}
      onSubmit={(timeUp) => { if (timeUp) toast("Time's up. Sending your answers."); submit(); }}
      note={unsaved && <div role="status" className="px-6 max-sm:px-4 py-2 text-[12.5px] text-warn border-b border-line">Your latest answers are not saved yet. Trying again…</div>}
    />
  );
}

document.documentElement.dataset.theme = matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
    <Toaster />
  </StrictMode>,
);
