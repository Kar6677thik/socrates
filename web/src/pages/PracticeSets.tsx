import { useEffect, useMemo, useState } from 'react';
import { useLocation } from 'wouter';
import { api, useApi, invalidate, ago, pct, tagLabel, useTagNames } from '../lib/api';
import { Button, Card, Empty, Field, Modal, PageHeader, Segmented, toast } from '../components/ui';
import { TagInput } from '../components/TagInput';
import { ShareDialog } from '../components/ShareDialog';
import { parseIds } from '../lib/ids';

type Mode = 'practice' | 'exam' | 'adaptive' | 'weak' | 'srs';

export interface PracticeSet {
  id: number;
  name: string;
  group: string;
  description?: string;
  mode: Mode;
  tags?: string[];
  question_ids?: number[];
  limit?: number;
  time_limit_s?: number;
  sort_order: number;
  questions: number;
  pool: number;
  runs: number;
  last_run: { session_id: number; at: number; answered: number; correct: number; score: number | null } | null;
}

const MODE_LABEL: Record<Mode, string> = { practice: 'Practice', exam: 'Exam', adaptive: 'Adaptive', weak: 'Weak spots', srs: 'Due reviews' };
const COLLAPSED_KEY = 'practice-collapsed';

/** Start a fresh run of a saved set and open it. */
export async function startPracticeSet(nav: (to: string, o?: { replace?: boolean }) => void, id: number, replace = false) {
  try {
    const s = await api.post<{ session_id: number; questions: unknown[] }>(`/practice-sets/${id}/start`);
    if (!s.questions.length) {
      toast('No questions match this set right now.', 'neutral');
      return false;
    }
    invalidate('/practice-sets');
    nav(`/study/${s.session_id}`, { replace });
    return true;
  } catch (e: any) {
    toast(e.message, 'bad');
    return false;
  }
}

function compactIds(ids: number[]): string {
  const s = [...ids].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < s.length; ) {
    let j = i;
    while (j + 1 < s.length && s[j + 1] === s[j] + 1) j++;
    parts.push(j > i ? `${s[i]}-${s[j]}` : String(s[i]));
    i = j + 1;
  }
  return parts.join(', ');
}

interface Draft { id?: number; name: string; group: string; description: string; mode: Mode; tags: string[]; ids: string; limit: string; minutes: string }

const toDraft = (p?: PracticeSet, group = ''): Draft => ({
  id: p?.id, name: p?.name ?? '', group: p?.group ?? group, description: p?.description ?? '', mode: p?.mode ?? 'practice',
  tags: p?.tags ?? [], ids: p?.question_ids ? compactIds(p.question_ids) : '', limit: p?.limit ? String(p.limit) : '',
  minutes: p?.time_limit_s ? String(Math.round(p.time_limit_s / 60)) : '',
});

