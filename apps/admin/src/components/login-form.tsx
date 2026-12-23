'use client';
import { useSend } from './client.ts';
import { FormError } from './widgets.tsx';

export function LoginForm() {
  const { send, busy, error } = useSend();
  return (
    // method="post" matters only if the script has not loaded yet: the password must never land in the address bar.
    <form
      method="post"
      className="stack"
      onSubmit={async (e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        // A full page load, so nothing rendered for an earlier user is left in memory.
        if (await send('POST', '/api/admin/login', { email: f.get('email'), password: f.get('password') })) window.location.assign('/');
      }}
    >
      <label className="field">
        <span>Email</span>
        <input name="email" type="email" autoComplete="username" required />
      </label>
      <label className="field">
        <span>Password</span>
        <input name="password" type="password" autoComplete="current-password" required />
      </label>
      <FormError error={error} />
      <button type="submit" className="primary" disabled={busy}>
        {busy ? 'Signing in…' : 'Sign in'}
      </button>
    </form>
  );
}
