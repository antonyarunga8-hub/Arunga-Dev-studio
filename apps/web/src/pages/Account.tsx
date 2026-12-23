import { useState } from 'react';
import type { FormEvent } from 'react';
import { api } from '../api.ts';
import type { Notification, Settings, User } from '../api.ts';
import { useSession } from '../App.tsx';
import { Empty, ErrorBox, Field, Loading, fmtTime, useAction, useLoad } from '../ui.tsx';

export function SettingsPage() {
  const { user, setUser } = useSession();
  const [displayName, setDisplayName] = useState(user.displayName);
  const [s, setS] = useState<Settings>(user.settings);
  const [qh, setQh] = useState(!!user.settings.quietHours);
  const save = useAction();
  const [saved, setSaved] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setSaved(false);
    const settings = { ...s, quietHours: qh ? (s.quietHours ?? { start: '22:00', end: '07:00', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }) : null };
    const r = await save.run(() => api<{ user: User }>('PATCH', '/users/me', { displayName, settings }));
    if (r) { setUser(r.user); setSaved(true); }
  }
  const tz = s.quietHours?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;

  return (
    <div className="bento">
      <section className="bento-wide glass">
        <h1>Settings</h1>
        <form onSubmit={submit}>
          <Field label="Display name"><input required maxLength={80} value={displayName} onChange={(e) => setDisplayName(e.target.value)} /></Field>
          <fieldset>
            <legend>Accessibility & feedback</legend>
            <label className="toggle"><input type="checkbox" checked={s.reducedMotion} onChange={(e) => setS({ ...s, reducedMotion: e.target.checked })} /> Reduce motion</label>
            <label className="toggle"><input type="checkbox" checked={s.soundEnabled} onChange={(e) => setS({ ...s, soundEnabled: e.target.checked })} /> Sound feedback (off by default)</label>
            <label className="toggle"><input type="checkbox" checked={s.hapticsEnabled} onChange={(e) => setS({ ...s, hapticsEnabled: e.target.checked })} /> Haptics on mobile (off by default)</label>
            <Field label="Editor font size"><input type="number" min={10} max={32} value={s.editorFontSize} onChange={(e) => setS({ ...s, editorFontSize: Number(e.target.value) })} /></Field>
          </fieldset>
          <fieldset>
            <legend>Quiet hours</legend>
            <label className="toggle"><input type="checkbox" checked={qh} onChange={(e) => setQh(e.target.checked)} /> Mute notifications, sound and haptics during quiet hours</label>
            {qh && (
              <div className="row-form">
                <Field label="Start"><input type="time" value={s.quietHours?.start ?? '22:00'} onChange={(e) => setS({ ...s, quietHours: { start: e.target.value, end: s.quietHours?.end ?? '07:00', timezone: tz } })} /></Field>
                <Field label="End"><input type="time" value={s.quietHours?.end ?? '07:00'} onChange={(e) => setS({ ...s, quietHours: { start: s.quietHours?.start ?? '22:00', end: e.target.value, timezone: tz } })} /></Field>
                <span className="muted small">Time zone: {tz}</span>
              </div>
            )}
          </fieldset>
          <ErrorBox error={save.error} />
          {saved && <div className="alert alert-ok" role="status">Saved.</div>}
          <button className="btn btn-primary" disabled={save.pending}>{save.pending ? 'Saving…' : 'Save settings'}</button>
        </form>
      </section>
      <section className="bento-side glass">
        <h2>Password</h2>
        <PasswordForm />
      </section>
      <section className="bento-full glass">
        <h2>Signed-in devices</h2>
        <Sessions />
      </section>
    </div>
  );
}

function PasswordForm() {
  const [currentPassword, setCur] = useState('');
  const [newPassword, setNew] = useState('');
  const [done, setDone] = useState(false);
  const { pending, error, run } = useAction();
  async function submit(e: FormEvent) {
    e.preventDefault();
    setDone(false);
    const r = await run(() => api('POST', '/auth/password', { currentPassword, newPassword }).then(() => true));
    if (r) { setDone(true); setCur(''); setNew(''); }
  }
  return (
    <form onSubmit={submit}>
      <Field label="Current password"><input type="password" required value={currentPassword} onChange={(e) => setCur(e.target.value)} autoComplete="current-password" /></Field>
      <Field label="New password" hint="At least 12 characters. Other devices will be signed out."><input type="password" required minLength={12} value={newPassword} onChange={(e) => setNew(e.target.value)} autoComplete="new-password" /></Field>
      <ErrorBox error={error} />
      {done && <div className="alert alert-ok" role="status">Password changed; other sessions revoked.</div>}
      <button className="btn full" disabled={pending}>Change password</button>
    </form>
  );
}

function Sessions() {
  const list = useLoad(() => api<{ sessions: { id: string; userAgent: string; ip: string; lastSeenAt: string; createdAt: string; current: boolean }[] }>('GET', '/auth/sessions'), []);
  const { error, run } = useAction();
  if (list.loading && !list.data) return <Loading />;
  if (list.error) return <ErrorBox error={list.error} onRetry={list.reload} />;
  return (
    <>
      <table className="table">
        <thead><tr><th scope="col">Device</th><th scope="col">IP</th><th scope="col">Last seen</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
        <tbody>{list.data!.sessions.map((x) => (
          <tr key={x.id}>
            <td className="small">{x.userAgent || 'Unknown client'}{x.current && <span className="pill ok"> this device</span>}</td>
            <td className="small muted">{x.ip}</td>
            <td className="small">{fmtTime(x.lastSeenAt)}</td>
            <td>{!x.current && <button className="btn btn-ghost btn-sm" onClick={async () => { await run(() => api('DELETE', `/auth/sessions/${x.id}`)); list.reload(); }}>Revoke</button>}</td>
          </tr>))}
        </tbody>
      </table>
      <ErrorBox error={error} />
    </>
  );
}

export function NotificationsPage() {
  const list = useLoad(() => api<{ notifications: Notification[]; unreadCount: number }>('GET', '/notifications?limit=100'), []);
  if (list.loading && !list.data) return <Loading />;
  if (list.error) return <ErrorBox error={list.error} onRetry={list.reload} />;
  const { notifications, unreadCount } = list.data!;
  return (
    <section className="panel glass">
      <div className="section-head">
        <h1>Notifications</h1>
        {unreadCount > 0 && <button className="btn btn-ghost" onClick={async () => { await api('POST', '/notifications/read-all').catch(() => undefined); list.reload(); }}>Mark all read</button>}
      </div>
      {notifications.length === 0 ? <Empty title="You're all caught up" /> : (
        <ul className="notif-list">
          {notifications.map((n) => (
            <li key={n.id} className={n.readAt ? 'read' : 'unread'}>
              <div><strong>{n.title}</strong>{n.body && <div className="muted small">{n.body}</div>}</div>
              <div className="small muted">{fmtTime(n.createdAt)}</div>
              {!n.readAt && <button className="btn btn-ghost btn-sm" onClick={async () => { await api('POST', `/notifications/${n.id}/read`).catch(() => undefined); list.reload(); }}>Mark read</button>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
