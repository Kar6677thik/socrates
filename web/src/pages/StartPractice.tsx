import { useEffect, useRef } from 'react';
import { useLocation } from 'wouter';
import { startPracticeSet } from './PracticeSets';

/** /practice/:id/start: the one-tap link in practice set results. Starts a fresh run, or goes back to the list. */
export default function StartPractice({ id }: { id: number }) {
  const [, nav] = useLocation();
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    startPracticeSet(nav, id, true).then((ok) => {
      if (!ok) nav(`/practice#set-${id}`, { replace: true });
    });
  }, [id]);
  return <div className="text-muted text-[13px] fade-in">Starting your practice set…</div>;
}
