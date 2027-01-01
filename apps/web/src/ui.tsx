import { Component, useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ApiError } from './api.ts';

/**
 * Loads data and exposes loading / error / data states explicitly. Results always
 * belong to the current `deps`: older data is not shown and late answers are ignored.
 */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[]) {
  const key = JSON.stringify(deps);
  const latest = useRef(0);
  const [state, setState] = useState<{ key: string; loading: boolean; error: ApiError | null; data: T | null }>({ key, loading: true, error: null, data: null });
  const reload = useCallback(() => {
    const call = ++latest.current;
    const settle = (next: { error: ApiError | null; data: T | null }) => { if (call === latest.current) setState({ key, loading: false, ...next }); };
    setState((s) => ({ key, loading: true, error: null, data: s.key === key ? s.data : null }));
    fn().then(
      (data) => settle({ error: null, data }),
      (error) => settle({ error: error instanceof ApiError ? error : new ApiError(0, { code: 'UNKNOWN', message: String(error) }), data: null }),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  useEffect(() => { reload(); }, [reload]);
  return { ...(state.key === key ? state : { loading: true, error: null, data: null }), reload };
}

/** Shows a message instead of a blank page when rendering fails. */
export class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="center-screen">
        <div className="alert alert-error" role="alert"><strong>Something went wrong on this page.</strong>
          <div className="small">Your saved work is not affected.</div>
          <button className="btn" onClick={() => location.assign('/')}>Go to the start page</button></div>
      </div>
    );
  }
}

export function ErrorBox({ error, onRetry }: { error: ApiError | null; onRetry?: () => void }) {
  if (!error) return null;
  return (
    <div className="alert alert-error" role="alert">
      <strong>{error.message}</strong>
      <div className="muted small">
        {error.code}{error.requestId ? <> · request <code>{error.requestId}</code></> : null}
      </div>
      {Array.isArray(error.details) && (
        <ul className="small">{(error.details as { path: string; message: string }[]).map((d, i) => <li key={i}><code>{d.path || 'body'}</code>: {d.message}</li>)}</ul>
      )}
      {onRetry && <button className="btn btn-ghost" onClick={onRetry}>Retry</button>}
    </div>
  );
}

export function Loading({ label = 'Loading' }: { label?: string }) {
  return <div className="loading" role="status" aria-live="polite"><span className="spinner" aria-hidden="true" />{label}…</div>;
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <svg viewBox="0 0 80 80" width="56" height="56" aria-hidden="true">
        <circle cx="40" cy="40" r="30" fill="none" stroke="var(--ads-blue-200)" strokeOpacity=".4" />
        <ellipse cx="40" cy="40" rx="12" ry="30" fill="none" stroke="var(--ads-blue-200)" strokeOpacity=".3" />
        <path d="M10 40h60" stroke="var(--ads-blue-200)" strokeOpacity=".3" />
      </svg>
      <h3>{title}</h3>
      {children}
    </div>
  );
}

/** Runs an async action with pending + error state for forms and buttons. */
export function useAction() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const run = useCallback(async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    setPending(true);
    setError(null);
    try {
      return await fn();
    } catch (e) {
      setError(e instanceof ApiError ? e : new ApiError(0, { code: 'UNKNOWN', message: String(e) }));
      return undefined;
    } finally {
      setPending(false);
    }
  }, []);
  return { pending, error, run, setError };
}

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
      {hint && <span className="field-hint">{hint}</span>}
    </label>
  );
}

export const fmtTime = (iso: string) => new Date(iso).toLocaleString();
