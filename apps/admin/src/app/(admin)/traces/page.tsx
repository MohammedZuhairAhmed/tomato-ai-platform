import { listTraces } from '@tomato/analytics';
import { formatInr } from '@tomato/shared';
import type { Metadata } from 'next';
import Link from 'next/link';
import { StatusBadge, utc } from '@/components/trace-view.tsx';
import { TraceSearch } from '@/components/trace-search.tsx';
import { Badge, Card, Empty, fmtInt, fmtMs, Unavailable } from '@/components/ui.tsx';
import { LocalTime, QuerySelect } from '@/components/widgets.tsx';
import { requireUser } from '@/lib/auth.ts';
import { ch } from '@/lib/clients.ts';
import { listTeams } from '@/lib/data.ts';
import { RANGES } from '@/lib/ranges.ts';
import { refreshKnown } from '@/lib/providers.ts';
import { providers } from '@/lib/schemas.ts';
import { PAGE_SIZE, parseTraceFilter } from '@/lib/trace-filter.ts';

export const metadata: Metadata = { title: 'Traces' };

export default async function TracesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requireUser();
  const q = await searchParams;
  const { range, page, query } = parseTraceFilter(q);
  const [rows, teams] = await Promise.all([listTraces(ch(), query).catch(() => null), listTeams()]);
  const teamOptions = teams.map((t) => ({ value: t.id, label: t.name }));
  if (query.teamId && !teams.some((t) => t.id === query.teamId)) teamOptions.unshift({ value: query.teamId, label: query.teamId });
  // For the provider filter.
  await refreshKnown();
  const pageLink = (n: number) => {
    const next = new URLSearchParams(Object.entries(q).flatMap(([k, v]) => (typeof v === 'string' ? [[k, v]] : [])));
    next.set('page', String(n));
    return `/traces?${next}`;
  };
  return (
    <>
      <div className="head">
        <h1>Traces</h1>
        <TraceSearch />
      </div>
      <div className="row">
        <QuerySelect name="range" label="Time range" value={range} options={Object.entries(RANGES).map(([value, r]) => ({ value, label: r.label }))} />
        <QuerySelect name="team" label="Team" value={query.teamId ?? ''} options={[{ value: '', label: 'All teams' }, ...teamOptions]} />
        <QuerySelect name="provider" label="Provider" value={query.provider ?? ''} options={[{ value: '', label: 'All providers' }, ...providers().map((p) => ({ value: p, label: p }))]} />
        <QuerySelect name="errors" label="Status" value={query.onlyErrors ? '1' : ''} options={[{ value: '', label: 'Any status' }, { value: '1', label: 'Errors only' }]} />
        <QuerySelect name="fallback" label="Fallback" value={query.onlyFallback ? '1' : ''} options={[{ value: '', label: 'With or without fallback' }, { value: '1', label: 'Fallbacks only' }]} />
      </div>
      {rows === null ? (
        <Unavailable what="The trace store (ClickHouse)" />
      ) : (
        <Card
          title="Requests"
          flush
          actions={
            <>
              {page > 1 && (
                <Link className="button" href={pageLink(page - 1)}>
                  Newer
                </Link>
              )}
              {rows.length === PAGE_SIZE && (
                <Link className="button" href={pageLink(page + 1)}>
                  Older
                </Link>
              )}
            </>
          }
        >
          {rows.length === 0 ? (
            <Empty>No requests match these filters.</Empty>
          ) : (
            <div className="scroll">
              <table>
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Team</th>
                    <th>Status</th>
                    <th>Model</th>
                    <th>Route</th>
                    <th>Cache</th>
                    <th className="r">Tokens</th>
                    <th className="r">Cost</th>
                    <th className="r">Latency</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.request_id}>
                      <th scope="row" className="nw">
                        <Link href={`/traces/${r.trace_id}`}>
                          <LocalTime at={utc(r.ts)} />
                        </Link>
                      </th>
                      <td>{r.team}</td>
                      <td className="nw">
                        <StatusBadge r={r} />{' '}
                        {r.fallback && (
                          <Badge tone="info" icon="↷">
                            fallback
                          </Badge>
                        )}
                      </td>
                      <td className="nw">{r.model || <span className="muted">–</span>}</td>
                      <td className="nw">{r.route}</td>
                      <td>{r.cache}</td>
                      <td className="r">{fmtInt(r.tokens_in + r.tokens_out)}</td>
                      <td className="r">{formatInr(r.cost_mc)}</td>
                      <td className="r">{fmtMs(r.latency_ms)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}
    </>
  );
}
