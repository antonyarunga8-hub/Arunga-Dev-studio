import { createContext, useContext, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { api, ApiError, setCsrf, setSessionLostHandler, signOut } from './api.ts';
import type { Org, User } from './api.ts';
import { linkProps, match, navigate, useLocation } from './router.ts';
import { ErrorBox, Loading, useAction } from './ui.tsx';
import { AuthPage } from './pages/Auth.tsx';
import { Dashboard, OrgMembersPage, OrgAuditPage, ProjectPage, AcceptInvitePage } from './pages/Workspace.tsx';
import { SettingsPage, NotificationsPage } from './pages/Account.tsx';
import { AdminPage } from './pages/Admin.tsx';

interface Session {
  user: User;
  orgs: Org[];
  refresh: () => Promise<void>;
  setUser: (u: User) => void;
  signOut: () => Promise<void>;
}
const SessionCtx = createContext<Session | null>(null);
export function useSession(): Session {
  const s = useContext(SessionCtx);
  if (!s) throw new Error('useSession outside provider');
  return s;
}

export function App() {
  const loc = useLocation();
  const [state, setState] = useState<{ status: 'loading' | 'anon' | 'authed' | 'error'; user?: User; orgs?: Org[]; error?: string; expired?: boolean }>({ status: 'loading' });

  async function refresh() {
    try {
      const s = await api<{ user: User; csrfToken: string }>('GET', '/auth/session');
      setCsrf(s.csrfToken);
      const me = await api<{ organizations: Org[] }>('GET', '/organizations');
      setState({ status: 'authed', user: s.user, orgs: me.organizations });
    } catch (e) {
      setCsrf(null);
      if (e instanceof ApiError && e.status === 401) setState({ status: 'anon' });
      else setState({ status: 'error', error: e instanceof Error ? e.message : String(e) });
    }
  }
  useEffect(() => {
    setSessionLostHandler(() => {
      setCsrf(null);
      setState((s) => (s.status === 'authed' ? { status: 'anon', expired: true } : s));
    });
    void refresh();
  }, []);

  useEffect(() => {
    const reduced = state.user?.settings.reducedMotion;
    document.documentElement.dataset.reducedMotion = reduced ? 'true' : 'false';
  }, [state.user?.settings.reducedMotion]);

  if (state.status === 'loading') return <div className="center-screen"><Loading label="Starting Arunga Dev Studio" /></div>;
  if (state.status === 'error') {
    return (
      <div className="center-screen">
        <div className="alert alert-error" role="alert"><strong>Could not reach the API.</strong><div className="small">{state.error}</div>
          <button className="btn" onClick={() => { setState({ status: 'loading' }); void refresh(); }}>Retry</button></div>
      </div>
    );
  }
  if (state.status === 'anon') return <AuthPage expired={state.expired} onAuthed={refresh} initialMode={loc.path === '/register' ? 'register' : 'login'} />;

  const session: Session = {
    user: state.user!,
    orgs: state.orgs!,
    refresh,
    setUser: (u) => setState((s) => ({ ...s, user: u })),
    signOut: async () => {
      await signOut();
      setCsrf(null);
      navigate('/');
      setState({ status: 'anon' });
    },
  };

  return (
    <SessionCtx.Provider value={session}>
      <Shell>{route(loc.path)}</Shell>
    </SessionCtx.Provider>
  );
}

function route(path: string): ReactNode {
  let m: Record<string, string> | null;
  if ((m = match('/orgs/:orgId', path))) return <Dashboard orgId={m.orgId} />;
  if ((m = match('/orgs/:orgId/members', path))) return <OrgMembersPage key={m.orgId} orgId={m.orgId} />;
  if ((m = match('/orgs/:orgId/audit', path))) return <OrgAuditPage key={m.orgId} orgId={m.orgId} />;
  if ((m = match('/projects/:projectId', path))) return <ProjectPage key={m.projectId} projectId={m.projectId} />;
  if (match('/invite', path)) return <AcceptInvitePage />;
  if (match('/settings', path)) return <SettingsPage />;
  if (match('/notifications', path)) return <NotificationsPage />;
  if (match('/admin', path)) return <AdminPage />;
  return <Dashboard />;
}

function Shell({ children }: { children: ReactNode }) {
  const { user, orgs, signOut } = useSession();
  const loc = useLocation();
  const [unread, setUnread] = useState(0);
  const leaving = useAction();
  const leave = () => void leaving.run(signOut);
  useEffect(() => {
    api<{ unreadCount: number }>('GET', '/notifications?limit=1').then((r) => setUnread(r.unreadCount), () => undefined);
  }, [loc.path]);
  const active = (p: string) => (loc.path === p || loc.path.startsWith(p + '/') ? 'page' : undefined);
  return (
    <div className="shell">
      <a className="skip-link" href="#main">Skip to content</a>
      <header className="topbar">
        <a className="brand" {...linkProps('/')}>
          <img src="/icon-192.png" alt="" width="28" height="28" />
          <span>Arunga <b>Dev Studio</b></span>
        </a>
        <nav aria-label="Account" className="topnav">
          <a {...linkProps('/notifications')} aria-current={active('/notifications')}>
            Notifications{unread > 0 && <span className="badge" aria-label={`${unread} unread`}>{unread}</span>}
          </a>
          <a {...linkProps('/settings')} aria-current={active('/settings')}>Settings</a>
          {user.platformRole && <a {...linkProps('/admin')} aria-current={active('/admin')}>Admin</a>}
          <button className="btn btn-ghost" onClick={leave} disabled={leaving.pending}>Sign out</button>
        </nav>
      </header>
      <aside className="sidebar" aria-label="Organizations">
        <div className="sidebar-title">Organizations</div>
        <ul>
          {orgs.map((o) => (
            <li key={o.id}>
              <a {...linkProps(`/orgs/${o.id}`)} aria-current={active(`/orgs/${o.id}`)}>
                <span className="org-dot" aria-hidden="true">{o.name.slice(0, 1).toUpperCase()}</span>
                <span className="grow">{o.name}</span>
                <span className="role-tag">{o.myRole}</span>
              </a>
            </li>
          ))}
        </ul>
        <a className="btn btn-ghost full" {...linkProps('/')}>+ New organization</a>
        <div className="sidebar-foot muted small">Signed in as {user.displayName}</div>
      </aside>
      <main id="main" className="main" tabIndex={-1}>
        {leaving.error && <><p role="alert"><strong>You are still signed in.</strong> Signing out failed; try again before you leave this computer.</p><ErrorBox error={leaving.error} onRetry={leave} /></>}
        {children}
      </main>
    </div>
  );
}
