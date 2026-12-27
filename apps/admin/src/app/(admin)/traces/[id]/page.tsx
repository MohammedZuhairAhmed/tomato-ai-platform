import { findTraceId, getTrace, shadowOfTrace } from '@tomato/analytics';
import { ledgerOfTrace } from '@tomato/db';
import type { Metadata } from 'next';
import { notFound, redirect } from 'next/navigation';
import { TraceView } from '@/components/trace-view.tsx';
import { Unavailable } from '@/components/ui.tsx';
import { requireUser } from '@/lib/auth.ts';
import { ch, db } from '@/lib/clients.ts';

export const metadata: Metadata = { title: 'Trace' };

export default async function TracePage({ params }: { params: Promise<{ id: string }> }) {
  await requireUser();
  const { id } = await params;
  const known = await findTraceId(ch(), id).catch(() => id);
  if (!known) notFound();
  if (known !== id) redirect(`/traces/${known}`);
  const trace = await getTrace(ch(), id).catch(() => null);
  if (trace && trace.requests.length + trace.spans.length === 0) notFound();
  const started = trace?.spans[0]?.start_ms;
  const charges = started ? await ledgerOfTrace(db(), id, new Date(started)).catch(() => []) : [];
  const copies = trace ? await shadowOfTrace(ch(), id).catch(() => []) : [];
  return (
    <>
      <div>
        <h1>Trace</h1>
        <p className="mono muted wrap">{id}</p>
      </div>
      {trace ? <TraceView {...trace} charges={charges} copies={copies} /> : <Unavailable what="The trace store (ClickHouse)" />}
    </>
  );
}
