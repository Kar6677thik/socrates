// Addresses a person can open in the Socrates web app, built on the server so agents copy them rather than build
// them (the same rule as Sprawl's WebLinks and Slate's note URLs). Field naming across the apps:
//   url           on an object that IS a question, session or tag: "open this item in Socrates"
//   question_url  on an object that only refers to a question (an attempt, a mistake, a pending grade)
// The origin is SOCRATES_URL, else SOCRATES_PUBLIC_ORIGIN, else the local server.
import type { Mode } from './study.ts';

export function webOrigin(): string {
  const o = process.env.SOCRATES_URL || process.env.SOCRATES_PUBLIC_ORIGIN || `http://localhost:${process.env.PORT || 4321}`;
  return o.replace(/\/+$/, '');
}

/** Where shared tests are served: the one address people without a login can open. Null when sharing is not set up. */
export function shareOrigin(): string | null {
  const { SOCRATES_SHARE_ORIGIN: o, SOCRATES_SHARE_PORT: port, SOCRATES_PUBLIC_ORIGIN: deployed } = process.env;
  if (o) return o.replace(/\/+$/, '');
  return port && !deployed ? `http://localhost:${port}` : null;
}

const id = (n: unknown) => (Number.isInteger(n) && (n as number) > 0 ? (n as number) : null);

export const links = {
  question: (qid: unknown) => (id(qid) ? `${webOrigin()}/library/${qid}` : undefined),
  session: (sid: unknown) => (id(sid) ? `${webOrigin()}/study/${sid}` : undefined),
  tag: (tid: unknown) => (id(tid) ? `${webOrigin()}/library?tag=${tid}` : undefined),
  practicePage: () => `${webOrigin()}/practice`,
  practiceSet: (pid: unknown) => (id(pid) ? `${webOrigin()}/practice#set-${pid}` : undefined),
  /** Starts a fresh session from the saved set every time it is opened. */
  startPracticeSet: (pid: unknown) => (id(pid) ? `${webOrigin()}/practice/${pid}/start` : undefined),
  /** The link given to other people. Undefined when sharing is not set up. */
  sharedTest: (token: string) => (shareOrigin() ? `${shareOrigin()}/t/${token}` : undefined),
  sharedTestsPage: () => `${webOrigin()}/shared`,
  /** The owner's page of one shared test: settings, results, and the button that opens it to people. */
  sharedTestPage: (tid: unknown) => (id(tid) ? `${webOrigin()}/shared/${tid}` : undefined),
  /** One tap starts this session; the page reads the parameters and starts it. Tags are ids, not paths. */
  start(cfg: { mode?: Mode; tagIds?: number[]; limit?: number }): string {
    const p = new URLSearchParams({ mode: cfg.mode ?? 'adaptive' });
    for (const t of cfg.tagIds ?? []) if (id(t)) p.append('tag', String(t));
    if (cfg.limit) p.set('limit', String(cfg.limit));
    return `${webOrigin()}/study/start?${p}`;
  },
};
