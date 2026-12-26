import Link from 'next/link';

export const PolicyTabs = ({ current }: { current: 'policies' | 'shadow' }) => (
  <nav className="seg" aria-label="Policies and shadow tests">
    <Link href="/policies" aria-current={current === 'policies'}>
      Policies
    </Link>
    <Link href="/policies/shadow" aria-current={current === 'shadow'}>
      Shadow tests
    </Link>
  </nav>
);
