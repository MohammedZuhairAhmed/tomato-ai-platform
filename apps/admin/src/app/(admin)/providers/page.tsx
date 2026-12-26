import type { Metadata } from 'next';
import Link from 'next/link';
import { Badge, Card } from '@/components/ui.tsx';
import { requireUser } from '@/lib/auth.ts';
import { type KeyView, listProviders } from '@/lib/providers.ts';

export const metadata: Metadata = { title: 'Providers' };

const usable = (k: KeyView) => k.state === 'in_use' || k.state === 'spare';

export default async function ProvidersPage() {
  await requireUser();
  const providers = await listProviders();
  return (
    <>
      <div className="head">
        <h1>Providers</h1>
      </div>
      <Card title={`${providers.length} providers`} flush>
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Provider</th>
                <th>Keys</th>
              </tr>
            </thead>
            <tbody>
              {providers.map((p) => (
                <tr key={p.id}>
                  <th scope="row">
                    <Link href={`/providers/${p.id}`}>{p.name}</Link>
                    <div className="muted small mono">{p.id}</div>
                  </th>
                  <td>
                    {p.keys.some(usable) ? (
                      <Badge tone="good" icon="●">
                        {p.keys.filter(usable).length} of {p.keys.length} usable
                      </Badge>
                    ) : (
                      <Badge tone="bad" icon="✕">
                        {p.keys.length === 0 ? 'No key' : 'No usable key'}
                      </Badge>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </>
  );
}