function Editor({ draft, groups, onClose }: { draft: Draft; groups: string[]; onClose: () => void }) {
  const [d, setD] = useState(draft);
  const [busy, setBusy] = useState(false);
  const set = (p: Partial<Draft>) => setD({ ...d, ...p });
  const save = async () => {
    const ids = d.ids.trim() ? parseIds(d.ids) : [];
    if (ids === null) return toast('Question ids: numbers or ranges like 2104-2133, separated by commas.', 'bad');
    const limit = d.limit.trim() ? Number(d.limit) : null;
    const minutes = d.minutes.trim() ? Number(d.minutes) : null;
    if (limit !== null && (!Number.isInteger(limit) || limit < 1)) return toast('Questions per run must be a whole number.', 'bad');
    if (minutes !== null && (!(minutes > 0) || minutes > 360)) return toast('Time limit is in minutes (up to 360).', 'bad');
    const body = {
      name: d.name.trim(), group: d.group.trim(), description: d.description.trim() || null, mode: d.mode,
      tags: d.tags.length ? d.tags : null, question_ids: ids.length ? ids : null, limit, time_limit_s: minutes ? Math.round(minutes * 60) : null,
    };
    setBusy(true);
    try {
      if (d.id) await api.patch(`/practice-sets/${d.id}`, body);
      else {
        const clean = Object.fromEntries(Object.entries(body).filter(([, v]) => v !== null && v !== ''));
        const { results } = await api.post<{ results: { status: string; errors?: string[] }[] }>('/practice-sets', [clean]);
        if (results[0].status === 'invalid') throw new Error(results[0].errors!.join(' '));
        if (results[0].status === 'exists') throw new Error('A set with that name already exists in this group.');
      }
      invalidate('/practice-sets');
      toast(d.id ? 'Practice set saved' : 'Practice set added', 'good');
      onClose();
    } catch (e: any) {
      toast(e.message, 'bad');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={onClose} title={d.id ? 'Edit practice set' : 'New practice set'} wide>
      <div className="space-y-4 text-[13px]">
        <div className="grid grid-cols-2 gap-4 max-md:grid-cols-1">
          <Field label="Name"><input className="field h-8 w-full" autoFocus value={d.name} onChange={(e) => set({ name: e.target.value })} placeholder="Quant Mock 1" /></Field>
          <Field label="Group">
            <input className="field h-8 w-full" list="practice-groups" value={d.group} onChange={(e) => set({ group: e.target.value })} placeholder="Mock tests" />
            <datalist id="practice-groups">{groups.map((g) => <option key={g} value={g} />)}</datalist>
          </Field>
        </div>
        <Field label="Description"><input className="field h-8 w-full" value={d.description} onChange={(e) => set({ description: e.target.value })} placeholder="Optional" /></Field>
        <Field label="Mode">
          <Segmented value={d.mode} onChange={(m) => set({ mode: m })} options={(Object.keys(MODE_LABEL) as Mode[]).map((m) => ({ value: m, label: MODE_LABEL[m] }))} />
        </Field>
        <Field label="Tags" hint="Subtags are included."><TagInput value={d.tags} onChange={(tags) => set({ tags })} placeholder="Add tag…" allowCreate={false} /></Field>
        <Field label="Question ids" hint="Optional. Ranges allowed: 2104-2133, 2140.">
          <input className="field h-8 w-full font-mono" value={d.ids} onChange={(e) => set({ ids: e.target.value })} />
        </Field>
        <div className="grid grid-cols-2 gap-4">
          <Field label="Questions per run"><input className="field h-8 w-full" inputMode="numeric" value={d.limit} onChange={(e) => set({ limit: e.target.value })} placeholder={d.mode === 'exam' ? '30' : 'All'} /></Field>
          <Field label="Time limit (minutes)"><input className="field h-8 w-full" inputMode="decimal" value={d.minutes} onChange={(e) => set({ minutes: e.target.value })} placeholder="None" /></Field>
        </div>
        <div className="flex justify-end gap-2 pt-2">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={save} disabled={busy || !d.name.trim()}>{busy ? 'Saving…' : 'Save'}</Button>
        </div>
      </div>
    </Modal>
  );
}

function SetCard({ p, first, last, onMove, onEdit, onShare }: { p: PracticeSet; first: boolean; last: boolean; onMove: (dir: -1 | 1) => void; onEdit: () => void; onShare: () => void }) {
  const [, nav] = useLocation();
  const names = useTagNames();
  const [starting, setStarting] = useState(false);
  const meta = [
    MODE_LABEL[p.mode],
    `${p.questions} question${p.questions === 1 ? '' : 's'}`,
    p.time_limit_s ? `${Math.round(p.time_limit_s / 60)} min` : null,
  ].filter(Boolean).join(' · ');
  const del = async () => {
    if (!window.confirm(`Delete "${p.name}"? Past runs are kept.`)) return;
    try {
      await api.del(`/practice-sets/${p.id}`);
      invalidate('/practice-sets');
    } catch (e: any) {
      toast(e.message, 'bad');
    }
  };
  return (
    <Card className="p-4 flex flex-col gap-2" >
      <div id={`set-${p.id}`} className="flex items-start justify-between gap-3 scroll-mt-20">
        <div className="min-w-0">
          <div className="font-medium truncate">{p.name}</div>
          <div className="text-[12.5px] text-muted">{meta}</div>
        </div>
        <Button variant="primary" size="sm" disabled={starting || p.questions === 0} onClick={async () => { setStarting(true); await startPracticeSet(nav, p.id); setStarting(false); }}>
          {starting ? 'Starting…' : p.runs ? 'Retake' : 'Start'}
        </Button>
      </div>
      {p.description && <div className="text-[12.5px] text-muted">{p.description}</div>}
      {(p.tags?.length || p.question_ids?.length) ? (
        <div className="text-[12px] text-faint truncate">
          {p.tags?.map((t) => tagLabel(t, names)).join(' · ')}
          {p.tags?.length && p.question_ids?.length ? ' · ' : ''}
          {p.question_ids?.length ? `${p.question_ids.length} fixed question${p.question_ids.length === 1 ? '' : 's'}` : ''}
        </div>
      ) : null}
      <div className="flex items-center justify-between gap-2 mt-auto pt-1">
        <div className="text-[12px] text-faint tabular-nums">
          {p.last_run
            ? <>Last: {p.last_run.correct}/{p.last_run.answered} ({pct(p.last_run.score)}) · {ago(p.last_run.at)}{p.runs > 1 ? ` · ${p.runs} runs` : ''}</>
            : 'Not taken yet'}
        </div>
        <div className="flex items-center gap-0.5 text-[12px]">
          <button className="px-1.5 h-6 rounded text-faint hover:text-text hover:bg-hover disabled:opacity-30" disabled={first} onClick={() => onMove(-1)} aria-label="Move up" title="Move up">↑</button>
          <button className="px-1.5 h-6 rounded text-faint hover:text-text hover:bg-hover disabled:opacity-30" disabled={last} onClick={() => onMove(1)} aria-label="Move down" title="Move down">↓</button>
          <button className="px-2 h-6 rounded text-faint hover:text-text hover:bg-hover" onClick={onShare} disabled={p.questions === 0} title="Give other people a link to take this as a test">Share</button>
          <button className="px-2 h-6 rounded text-faint hover:text-text hover:bg-hover" onClick={onEdit}>Edit</button>
          <button className="px-2 h-6 rounded text-faint hover:text-bad hover:bg-hover" onClick={del}>Delete</button>
        </div>
      </div>
    </Card>
  );
}

export default function PracticeSets() {
  const { data } = useApi<{ items: PracticeSet[] }>('/practice-sets');
  const [editing, setEditing] = useState<Draft | null>(null);
  const [sharing, setSharing] = useState<PracticeSet | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => {
    try { return new Set(JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]')); } catch { return new Set(); }
  });
  useEffect(() => {
    try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed])); } catch {}
  }, [collapsed]);

  const groups = useMemo(() => {
    const m = new Map<string, PracticeSet[]>();
    for (const p of data?.items ?? []) m.set(p.group, [...(m.get(p.group) ?? []), p]);
    return [...m.entries()];
  }, [data]);

  // Links like /practice#set-12 scroll to that set once the list has loaded.
  useEffect(() => {
    const id = location.hash.slice(1);
    if (data && id) document.getElementById(id)?.scrollIntoView({ block: 'center' });
  }, [data]);

  const move = async (list: PracticeSet[], i: number, dir: -1 | 1) => {
    const ids = list.map((p) => p.id);
    [ids[i], ids[i + dir]] = [ids[i + dir], ids[i]];
    try {
      await api.put('/practice-sets/order', { ids });
      invalidate('/practice-sets');
    } catch (e: any) {
      toast(e.message, 'bad');
    }
  };
  const toggle = (g: string) => setCollapsed((c) => { const n = new Set(c); n.has(g) ? n.delete(g) : n.add(g); return n; });

  return (
    <div className="fade-in">
      <PageHeader
        title="Practice sets"
        sub="Saved quizzes you can retake any time. Every start is a fresh run."
        actions={<Button variant="primary" onClick={() => setEditing(toDraft())}>New set</Button>}
      />
      {data && !data.items.length && (
        <Empty title="No practice sets yet">Save a quiz you want to retake: a mock test, a topic drill, or your weak spots. An AI agent can add them too.</Empty>
      )}
      <div className="space-y-8">
        {groups.map(([g, list]) => (
          <section key={g}>
            <button className="flex items-center gap-2 mb-3 text-[13.5px] font-medium hover:text-text text-left" onClick={() => toggle(g)} aria-expanded={!collapsed.has(g)}>
              <span className={`inline-block text-faint transition-transform ${collapsed.has(g) ? '-rotate-90' : ''}`}>▾</span>
              {g || 'Ungrouped'}
              <span className="text-faint font-normal text-[12px]">{list.length}</span>
            </button>
            {!collapsed.has(g) && (
              <div className="grid grid-cols-2 gap-3 max-md:grid-cols-1">
                {list.map((p, i) => (
                  <SetCard key={p.id} p={p} first={i === 0} last={i === list.length - 1} onMove={(dir) => move(list, i, dir)} onEdit={() => setEditing(toDraft(p))} onShare={() => setSharing(p)} />
                ))}
              </div>
            )}
          </section>
        ))}
      </div>
      {editing && <Editor draft={editing} groups={groups.map(([g]) => g).filter(Boolean)} onClose={() => setEditing(null)} />}
      {sharing && <ShareDialog set={sharing} onClose={() => setSharing(null)} />}
    </div>
  );
}
