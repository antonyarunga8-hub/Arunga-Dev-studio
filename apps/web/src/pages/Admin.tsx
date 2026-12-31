import { useState } from 'react';
import type { FormEvent } from 'react';
import { api } from '../api.ts';
import type { AuditEvent } from '../api.ts';
import { useSession } from '../App.tsx';
import { ErrorBox, Empty, Field, Loading, fmtTime, useAction, useLoad } from '../ui.tsx';

interface Health {
  generatedAt: string; uptimeSeconds: number; memoryRssMb: number;
  totals: Record<string, number>;
  lastHour: Record<string, number | null>;
  subsystems: Record<string, string>;
}
interface ReqRow { requestId: string; occurredAt: string; method: string; route: string; path: string; status: number; durationMs: number; userEmail: string | null; errorCode: string | null }
interface ReqDetail {
  requestId: string; found: boolean;
  entries: { occurredAt: string; method: string; route: string; status: number; durationMs: number; errorCode: string | null }[];
  auditEvents: AuditEvent[];
  auditEventsHidden: boolean;
  troubleshooting: { code?: string; classification: string; retryable: boolean; steps: string[] }[];
}

interface Account { id: string; email: string; displayName: string; status: string; platformRole: string | null; createdAt: string }

export function AdminPage() {
  const { user } = useSession();
  const health = useLoad(() => api<Health>('GET', '/admin/health'), []);
  const [filters, setFilters] = useState({ statusClass: '', route: '', requestId: '' });
  const [applied, setApplied] = useState(filters);
  const reqs = useLoad(() => {
    const q = new URLSearchParams({ limit: '100' });
    if (applied.statusClass) q.set('statusClass', applied.statusClass);
    if (applied.route) q.set('route', applied.route);
    if (applied.requestId) q.set('requestId', applied.requestId);
    return api<{ requests: ReqRow[] }>('GET', `/admin/requests?${q}`);
  }, [applied]);
  const [selected, setSelected] = useState<string | null>(null);

  return (
    <div className="bento">
      <section className="bento-full glass">
        <div className="section-head">
          <h1>Operations</h1>
          <button className="btn btn-ghost" onClick={() => { health.reload(); reqs.reload(); }}>Refresh</button>
        </div>
        {health.loading && !health.data ? <Loading /> : health.error ? <ErrorBox error={health.error} onRetry={health.reload} /> : (
          <>
            <div className="stats">
              {Object.entries(health.data!.totals).map(([k, v]) => <div key={k} className="stat"><span className="stat-v">{v}</span><span className="stat-k">{k}</span></div>)}
              {Object.entries(health.data!.lastHour).map(([k, v]) => <div key={k} className="stat"><span className="stat-v">{v ?? '—'}</span><span className="stat-k">{k} (1h)</span></div>)}
            </div>
            <ul className="subsystems">
              {Object.entries(health.data!.subsystems).map(([k, v]) => (
                <li key={k}><span className={`dot ${v === 'operational' ? 'ok' : v === 'disabled' ? 'off' : 'todo'}`} />{k}: <b>{v.replace('_', ' ')}</b></li>
              ))}
            </ul>
            <p className="muted small">Generated {fmtTime(health.data!.generatedAt)} · uptime {health.data!.uptimeSeconds}s · RSS {health.data!.memoryRssMb} MB</p>
          </>
        )}
      </section>

      <section className="bento-wide glass">
        <h2>Request log</h2>
        <form className="row-form" onSubmit={(e: FormEvent) => { e.preventDefault(); setApplied(filters); }}>
          <label className="field"><span className="field-label">Status</span>
            <select value={filters.statusClass} onChange={(e) => setFilters({ ...filters, statusClass: e.target.value })}>
              <option value="">Any</option><option>2xx</option><option>4xx</option><option>5xx</option>
            </select></label>
          <label className="field"><span className="field-label">Route contains</span><input value={filters.route} onChange={(e) => setFilters({ ...filters, route: e.target.value })} /></label>
          <label className="field"><span className="field-label">Request ID</span><input value={filters.requestId} onChange={(e) => setFilters({ ...filters, requestId: e.target.value })} /></label>
          <button className="btn">Search</button>
        </form>
        {reqs.loading && !reqs.data ? <Loading /> : reqs.error ? <ErrorBox error={reqs.error} /> : reqs.data!.requests.length === 0 ? <Empty title="No matching requests" /> : (
          <table className="table">
            <thead><tr><th scope="col">Time</th><th scope="col">Method</th><th scope="col">Route</th><th scope="col">Status</th><th scope="col">ms</th><th scope="col">User</th><th scope="col">Error</th></tr></thead>
            <tbody>{reqs.data!.requests.map((r) => (
              <tr key={r.requestId + r.occurredAt} className={selected === r.requestId ? 'selected' : ''}>
                <td className="small">{fmtTime(r.occurredAt)}</td><td>{r.method}</td>
                <td><button className="linklike" onClick={() => setSelected(r.requestId)}><code>{r.route}</code></button></td>
                <td><span className={`pill ${r.status >= 500 ? 'bad' : r.status >= 400 ? 'warn' : 'ok'}`}>{r.status}</span></td>
                <td className="small">{r.durationMs}</td><td className="small muted">{r.userEmail ?? '—'}</td><td className="small">{r.errorCode ?? ''}</td>
              </tr>))}
            </tbody>
          </table>
        )}
      </section>
      <section className="bento-side glass">
        <h2>Request detail</h2>
        {selected ? <RequestDetail id={selected} /> : <p className="muted small">Select a request to see its lifecycle, audit events and troubleshooting guidance.</p>}
      </section>
      {user.platformRole === 'platform_admin' && <section className="bento-side glass"><h2>Account access</h2><AccountAccess /></section>}
    </div>
  );
}

