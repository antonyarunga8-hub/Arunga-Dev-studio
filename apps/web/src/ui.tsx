import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { ApiError } from './api.ts';

/** Loads data and exposes loading / error / data states explicitly. */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[]) {
  const [state, setState] = useState<{ loading: boolean; error: ApiError | null; data: T | null }>({ loading: true, error: null, data: null });
  const reload = useCallback(() => {
    setState((s) => ({ ...s, loading: true, error: null }));
    fn().then(
      (data) => setState({ loading: false, error: null, data }),
      (error) => setState({ loading: false, error: error instanceof ApiError ? error : new ApiError(0, { code: 'UNKNOWN', message: String(error) }), data: null }),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => { reload(); }, [reload]);
  return { ...state, reload };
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
