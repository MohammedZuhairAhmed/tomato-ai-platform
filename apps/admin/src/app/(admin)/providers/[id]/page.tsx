import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { AccessForm, DeleteProvider, ListedSettings, Models, ProviderSettingsForm, ProviderSwitch, Steps } from '@/components/provider-forms.tsx';
import { KeyPool } from '@/components/provider-keys.tsx';
import { Badge } from '@/components/ui.tsx';
import { AutoRefresh } from '@/components/widgets.tsx';
import { requireUser } from '@/lib/auth.ts';
import { getProvider, keyStorageReady, teamChoices } from '@/lib/providers.ts';

export const metadata: Metadata = { title: 'Provider' };

export default async function ProviderPage({ params }: { params: Promise<{ id: string }> }) {
  const { role } = await requireUser();
  const p = await getProvider((await params).id);
  if (!p) notFound();
  const admin = role === 'admin';
  const added = p.kind !== 'builtin';
  const choices = added ? await teamChoices() : [];
  return (
    <>
      <div className="head">
        <div>
          <h1>
            {p.name} {added && (p.enabled ? <Badge tone="good" icon="●">On</Badge> : <Badge>Off</Badge>)}
          </h1>
          <p className="muted small wrap">
            <span className="mono">{p.id}</span> · {added ? p.base_url : 'built in'}
          </p>
        </div>
        <div className="row">
          <AutoRefresh seconds={5} />
          <Link className="button" href={`/audit?target=${encodeURIComponent(p.id)}`}>
            History
          </Link>
          {added && <ProviderSwitch p={p} admin={admin} />}
          {added && <DeleteProvider p={p} admin={admin} />}
        </div>
      </div>
      {added && (p.allowed ? <Steps p={p} /> : <p className="note warn">This provider is not on the list of providers, so nothing is sent to it on this server. You can delete it.</p>)}
      <KeyPool provider={p} admin={admin} ready={keyStorageReady()} />
      {added && (
        <>
          <Models p={p} admin={admin} />
          <div className="grid2">
            {p.list && <ListedSettings p={p} />}
            {/* A new key when saved values change, so a form never keeps showing an outdated one. */}
            {!p.list && <ProviderSettingsForm key={JSON.stringify([p.name, p.base_url, p.settings])} p={p} admin={admin} />}
            <AccessForm key={JSON.stringify([p.access, p.teams])} p={p} all={choices} admin={admin} />
          </div>
        </>
      )}
    </>
  );
}