function AccountAccess() {
  const [email, setEmail] = useState('');
  const [reason, setReason] = useState('');
  const [account, setAccount] = useState<Account | null>(null);
  const { pending, error, run } = useAction();
  async function find(e: FormEvent) {
    e.preventDefault();
    setAccount(null);
    const r = await run(() => api<{ user: Account }>('POST', '/admin/users/lookup', { email }));
    if (r) setAccount(r.user);
  }
  async function change(e: FormEvent) {
    e.preventDefault();
    const action = account!.status === 'active' ? 'suspend' : 'reinstate';
    if (action === 'suspend' && !confirm(`Suspend ${account!.email}? They are signed out everywhere, cannot sign in, and the pending invitations they sent are withdrawn.`)) return;
    const r = await run(() => api<{ user: Account }>('POST', `/admin/users/${account!.id}/${action}`, { reason }));
    if (r) { setAccount(r.user); setReason(''); }
  }
  return (
    <>
      <form onSubmit={find}>
        <Field label="Account email"><input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
        <button className="btn" disabled={pending}>Find account</button>
      </form>
      {account && (
        <form onSubmit={change}>
          <p>{account.displayName} <span className={`pill ${account.status === 'active' ? 'ok' : 'warn'}`}>{account.status}</span></p>
          {account.platformRole ? <p className="muted small">This account has a platform role, which must be removed first.</p> : (
            <>
              <Field label="Reason (kept in the audit log)"><input required minLength={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
              <button className="btn" disabled={pending}>{account.status === 'active' ? 'Suspend account' : 'Reinstate account'}</button>
            </>
          )}
        </form>
      )}
      <ErrorBox error={error} />
    </>
  );
}

function RequestDetail({ id }: { id: string }) {
  const d = useLoad(() => api<ReqDetail>('GET', `/admin/requests/${encodeURIComponent(id)}`), [id]);
  if (d.loading && !d.data) return <Loading />;
  if (d.error) return <ErrorBox error={d.error} />;
  const x = d.data!;
  if (!x.found) return <p className="muted">No log entry for this request ID.</p>;
  return (
    <div className="small">
      <p><code>{x.requestId}</code></p>
      {x.entries.map((e, i) => (
        <div key={i}>
          <p><b>{e.method} {e.route}</b> → {e.status} in {e.durationMs} ms {e.errorCode && <span className="pill warn">{e.errorCode}</span>}</p>
          {x.troubleshooting[i]?.steps.length > 0 && (
            <>
              <p>Classification: <b>{x.troubleshooting[i].classification}</b> · retryable: {x.troubleshooting[i].retryable ? 'yes' : 'no'}</p>
              <ol>{x.troubleshooting[i].steps.map((s) => <li key={s}>{s}</li>)}</ol>
            </>
          )}
        </div>
      ))}
      <h3>Audit events</h3>
      {x.auditEventsHidden ? <p className="muted">Visible to platform administrators only.</p> : x.auditEvents.length === 0 ? <p className="muted">None recorded for this request.</p> : (
        <ul>{x.auditEvents.map((e) => <li key={e.id}><code>{e.action}</code> · {e.outcome} · {e.actorEmail ?? 'anonymous'}</li>)}</ul>
      )}
    </div>
  );
}
