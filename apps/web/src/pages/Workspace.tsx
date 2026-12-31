import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { ORG_ROLES, PROJECT_ROLES } from '@arunga/permissions';
import { api, ApiError, create } from '../api.ts';
import type { AuditEvent, Invitation, Member, Org, Project } from '../api.ts';
import { useSession } from '../App.tsx';
import { linkProps, navigate } from '../router.ts';
import { Empty, ErrorBox, Field, Loading, fmtTime, useAction, useLoad } from '../ui.tsx';

// ---------------------------------------------------------------- Dashboard

export function Dashboard({ orgId }: { orgId?: string }) {
  const { orgs } = useSession();
  const current = orgId ?? orgs[0]?.id;
  useEffect(() => {
    if (!orgId && current) navigate(`/orgs/${current}`);
  }, [orgId, current]);
  if (!current) return <CreateOrgPanel first />;
  if (!orgId) return null;
  return <OrgHome key={orgId} orgId={orgId} />;
}

function CreateOrgPanel({ first = false }: { first?: boolean }) {
  const { refresh } = useSession();
  const [name, setName] = useState('');
  const { pending, error, run } = useAction();
  async function submit(e: FormEvent) {
    e.preventDefault();
    const r = await run(() => create<{ organization: Org }>('/organizations', { name }));
    if (r) {
      await refresh();
      navigate(`/orgs/${r.organization.id}`);
    }
  }
  return (
    <section className="panel glass narrow">
      <p className="eyebrow">{first ? 'Welcome' : 'Organizations'}</p>
      <h1>{first ? 'Create your first organization' : 'New organization'}</h1>
      <p className="muted">Organizations own projects, members, roles and the audit trail. You become its owner.</p>
      <form onSubmit={submit} className="row-form">
        <Field label="Organization name"><input required minLength={2} maxLength={80} value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <button className="btn btn-primary" disabled={pending}>{pending ? 'Creating…' : 'Create organization'}</button>
      </form>
      <ErrorBox error={error} />
    </section>
  );
}

function OrgHome({ orgId }: { orgId: string }) {
  const [showArchived, setShowArchived] = useState(false);
  const org = useLoad(() => api<{ organization: Org; permissions: string[] }>('GET', `/organizations/${orgId}`), [orgId]);
  const projects = useLoad(() => api<{ projects: Project[] }>('GET', `/projects?orgId=${orgId}&status=${showArchived ? 'archived' : 'active'}`), [orgId, showArchived]);
  const perms = new Set(org.data?.permissions ?? []);

  if (org.loading && !org.data) return <Loading />;
  if (org.error) return <ErrorBox error={org.error} onRetry={org.reload} />;
  const o = org.data!.organization;

  return (
    <div className="bento">
      <section className="bento-hero glass">
        <p className="eyebrow">Organization · {o.myRole}</p>
        <h1>{o.name}</h1>
        <div className="actions">
          <a className="btn" {...linkProps(`/orgs/${orgId}/members`)}>Members & invitations</a>
          {perms.has('audit.read') && <a className="btn" {...linkProps(`/orgs/${orgId}/audit`)}>Audit log</a>}
        </div>
      </section>

      {perms.has('project.create') && <NewProject orgId={orgId} onCreated={(p) => navigate(`/projects/${p.id}`)} />}

      <section className="bento-wide glass">
        <div className="section-head">
          <h2>{showArchived ? 'Archived projects' : 'Projects'}</h2>
          <label className="toggle"><input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} /> Show archived</label>
        </div>
        {projects.loading && !projects.data ? <Loading /> : projects.error ? <ErrorBox error={projects.error} onRetry={projects.reload} /> :
          projects.data!.projects.length === 0 ? (
            <Empty title={showArchived ? 'No archived projects' : 'No projects yet'}>
              <p className="muted small">{perms.has('project.create') ? 'Create one to get started.' : 'Ask a project owner to add you to a project.'}</p>
            </Empty>
          ) : (
            <ul className="project-list">
              {projects.data!.projects.map((p) => (
                <li key={p.id}>
                  <a {...linkProps(`/projects/${p.id}`)}>
                    <span className="project-name">{p.name}</span>
                    <span className="muted small">{p.description || 'No description'}</span>
                    <span className="meta small">{p.myRole ?? 'org ' + o.myRole} · updated {fmtTime(p.updatedAt)}</span>
                  </a>
                </li>
              ))}
            </ul>
          )}
      </section>
      <section className="bento-side glass">
        <h2>Roadmap status</h2>
        <p className="muted small">Shown honestly from the implementation register.</p>
        <ul className="status-list small">
          <li><span className="dot ok" />Accounts, orgs, roles, projects, audit</li>
          <li><span className="dot todo" />Browser IDE & workspaces (Phase 2)</li>
          <li><span className="dot todo" />AI agents & Master Prompt (Phase 3)</li>
          <li><span className="dot todo" />Execution & preview (Phase 4)</li>
          <li><span className="dot todo" />GitHub, collaboration, mobile…</li>
        </ul>
      </section>
      <CreateOrgPanel />
    </div>
  );
}

