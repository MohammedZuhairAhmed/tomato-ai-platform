import { getTrace } from '@tomato/analytics';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { TraceView } from '@/components/trace-view.tsx';
import { Unavailable } from '@/components/ui.tsx';
import { requireUser } from '@/lib/auth.ts';
import { ch } from '@/lib/clients.ts';

export const metadata: Metadata = { title: 'Trace' };

export default async function TracePage({ params }: { params: Promise<{ id: string }> }) {
  await requireUser();
  const { id } = await params;
  const trace = await getTrace(ch(), id).catch(() => null);
  if (trace && trace.requests.length + trace.spans.length === 0) notFound();
  return (
    <>
      <div>
        <h1>Trace</h1>
        <p className="mono muted wrap">{id}</p>
      </div>
      {trace ? <TraceView {...trace} /> : <Unavailable what="The trace store (ClickHouse)" />}
    </>
  );
}
