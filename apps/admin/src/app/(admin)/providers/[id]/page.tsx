import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { KeyPool } from '@/components/provider-keys.tsx';
import { AutoRefresh } from '@/components/widgets.tsx';
import { requireUser } from '@/lib/auth.ts';
import { getProvider, keyStorageReady } from '@/lib/providers.ts';

export const metadata: Metadata = { title: 'Provider' };

export default async function ProviderPage({ params }: { params: Promise<{ id: string }> }) {
  const { role } = await requireUser();
  const provider = await getProvider((await params).id);
  if (!provider) notFound();
  return (
    <>
      <div className="head">
        <div>
          <h1>{provider.name}</h1>
          <p className="muted small">
            <span className="mono">{provider.id}</span> · built in
          </p>
        </div>
        <div className="row">
          <AutoRefresh seconds={5} />
          <Link className="button" href={`/audit?target=${encodeURIComponent(provider.id)}`}>
            History
          </Link>
        </div>
      </div>
      <KeyPool provider={provider} admin={role === 'admin'} ready={keyStorageReady()} />
    </>
  );
}
