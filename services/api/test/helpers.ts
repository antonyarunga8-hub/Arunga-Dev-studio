// Test helpers. Every test app uses a real (in-memory) SQLite database and the
// real middleware stack — no mocked services.
import request from 'supertest';
import type { Agent } from 'supertest';
import { loadConfig } from '../src/config.ts';
import type { Config } from '../src/config.ts';
import { openDatabase } from '../src/db/database.ts';
import { createApp } from '../src/app.ts';

export function makeApp(overrides: Partial<Config> = {}) {
  const db = openDatabase(':memory:');
  const config = loadConfig({
    env: 'test',
    logLevel: 'silent',
    rateLimits: { authPerMinute: 1000, generalPerMinute: 10000 },
    platformAdminEmails: ['admin@arunga.test'],
    ...overrides,
  });
  const { app } = createApp(db, config);
  return { app, db, config };
}

export interface TestUser {
  agent: Agent;
  csrf: string;
  id: string;
  email: string;
}

let n = 0;
export async function signUp(app: Parameters<typeof request.agent>[0], email?: string, displayName = 'Tester'): Promise<TestUser> {
  const agent = request.agent(app);
  const e = email ?? `user${++n}-${Date.now()}@arunga.test`;
  const res = await agent.post('/api/v1/auth/register').send({ email: e, password: 'correct-horse-battery-staple', displayName });
  if (res.status !== 201) throw new Error(`register failed ${res.status} ${JSON.stringify(res.body)}`);
  return { agent, csrf: res.body.csrfToken, id: res.body.user.id, email: e };
}

export async function createOrg(u: TestUser, name = 'Acme Labs') {
  const res = await u.agent.post('/api/v1/organizations').set('x-csrf-token', u.csrf).send({ name });
  if (res.status !== 201) throw new Error(`org failed ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.organization as { id: string; slug: string; version: number };
}

export async function createProject(u: TestUser, orgId: string, name = 'Core Platform') {
  const res = await u.agent.post('/api/v1/projects').set('x-csrf-token', u.csrf).send({ orgId, name });
  if (res.status !== 201) throw new Error(`project failed ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.project as { id: string; version: number; slug: string };
}

/** Invite + accept, returning the new member. */
export async function addOrgMember(app: Parameters<typeof request.agent>[0], owner: TestUser, orgId: string, orgRole = 'member', project?: { id: string; role: string }) {
  const member = await signUp(app);
  const inv = await owner.agent
    .post(`/api/v1/organizations/${orgId}/invitations`)
    .set('x-csrf-token', owner.csrf)
    .send({ email: member.email, orgRole, ...(project ? { projectId: project.id, projectRole: project.role } : {}) });
  if (inv.status !== 201) throw new Error(`invite failed ${inv.status} ${JSON.stringify(inv.body)}`);
  const acc = await member.agent.post('/api/v1/invitations/accept').set('x-csrf-token', member.csrf).send({ token: inv.body.acceptToken });
  if (acc.status !== 200) throw new Error(`accept failed ${acc.status} ${JSON.stringify(acc.body)}`);
  return member;
}
