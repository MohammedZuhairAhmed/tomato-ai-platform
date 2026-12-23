import { getTrace } from '@tomato/analytics';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { Logo } from '@/components/logo.tsx';
import { TraceView } from '@/components/trace-view.tsx';
import { Unavailable } from '@/components/ui.tsx';
import { ch } from '@/lib/clients.ts';
import { isPublicTrace } from '@/lib/span-tree.ts';

export const metadata: Metadata = { title: 'Refund agent trace' };

/**
 * The only page without a login: the refund chat links to it. Payloads are redacted before they are
 * stored. There must be no loading.tsx above this page, because streaming would turn the 404 into a 200.
 */
export default async function PublicTracePage({ params }: { params: Promise<{ traceId: string }> }) {
  const { traceId } = await params;
  if (!/^[0-9a-f]{32}$/.test(traceId)) notFound();
  const trace = await getTrace(ch(), traceId).catch(() => null);
  if (trace && !isPublicTrace(trace)) notFound();
  return (
    <main className="main" style={{ margin: '0 auto', maxWidth: 1080 }}>
      <div className="row">
        <Logo />
        <h1>Refund agent trace</h1>
      </div>
      <p className="muted">Every step of one chat turn: the agent, its tools, and each call through the gateway. Open a row to see its details.</p>
      {trace ? <TraceView {...trace} isPublic /> : <Unavailable what="The trace store" />}
    </main>
  );
}