function NewProject({ orgId, onCreated }: { orgId: string; onCreated: (p: Project) => void }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const { pending, error, run } = useAction();
  async function submit(e: FormEvent) {
    e.preventDefault();
    const r = await run(() => create<{ project: Project }>('/projects', { orgId, name, description }));
    if (r) onCreated(r.project);
  }
  return (
    <section className="bento-side glass">
      <h2>New project</h2>
      <form onSubmit={submit}>
        <Field label="Name"><input required minLength={2} maxLength={100} value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <Field label="Description"><textarea maxLength={2000} rows={3} value={description} onChange={(e) => setDescription(e.target.value)} /></Field>
        <ErrorBox error={error} />
        <button className="btn btn-primary full" disabled={pending}>{pending ? 'Creating…' : 'Create project'}</button>
      </form>
    </section>
  );
}

// ---------------------------------------------------------------- Project

export function ProjectPage({ projectId }: { projectId: string }) {
  const proj = useLoad(() => api<{ project: Project; permissions: string[]; orgRole: string | null }>('GET', `/projects/${projectId}`), [projectId]);
  const members = useLoad(() => api<{ members: Member[] }>('GET', `/projects/${projectId}/members`), [projectId]);
  const [editing, setEditing] = useState(false);
  const act = useAction();

  if (proj.loading && !proj.data) return <Loading />;
  if (proj.error) return <ErrorBox error={proj.error} onRetry={proj.reload} />;
  const { project: p, permissions } = proj.data!;
  const perms = new Set(permissions);
  const archived = p.status === 'archived';

  async function toggleArchive() {
    if (!archived && !confirm(`Archive “${p.name}”? It becomes read-only until restored.`)) return;
    const r = await act.run(() => api('POST', `/projects/${projectId}/${archived ? 'unarchive' : 'archive'}`));
    if (r) proj.reload();
  }

  return (
    <div className="bento">
      <section className="bento-hero glass">
        <p className="eyebrow"><a {...linkProps(`/orgs/${p.orgId}`)}>← Organization</a> · {p.myRole ?? proj.data!.orgRole}</p>
        <h1>{p.name} {archived && <span className="pill warn">Archived</span>}</h1>
        {editing ? (
          <EditProject project={p} onDone={() => { setEditing(false); proj.reload(); }} />
        ) : (
          <>
            <p className="muted">{p.description || 'No description yet.'}</p>
            <div className="actions">
              {perms.has('project.update') && !archived && <button className="btn" onClick={() => setEditing(true)}>Edit details</button>}
              {perms.has('project.archive') && <button className="btn btn-ghost" onClick={toggleArchive} disabled={act.pending}>{archived ? 'Restore project' : 'Archive project'}</button>}
            </div>
          </>
        )}
        <ErrorBox error={act.error} />
      </section>

      <section className="bento-side glass">
        <h2>Your permissions</h2>
        <p className="muted small">Enforced by the server on every request.</p>
        <ul className="perm-list">{[...perms].sort().map((x) => <li key={x}><code>{x}</code></li>)}</ul>
      </section>

      <section className="bento-wide glass">
        <h2>Members</h2>
        {members.loading && !members.data ? <Loading /> : members.error ? <ErrorBox error={members.error} onRetry={members.reload} /> : (
          <MemberTable
            members={members.data!.members}
            roles={PROJECT_ROLES}
            canManage={perms.has('project.member.manage')}
            onRole={(uid, role) => api('PATCH', `/projects/${projectId}/members/${uid}`, { role })}
            onRemove={(uid) => api('DELETE', `/projects/${projectId}/members/${uid}`)}
            onChanged={members.reload}
          />
        )}
        {perms.has('project.member.manage') && <AddProjectMember orgId={p.orgId} projectId={projectId} existing={members.data?.members ?? []} onAdded={members.reload} />}
      </section>

      <section className="bento-side glass">
        <h2>Workspace</h2>
        <Empty title="IDE not available yet">
          <p className="muted small">File editing, terminal and AI runs arrive in Phases 2–4. Nothing here is simulated.</p>
        </Empty>
      </section>
    </div>
  );
}

