import { customProviders } from '@tomato/shared';
import type { Metadata } from 'next';
import Link from 'next/link';
import { AddProvider } from '@/components/provider-forms.tsx';
import { Badge, Card } from '@/components/ui.tsx';
import { requireUser } from '@/lib/auth.ts';
import { type KeyView, listProviders, providerChoices } from '@/lib/providers.ts';

export const metadata: Metadata = { title: 'Providers' };

const usable = (k: KeyView) => k.state === 'in_use' || k.state === 'spare';

export default async function ProvidersPage() {
  const { role } = await requireUser();
  const [providers, choices] = await Promise.all([listProviders(), providerChoices()]);
  return (
    <>
      <div className="head">
        <h1>Providers</h1>
        <AddProvider choices={choices} custom={customProviders()} disabled={role !== 'admin'} />
      </div>
      <Card title={`${providers.length} providers`} flush>
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Provider</th>
                <th>State</th>
                <th>Models</th>
                <th>Keys</th>
                <th>Who may use it</th>
              </tr>
            </thead>
            <tbody>
              {providers.map((p) => (
                <tr key={p.id}>
                  <th scope="row">
                    <Link href={`/providers/${p.id}`}>{p.name}</Link>
                    <div className="muted small mono">{p.id}</div>
                  </th>
                  <td>{p.enabled ? <Badge tone="good" icon="●">On</Badge> : <Badge>Off</Badge>}</td>
                  <td>{p.kind === 'builtin' ? <span className="muted">built in</span> : `${p.models.filter((m) => m.enabled).length} of ${p.models.length} on`}</td>
                  <td>
                    {p.keys.some(usable) ? (
                      `${p.keys.filter(usable).length} of ${p.keys.length} usable`
                    ) : (
                      <Badge tone="bad" icon="✕">
                        {p.keys.length === 0 ? 'No key' : 'No usable key'}
                      </Badge>
                    )}
                  </td>
                  <td>{p.access === 'all' ? 'All teams' : p.teams.length ? p.teams.map((t) => t.name).join(', ') : <span className="muted">no team yet</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </>
  );
}
