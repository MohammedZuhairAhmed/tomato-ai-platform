import type { Metadata } from 'next';
import Link from 'next/link';
import { PolicyTabs } from '@/components/policy-tabs.tsx';
import { Badge, Card, Empty } from '@/components/ui.tsx';
import { LocalTime } from '@/components/widgets.tsx';
import { requireUser } from '@/lib/auth.ts';
import { listPolicies } from '@/lib/policies.ts';

export const metadata: Metadata = { title: 'Policies' };

export default async function PoliciesPage() {
  const { role } = await requireUser();
  const policies = await listPolicies();
  return (
    <>
      <div className="head">
        <h1>Policies</h1>
        {role !== 'viewer' && (
          <Link className="button primary" href="/policies/new">
            New policy
          </Link>
        )}
      </div>
      <div>
        <PolicyTabs current="policies" />
      </div>
      <p className="muted">
        A policy decides in which order models are tried. Every team can use the standard ones: cheapest, fastest and best quality. The ones below are your own. Choose them in the settings of a team.
      </p>
      <Card title={policies.length === 1 ? '1 policy' : `${policies.length} policies`} flush>
        {policies.length === 0 ? (
          <Empty>No policies of your own yet. Make one for a fixed order of models, or for a mix of cost, speed and quality.</Empty>
        ) : (
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>Policy</th>
                  <th>Kind</th>
                  <th>Used by</th>
                  <th>Changed</th>
                </tr>
              </thead>
              <tbody>
                {policies.map((p) => (
                  <tr key={p.id}>
                    <th scope="row">
                      <Link href={`/policies/${p.id}`}>{p.name}</Link>
                      <div className="muted small wrap">{p.description}</div>
                    </th>
                    <td>
                      {p.definition.kind === 'split' ? <Badge tone="info">A/B test</Badge> : <Badge>{p.definition.kind === 'ordered' ? 'Fixed order' : 'Weighted'}</Badge>}
                    </td>
                    <td>
                      {p.teams.length === 0 && <span className="muted">no team</span>}
                      {p.teams.map((t, i) => (
                        <span key={t.id}>
                          {i > 0 && ', '}
                          <Link href={`/teams/${t.id}`}>{t.name}</Link>
                        </span>
                      ))}
                    </td>
                    <td className="nw">
                      <LocalTime at={p.updated_at} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}
