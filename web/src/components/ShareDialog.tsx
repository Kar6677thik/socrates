import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'wouter';
import { api, invalidate, useApi, TYPE_LABELS, type QType } from '../lib/api';
import { Button, CopyBox, Field, Modal, Segmented, toast, useDebounced } from './ui';
import { TagInput } from './TagInput';

export interface SharedTest {
  id: number; title: string; intro: string | null; url: string | null; status: 'draft' | 'open' | 'closed' | 'expired'; questions: number; time_limit_s: number | null;
  attempts: number; answers: 'after' | 'closed' | 'never'; shuffle: boolean; practice_set_id: number | null; created_by: string; created_at: number; expires_at: number | null; closed_at: number | null;
  started: number; finished: number; average: number | null;
  /** Each run is fitted to the person: `questions` of the `bank`. */
  adaptive?: boolean; bank?: number;
}
/** The password exists in readable form only in this answer. */
export interface Opened { test: SharedTest; password: string }
interface Preview { bank?: number; levels?: number[]; questions: number; available: number; left_out: { type: QType; count: number }[]; not_found?: number[]; topics: Record<string, number> }

export const NOT_SET_UP = 'Sharing needs a public address for shared tests, which this server does not have yet. See "Shared tests" in docs/DEPLOY.md.';

const TRIES = [{ value: '1', label: '1' }, { value: '2', label: '2' }, { value: '3', label: '3' }, { value: '0', label: 'Unlimited' }];
const ANSWERS = [{ value: 'after' as const, label: 'After they submit' }, { value: 'closed' as const, label: 'Once closed' }, { value: 'never' as const, label: 'Never' }];
const EXPIRY = [{ value: '7', label: '7 days' }, { value: '30', label: '30 days' }, { value: '90', label: '90 days' }, { value: '', label: 'Never' }];

/** Everything to send, shown once: the server keeps only a hash of the password. */
export function PasswordDialog({ test, password, onClose, children }: Opened & { onClose: () => void; children?: ReactNode }) {
  const copyAll = () => navigator.clipboard.writeText(`${test.url}\nTest name: ${test.title}\nPassword: ${password}`).then(() => toast('Copied', 'good'), () => toast('It could not be copied. Select the text instead.', 'bad'));
  const Row = ({ label, text }: { label: string; text: string }) => <div><div className="text-[12.5px] font-medium text-muted mb-1.5">{label}</div><CopyBox text={text} /></div>;
  return (
    <Modal open onClose={onClose} title="Ready to share">
      <p className="text-muted mb-4">People need all three to take the test. Copy the password now: it is not shown again, but you can make a new one.</p>
      <div className="space-y-3"><Row label="Link" text={test.url!} /><Row label="Test name" text={test.title} /><Row label="Password" text={password} /></div>
      {test.status !== 'open' && <p className="mt-4 text-[12.5px] text-warn">{test.status === 'closed' ? 'The test is still closed. Open it again when people should start.' : 'The test has expired. Edit it to give the link more time.'}</p>}
      <div className="flex justify-end gap-2 mt-5">
        {children}
        <Button onClick={onClose}>Done</Button>
        <Button variant="primary" onClick={copyAll}>Copy all</Button>
      </div>
    </Modal>
  );
}

type Source = 'set' | 'tags' | 'ids';

