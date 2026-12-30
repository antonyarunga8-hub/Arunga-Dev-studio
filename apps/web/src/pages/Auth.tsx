import { useState } from 'react';
import type { FormEvent } from 'react';
import { api } from '../api.ts';
import { navigate } from '../router.ts';
import { ErrorBox, Field, useAction } from '../ui.tsx';

export function AuthPage({ onAuthed, initialMode, expired }: { onAuthed: () => Promise<void>; expired?: boolean; initialMode: 'login' | 'register' }) {
  const [mode, setMode] = useState(initialMode);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const { pending, error, run, setError } = useAction();

  async function submit(e: FormEvent) {
    e.preventDefault();
    const ok = await run(() =>
      mode === 'login'
        ? api('POST', '/auth/login', { email, password })
        : api('POST', '/auth/register', { email, password, displayName }),
    );
    if (ok !== undefined) {
      if (location.pathname === '/register' || location.pathname === '/login') navigate('/');
      await onAuthed();
    }
  }

  const switchTo = (m: 'login' | 'register') => { setMode(m); setError(null); };

  return (
    <div className="auth-layout">
      <section className="auth-hero" aria-hidden="true">
        <div className="globe" />
        <div className="hero-copy">
          <p className="eyebrow">Arunga Dev Studio</p>
          <h1>Think. Build.<br />Collaborate. Ship.</h1>
          <p className="muted">An AI-native software engineering workspace. This build delivers the platform foundation: accounts, organizations, roles, projects and audit. The IDE, AI agents and collaboration engine are upcoming phases.</p>
        </div>
      </section>
      <section className="auth-panel glass">
        <h2>{mode === 'login' ? 'Sign in' : 'Create your account'}</h2>
        {expired && <div className="alert alert-info" role="status">Your session has ended. Sign in to continue where you were.</div>}
        <form onSubmit={submit} noValidate={false}>
          {mode === 'register' && (
            <Field label="Display name">
              <input required maxLength={80} value={displayName} onChange={(e) => setDisplayName(e.target.value)} autoComplete="name" />
            </Field>
          )}
          <Field label="Email">
            <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" />
          </Field>
          <Field label="Password" hint={mode === 'register' ? 'At least 12 characters.' : undefined}>
            <input type="password" required minLength={mode === 'register' ? 12 : 1} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete={mode === 'login' ? 'current-password' : 'new-password'} />
          </Field>
          <ErrorBox error={error} />
          <button className="btn btn-primary full" disabled={pending} aria-busy={pending}>
            {pending ? 'Please wait…' : mode === 'login' ? 'Sign in' : 'Create account'}
          </button>
        </form>
        <p className="muted small center">
          {mode === 'login' ? (
            <>New here? <button className="linklike" onClick={() => switchTo('register')}>Create an account</button></>
          ) : (
            <>Already registered? <button className="linklike" onClick={() => switchTo('login')}>Sign in</button></>
          )}
        </p>
      </section>
    </div>
  );
}
