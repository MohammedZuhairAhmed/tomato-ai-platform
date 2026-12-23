import Link from 'next/link';
import type { ReactNode } from 'react';
import { Logo } from '@/components/logo.tsx';
import { Badge } from '@/components/ui.tsx';
import { Nav, SignOut, Toaster } from '@/components/widgets.tsx';
import { requireUser } from '@/lib/auth.ts';

export default async function AdminLayout({ children }: { children: ReactNode }) {
  const user = await requireUser();
  return (
    <div className="shell">
      <a className="skip" href="#main">
        Skip to content
      </a>
      <div className="side">
        <Link href="/" className="brand">
          <Logo /> Tomato AI
        </Link>
        <Nav />
        <div className="who">
          <span className="email small wrap">{user.email}</span>
          <span>
            <Badge>{user.role}</Badge>
          </span>
          <SignOut />
        </div>
      </div>
      <main className="main" id="main">
        {children}
      </main>
      <Toaster />
    </div>
  );
}