/** Create a shared test (from a given practice set, or choosing the questions here), or edit one's settings. */
export function ShareDialog({ set, test, parseIds, onClose }: { set?: { id: number; name: string; time_limit_s?: number }; test?: SharedTest; parseIds?: (s: string) => number[] | null; onClose: () => void }) {
  const [title, setTitle] = useState(test?.title ?? set?.name ?? '');
  const [intro, setIntro] = useState(test?.intro ?? '');
  const limit = test ? test.time_limit_s : set?.time_limit_s;
  const [minutes, setMinutes] = useState(limit ? String(+(limit / 60).toFixed(1)) : '');
  const [tries, setTries] = useState(String(test?.attempts ?? 1));
  const [answers, setAnswers] = useState<SharedTest['answers']>(test?.answers ?? 'after');
  const [expiry, setExpiry] = useState(test ? 'keep' : '30');
  const [source, setSource] = useState<Source>('set');
  const [setId, setSetId] = useState('');
  const [tags, setTags] = useState<string[]>([]);
  const [ids, setIds] = useState('');
  const [count, setCount] = useState('');
  const [adaptive, setAdaptive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<Opened | null>(null);
  const [preview, setPreview] = useState<Preview | string | null>(null);
  const { data: sets } = useApi<{ items: { id: number; name: string; group: string }[] }>(set || test ? null : '/practice-sets');
  const { data: shared } = useApi<{ enabled: boolean }>('/shared-tests');

  const chosen = (() => {
    const n = Number(count);
    const extra = { ...(count.trim() && Number.isInteger(n) && n > 0 ? { limit: n } : {}), ...(adaptive ? { adaptive } : {}) };
    if (set) return { practice_set_id: set.id, ...extra };
    if (source === 'set') return setId ? { practice_set_id: Number(setId), ...extra } : null;
    if (source === 'tags') return tags.length ? { tags, ...extra } : null;
    const list = parseIds?.(ids);
    return list?.length ? { question_ids: list, ...extra } : null;
  })();
  const wanted = useDebounced(chosen && !test ? JSON.stringify(chosen) : '', 300);
  useEffect(() => {
    let live = true;
    setPreview(null);
    if (wanted) api.post<Preview>('/shared-tests/preview', JSON.parse(wanted)).then((p) => live && setPreview(p), (e) => live && setPreview(e.message as string));
    return () => { live = false; };
  }, [wanted]);

  const save = async () => {
    const m = minutes.trim() ? Number(minutes) : null;
    if (m !== null && (!(m >= 0.5) || m > 360)) return toast('Time limit is in minutes (0.5 to 360).', 'bad');
    const settings = {
      title: title.trim() || undefined, time_limit_s: m === null ? null : Math.round(m * 60), attempts: Number(tries), answers,
      ...(expiry === 'keep' ? {} : { expires_in_days: expiry ? Number(expiry) : null }),
    };
    setBusy(true);
    try {
      if (test) { await api.patch(`/shared-tests/${test.id}`, { ...settings, intro: intro.trim() || null }); toast('Saved', 'good'); onClose(); }
      else setMade(await api.post<Opened>('/shared-tests', { ...chosen, ...settings, intro: intro.trim() || undefined }));
      invalidate('/shared-tests');
    } catch (e: any) { toast(e.message, 'bad'); } finally { setBusy(false); }
  };

  if (made)
    return (
      <PasswordDialog {...made} onClose={onClose}>
        <Link href={`/shared/${made.test.id}`} onClick={onClose} className="inline-flex items-center h-8 px-3 rounded-lg text-[13px] text-muted hover:text-text hover:bg-hover">Results page</Link>
      </PasswordDialog>
    );

  const leftOut = typeof preview === 'object' ? preview?.left_out ?? [] : [];
  return (
    <Modal open onClose={onClose} title={test ? 'Edit shared test' : set ? `Share "${set.name}"` : 'New shared test'} wide>
      {shared && !shared.enabled && !test ? <p className="text-muted">{NOT_SET_UP}</p> : (
        <div className="space-y-4 text-[13px]">
          {!set && !test && (
            <div className="space-y-3">
              <Segmented value={source} onChange={setSource} options={[{ value: 'set', label: 'Practice set' }, { value: 'tags', label: 'Tags' }, { value: 'ids', label: 'Question ids' }]} />
              {source === 'set' && (
                <select className="field h-8 bg-panel" aria-label="Practice set" value={setId} onChange={(e) => setSetId(e.target.value)}>
                  <option value="">Choose a practice set…</option>
                  {sets?.items.map((s) => <option key={s.id} value={s.id}>{s.group ? `${s.group}: ` : ''}{s.name}</option>)}
                </select>
              )}
              {source === 'tags' && <TagInput value={tags} onChange={setTags} placeholder="Add tag…" allowCreate={false} />}
              {source === 'ids' && <input className="field h-8 font-mono" aria-label="Question ids" placeholder="2104-2133, 2140" value={ids} onChange={(e) => setIds(e.target.value)} />}
            </div>
          )}
          {!test && (
            <div>
              <div className="text-[12.5px] font-medium text-muted mb-1.5">Questions are</div>
              <Segmented value={adaptive ? 'adaptive' : 'same'} onChange={(v) => { setAdaptive(v === 'adaptive'); setTries(v === 'adaptive' ? '0' : '1'); }} options={[{ value: 'same', label: 'The same for everyone' }, { value: 'adaptive', label: 'Fitted to each person' }]} />
              {adaptive && <div className="text-[12px] text-faint mt-1">Everyone starts with the easiest questions, one at a time, and they get harder as the person does well. Coming back to the same link carries on from there with new questions. The result is a level for each topic.</div>}
            </div>
          )}
          <Field label="Title" hint="Also the test name people type to get in."><input className="field h-8" value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} placeholder="Quant mock 1" /></Field>
          <Field label="Instructions"><textarea className="field" rows={2} maxLength={2000} value={intro} onChange={(e) => setIntro(e.target.value)} placeholder="Optional. Shown before the start." /></Field>
          <div className="grid grid-cols-2 gap-4 max-sm:grid-cols-1">
            {!test && <Field label={adaptive ? 'Questions per try' : 'Questions'}><input className="field h-8" inputMode="numeric" value={count} onChange={(e) => setCount(e.target.value)} placeholder={adaptive ? '30' : set || source === 'set' ? 'As in the set' : 'All (up to 200)'} /></Field>}
            <Field label="Time limit (minutes)"><input className="field h-8" inputMode="decimal" value={minutes} onChange={(e) => setMinutes(e.target.value)} placeholder="None" /></Field>
          </div>
          <div className="grid grid-cols-2 gap-4 max-sm:grid-cols-1">
            <div><div className="text-[12.5px] font-medium text-muted mb-1.5">Tries per person</div><Segmented value={tries} onChange={setTries} options={TRIES} /></div>
            <div><div className="text-[12.5px] font-medium text-muted mb-1.5">Link works for</div><Segmented value={expiry} onChange={setExpiry} options={test ? [{ value: 'keep', label: 'As now' }, ...EXPIRY] : EXPIRY} /></div>
          </div>
          <div>
            <div className="text-[12.5px] font-medium text-muted mb-1.5">They see the answers</div>
            <Segmented value={answers} onChange={setAnswers} options={ANSWERS} />
            <div className="text-[12px] text-faint mt-1">Their score always shows. The first to finish could pass the answers on: pick "Once closed" if that matters.</div>
          </div>
          {!test && (
            <div className="text-[12.5px] min-h-5" aria-live="polite">
              {typeof preview === 'string' ? <span className="text-bad">{preview}</span> : preview && (
                <>
                  {preview.bank ? (
                    <>
                      <span className="text-muted">{preview.questions} question{preview.questions === 1 ? '' : 's'} per try, chosen from {preview.bank} over {Object.keys(preview.topics).length} topic{Object.keys(preview.topics).length === 1 ? '' : 's'}. By difficulty, 1 to 5: {preview.levels!.join(', ')}.</span>
                      {preview.levels!.some((n) => !n) && <span className="block text-warn">Some difficulties have no questions, so the test can only adapt within the others.</span>}
                    </>
                  ) : <span className="text-muted">{preview.questions} question{preview.questions === 1 ? '' : 's'}{preview.available > preview.questions ? ` of ${preview.available}, spread over ${Object.keys(preview.topics).length} topic${Object.keys(preview.topics).length === 1 ? '' : 's'}` : ''}. Everyone gets the same ones, in a different order.</span>}
                  {leftOut.length > 0 && <span className="block text-warn">Left out, because strangers' answers to them cannot be marked safely or fairly: {leftOut.map((x) => `${x.count} ${x.type === 'sql' ? 'SQL query' : TYPE_LABELS[x.type].toLowerCase()}`).join(', ')}.</span>}
                  {!!preview.not_found?.length && <span className="block text-bad">Not found or not active: {preview.not_found.slice(0, 10).join(', ')}</span>}
                </>
              )}
            </div>
          )}
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="ghost" onClick={onClose}>Cancel</Button>
            <Button variant="primary" onClick={save} disabled={busy || !title.trim() || (!test && (!preview || typeof preview === 'string' || !preview.questions))}>{busy ? 'Saving…' : test ? 'Save' : 'Create test'}</Button>
          </div>
        </div>
      )}
    </Modal>
  );
}