function EditProject({ project, onDone }: { project: Project; onDone: () => void }) {
  const [name, setName] = useState(project.name);
  const [description, setDescription] = useState(project.description);
  const { pending, error, run } = useAction();
  async function submit(e: FormEvent) {
    e.preventDefault();
    const r = await run(() => api('PATCH', `/projects/${project.id}`, { name, description, version: project.version }));
    if (r) onDone();
  }
  return (
    <form onSubmit={submit}>
      <Field label="Name"><input required minLength={2} maxLength={100} value={name} onChange={(e) => setName(e.target.value)} /></Field>
      <Field label="Description"><textarea rows={3} maxLength={2000} value={description} onChange={(e) => setDescription(e.target.value)} /></Field>
      <ErrorBox error={error} />
      <div className="actions">
        <button className="btn btn-primary" disabled={pending}>Save</button>
        <button type="button" className="btn btn-ghost" onClick={onDone}>Cancel</button>
      </div>
    </form>
  );
}

function AddProjectMember({ orgId, projectId, existing, onAdded }: { orgId: string; projectId: string; existing: Member[]; onAdded: () => void }) {
  const orgMembers = useLoad(() => api<{ members: Member[] }>('GET', `/organizations/${orgId}/members`), [orgId]);
  const [userId, setUserId] = useState('');
  const [role, setRole] = useState('developer');
  const { pending, error, run } = useAction();
  const candidates = (orgMembers.data?.members ?? []).filter((m) => !existing.some((e) => e.userId === m.userId));
  async function submit(e: FormEvent) {
    e.preventDefault();
    const r = await run(() => api('POST', `/projects/${projectId}/members`, { userId, role }));
    if (r !== undefined) { setUserId(''); onAdded(); }
  }
  if (orgMembers.error) return <ErrorBox error={orgMembers.error} />;
  return (
    <form onSubmit={submit} className="row-form">
      <Field label="Add organization member">
        <select required value={userId} onChange={(e) => setUserId(e.target.value)} disabled={!candidates.length}>
          <option value="">{candidates.length ? 'Choose a member…' : 'Everyone in the org is already here'}</option>
          {candidates.map((m) => <option key={m.userId} value={m.userId}>{m.displayName} ({m.email})</option>)}
        </select>
      </Field>
      <Field label="Role">
        <select value={role} onChange={(e) => setRole(e.target.value)}>{PROJECT_ROLES.map((r) => <option key={r}>{r}</option>)}</select>
      </Field>
      <button className="btn" disabled={pending || !userId}>Add</button>
      <ErrorBox error={error} />
    </form>
  );
}

