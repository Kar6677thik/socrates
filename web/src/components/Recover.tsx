import { Component, lazy, useEffect, useState, type ComponentType, type ReactNode } from 'react';
import { Button } from './ui';

/** Load the page again, at most once in 30 seconds so a lasting fault can't loop. Shares its mark with theme.js. */
function reloadOnce(): boolean {
  try {
    if (Date.now() - Number(sessionStorage.getItem('reloaded') ?? 0) < 30_000) return false;
    sessionStorage.setItem('reloaded', String(Date.now()));
  } catch { return false; }
  location.reload();
  return true;
}

/** A page with a script of its own. After an update that script has a new name, so an open tab has to load again to find it. */
export function page<T extends ComponentType<any>>(load: () => Promise<{ default: T }>) {
  return lazy(() => load().catch((e): Promise<never> => {
    if (reloadOnce()) return new Promise(() => {});
    throw e;
  }));
}

/** Shows what went wrong in place of an empty page. Moving to another page (`at`) clears it. */
export class Boundary extends Component<{ at?: string; children: ReactNode }, { error: unknown }> {
  state = { error: null as unknown };
  static getDerivedStateFromError(error: unknown) { return { error: error ?? new Error('Unknown error') }; }
  componentDidUpdate(prev: { at?: string }) {
    if (this.state.error && prev.at !== this.props.at) this.setState({ error: null });
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div role="alert" className="max-w-[460px] mx-auto px-6 py-20 flex flex-col items-start gap-3">
        <h1 className="text-[17px] font-semibold">This page couldn't be shown</h1>
        <p className="text-muted text-[13.5px]">Socrates may have just been updated, or the connection dropped. Your saved work is safe.</p>
        <p className="font-mono text-[12px] text-faint break-all">{String((this.state.error as Error).message ?? this.state.error)}</p>
        <Button variant="primary" onClick={() => location.reload()}>Reload</Button>
      </div>
    );
  }
}

/** Nothing for a moment, as most loads are quick; then words, so a slow load never looks like a broken page. */
export function Waiting({ children }: { children: ReactNode }) {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setLate(true), 1200);
    return () => clearTimeout(t);
  }, []);
  return late ? <div role="status" className="px-6 py-20 text-center text-muted text-[13.5px]">{children}</div> : null;
}
