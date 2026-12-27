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

/** Who uses a policy, with links. */
export const Teams = ({ teams }: { teams: { id: string; name: string }[] }) =>
  teams.length === 0 ? (
    <span className="muted">no team</span>
  ) : (
    teams.map((t, i) => (
      <span key={t.id}>
        {i > 0 && ', '}
        <Link href={`/teams/${t.id}`}>{t.name}</Link>
      </span>
    ))
  );