function MemberTable({ members, roles, canManage, onTakeOver, onRole, onRemove, onChanged }: {
  members: Member[]; roles: readonly string[]; canManage: boolean;
  onRole: (userId: string, role: string) => Promise<unknown>; onRemove: (userId: string) => Promise<unknown>; onChanged: () => void;
  /** Removes the member and makes the caller owner of the projects only the member owned. */
  onTakeOver?: (userId: string) => Promise<unknown>;
}) {
  const { user } = useSession();
  const { pending, error, run } = useAction();
  async function remove(m: Member) {
    if (!confirm(`Remove ${m.displayName}?`)) return;
    await run(async () => {
      try {
        await onRemove(m.userId);
      } catch (e) {
        const d = e instanceof ApiError ? (e.details as { reason?: string; projects?: { name: string }[] } | undefined) : undefined;
        if (d?.reason !== 'sole_project_owner' || !onTakeOver || m.userId === user.id) throw e;
        const names = (d.projects ?? []).map((p) => p.name).join(', ');
        if (!confirm(`${m.displayName} is the only owner of: ${names}.\n\nBecome the owner yourself and remove them?`)) throw e;
        await onTakeOver(m.userId);
      }
    });
    onChanged();
  }
  if (!members.length) return <Empty title="No members" />;
  return (
    <>
      <table className="table">
        <thead><tr><th scope="col">Name</th><th scope="col">Email</th><th scope="col">Role</th>{canManage && <th scope="col"><span className="sr-only">Actions</span></th>}</tr></thead>
        <tbody>
          {members.map((m) => (
            <tr key={m.userId}>
              <td>{m.displayName}{m.userId === user.id && <span className="muted small"> (you)</span>}</td>
              <td className="muted">{m.email}</td>
              <td>
                {canManage ? (
                  <select aria-label={`Role for ${m.displayName}`} value={m.role} disabled={pending}
                    onChange={async (e) => { const r = await run(() => onRole(m.userId, e.target.value)); if (r !== undefined) onChanged(); else onChanged(); }}>
                    {roles.map((r) => <option key={r}>{r}</option>)}
                  </select>
                ) : <span className="pill">{m.role}</span>}
              </td>
              {canManage && (
                <td><button className="btn btn-ghost btn-sm" disabled={pending}
                  onClick={() => void remove(m)}>Remove</button></td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
      <ErrorBox error={error} />
    </>
  );
}

// ---------------------------------------------------------------- Org members & invitations

export function OrgMembersPage({ orgId }: { orgId: string }) {
  const org = useLoad(() => api<{ organization: Org; permissions: string[] }>('GET', `/organizations/${orgId}`), [orgId]);
  const members = useLoad(() => api<{ members: Member[] }>('GET', `/organizations/${orgId}/members`), [orgId]);
  const perms = new Set(org.data?.permissions ?? []);
  const invites = useLoad(
    () => (perms.has('org.invite') ? api<{ invitations: Invitation[] }>('GET', `/organizations/${orgId}/invitations`) : Promise.resolve({ invitations: [] })),
    [orgId, perms.has('org.invite')],
  );
  if (org.loading && !org.data) return <Loading />;
  if (org.error) return <ErrorBox error={org.error} onRetry={org.reload} />;
  return (
    <div className="bento">
      <section className="bento-hero glass">
        <p className="eyebrow"><a {...linkProps(`/orgs/${orgId}`)}>← {org.data!.organization.name}</a></p>
        <h1>Members & invitations</h1>
      </section>
      <section className="bento-wide glass">
        <h2>Members</h2>
        {members.loading && !members.data ? <Loading /> : members.error ? <ErrorBox error={members.error} /> : (
          <MemberTable members={members.data!.members} roles={ORG_ROLES} canManage={perms.has('org.member.manage')}
            onRole={(uid, role) => api('PATCH', `/organizations/${orgId}/members/${uid}`, { role })}
            onRemove={(uid) => api('DELETE', `/organizations/${orgId}/members/${uid}`)}
            onTakeOver={org.data!.organization.myRole === 'owner' ? (uid) => api('DELETE', `/organizations/${orgId}/members/${uid}?transferProjects=true`) : undefined}
            onChanged={members.reload} />
        )}
      </section>
      {perms.has('org.invite') && (
        <section className="bento-side glass">
          <h2>Invite</h2>
          <InviteForm orgId={orgId} onInvited={invites.reload} />
        </section>
      )}
      {perms.has('org.invite') && (
        <section className="bento-wide glass">
          <h2>Invitations</h2>
          {invites.loading && !invites.data ? <Loading /> : invites.error ? <ErrorBox error={invites.error} /> :
            invites.data!.invitations.length === 0 ? <Empty title="No invitations sent" /> : (
              <table className="table">
                <thead><tr><th scope="col">Email</th><th scope="col">Role</th><th scope="col">Status</th><th scope="col">Expires</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
                <tbody>{invites.data!.invitations.map((i) => (
                  <tr key={i.id}>
                    <td>{i.email}</td><td>{i.orgRole}{i.projectRole ? ` + project ${i.projectRole}` : ''}</td>
                    <td><span className={`pill ${i.status === 'accepted' ? 'ok' : i.status === 'pending' ? '' : 'warn'}`}>{i.status}</span></td>
                    <td className="muted small">{fmtTime(i.expiresAt)}</td>
                    <td>{i.status === 'pending' && <button className="btn btn-ghost btn-sm" onClick={async () => { await api('POST', `/organizations/${orgId}/invitations/${i.id}/revoke`).catch(() => undefined); invites.reload(); }}>Revoke</button>}</td>
                  </tr>))}
                </tbody>
              </table>
            )}
        </section>
      )}
    </div>
  );
}

function InviteForm({ orgId, onInvited }: { orgId: string; onInvited: () => void }) {
  const [email, setEmail] = useState('');
  const [orgRole, setOrgRole] = useState('member');
  const [link, setLink] = useState<string | null>(null);
  const [linkLost, setLinkLost] = useState(false);
  const { pending, error, run } = useAction();
  async function submit(e: FormEvent) {
    e.preventDefault();
    setLink(null);
    setLinkLost(false);
    const r = await run(() => create<{ acceptToken?: string }>(`/organizations/${orgId}/invitations`, { email, orgRole }));
    if (r) {
      // Missing when an earlier attempt had succeeded unnoticed: the token is never stored, so it cannot be shown again.
      if (r.acceptToken) setLink(`${location.origin}/invite?token=${encodeURIComponent(r.acceptToken)}`);
      else setLinkLost(true);
      setEmail('');
      onInvited();
    }
  }
  return (
    <form onSubmit={submit}>
      <Field label="Email"><input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
      <Field label="Organization role">
        <select value={orgRole} onChange={(e) => setOrgRole(e.target.value)}>{['member', 'viewer', 'billing', 'admin'].map((r) => <option key={r}>{r}</option>)}</select>
      </Field>
      <ErrorBox error={error} />
      <button className="btn btn-primary full" disabled={pending}>Create invitation</button>
      {linkLost && (
        <div className="alert alert-info" role="status">
          <strong>This invitation was already created</strong> by an earlier attempt whose answer was lost, and its one-time link cannot be shown again. Revoke it and invite the person again to get a new link.
        </div>
      )}
      {link && (
        <div className="alert alert-info" role="status">
          <strong>No email provider is configured.</strong> Share this one-time link with the invitee yourself. It is shown only once.
          <input readOnly value={link} onFocus={(e) => e.currentTarget.select()} aria-label="Invitation link" />
        </div>
      )}
    </form>
  );
}

export function AcceptInvitePage() {
  const { refresh } = useSession();
  const token = new URLSearchParams(location.search).get('token') ?? '';
  const { pending, error, run } = useAction();
  async function accept() {
    const r = await run(() => api<{ orgId: string; projectId: string | null }>('POST', '/invitations/accept', { token }));
    if (r) {
      await refresh();
      navigate(r.projectId ? `/projects/${r.projectId}` : `/orgs/${r.orgId}`);
    }
  }
  return (
    <section className="panel glass narrow">
      <h1>Accept invitation</h1>
      {!token ? <p className="muted">This link has no invitation token.</p> : (
        <>
          <p className="muted">You must be signed in with the email address the invitation was sent to.</p>
          <ErrorBox error={error} />
          <button className="btn btn-primary" onClick={accept} disabled={pending}>{pending ? 'Accepting…' : 'Accept invitation'}</button>
        </>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- Audit

export function OrgAuditPage({ orgId }: { orgId: string }) {
  const [outcome, setOutcome] = useState('');
  const events = useLoad(() => api<{ events: AuditEvent[] }>('GET', `/organizations/${orgId}/audit?limit=200${outcome ? `&outcome=${outcome}` : ''}`), [orgId, outcome]);
  return (
    <div className="bento">
      <section className="bento-hero glass">
        <p className="eyebrow"><a {...linkProps(`/orgs/${orgId}`)}>← Organization</a></p>
        <h1>Audit log</h1>
        <label className="field inline"><span className="field-label">Outcome</span>
          <select value={outcome} onChange={(e) => setOutcome(e.target.value)}>
            <option value="">All</option><option value="success">Success</option><option value="denied">Denied</option><option value="failure">Failure</option>
          </select>
        </label>
      </section>
      <section className="bento-full glass">
        {events.loading && !events.data ? <Loading /> : events.error ? <ErrorBox error={events.error} onRetry={events.reload} /> :
          events.data!.events.length === 0 ? <Empty title="No events match" /> : (
            <table className="table">
              <thead><tr><th scope="col">Time</th><th scope="col">Actor</th><th scope="col">Action</th><th scope="col">Outcome</th><th scope="col">Target</th><th scope="col">Request</th></tr></thead>
              <tbody>{events.data!.events.map((e) => (
                <tr key={e.id}>
                  <td className="small">{fmtTime(e.occurredAt)}</td>
                  <td className="small">{e.actorEmail ?? '—'}</td>
                  <td><code>{e.action}</code></td>
                  <td><span className={`pill ${e.outcome === 'success' ? 'ok' : 'warn'}`}>{e.outcome}</span></td>
                  <td className="small muted">{e.targetType ?? ''}</td>
                  <td className="small"><code>{e.requestId?.slice(0, 8)}</code></td>
                </tr>))}
              </tbody>
            </table>
          )}
      </section>
    </div>
  );
}
