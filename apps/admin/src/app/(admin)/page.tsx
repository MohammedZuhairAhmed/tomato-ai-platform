import type { Metadata } from 'next';
import Link from 'next/link';
import { Suspense } from 'react';
import { DashboardMetrics } from '@/components/dashboard-metrics.tsx';
import { PlatformHealth } from '@/components/platform-health.tsx';
import { AutoRefresh, QuerySelect } from '@/components/widgets.tsx';
import { requireUser } from '@/lib/auth.ts';
import { listTeams } from '@/lib/data.ts';
import { parseRange, RANGES } from '@/lib/ranges.ts';

export const metadata: Metadata = { title: 'Dashboard' };

export default async function DashboardPage({ searchParams }: { searchParams: Promise<{ range?: string; team?: string }> }) {
  const user = await requireUser();
  const { range: rangeParam, team } = await searchParams;
  const range = parseRange(rangeParam);
  const teams = await listTeams();
  const options = teams.map((t) => ({ value: t.id, label: t.name }));
  // A team of the test hook is not in the list, but a link to it must still show what is selected.
  if (team && !teams.some((t) => t.id === team)) options.unshift({ value: team, label: team });
  return (
    <>
      <div className="head">
        <h1>Dashboard</h1>
        <div className="row">
          <nav className="seg" aria-label="Time range">
            {Object.entries(RANGES).map(([key, r]) => (
              <Link key={key} href={`/?${new URLSearchParams({ range: key, ...(team && { team }) })}`} aria-current={key === range.key}>
                {r.label}
              </Link>
            ))}
          </nav>
          <QuerySelect name="team" label="Team" value={team ?? ''} options={[{ value: '', label: 'All teams' }, ...options]} />
          <AutoRefresh seconds={15} />
        </div>
      </div>
      {/* Two boundaries: a slow or missing ClickHouse never hides breaker states and alerts. */}
      <Suspense fallback={<div className="skeleton" role="status" aria-label="Loading metrics" />}>
        <DashboardMetrics range={range} team={team} />
      </Suspense>
      <Suspense fallback={<div className="skeleton" role="status" aria-label="Loading platform health" />}>
        <PlatformHealth role={user.role} />
      </Suspense>
    </>
  );
}
