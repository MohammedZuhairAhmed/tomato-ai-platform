import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { LoginForm } from '@/components/login-form.tsx';
import { Logo } from '@/components/logo.tsx';
import { currentUser } from '@/lib/auth.ts';

export const metadata: Metadata = { title: 'Sign in' };

export default async function LoginPage() {
  if (await currentUser()) redirect('/');
  return (
    <main className="login">
      <section className="card">
        <div className="body">
          <div className="row">
            <Logo />
            <h1>Tomato AI Platform</h1>
          </div>
          <LoginForm />
        </div>
      </section>
    </main>
  );
}
