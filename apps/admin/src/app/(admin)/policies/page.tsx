import type { Metadata } from 'next';
import Link from 'next/link';
import { PolicyTabs, Teams } from '@/components/policy-tabs.tsx';
import { Badge, Card, Empty } from '@/components/ui.tsx';
import { LocalTime } from '@/components/widgets.tsx';
import { requireUser } from '@/lib/auth.ts';
import { testsOf } from '@/lib/ab-report.ts';
import type { AbTest } from '@/lib/ab-tests.ts';
import { listPolicies, type PolicyView, standardPolicies } from '@/lib/policies.ts';

export const metadata: Metadata = { title: 'Policies' };

export default async function PoliciesPage() {
  const { role } = await requireUser();
  const [policies, standard] = await Promise.all([listPolicies(), standardPolicies()]);
  const tests = await testsOf(policies);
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
        A policy decides in which order models are tried. The built-in ones are always there and cannot be changed. Choose a policy in the settings of a team.
      </p>
      <Card title={`${standard.length} built-in policies`} flush>
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Policy</th>
                <th>Kind</th>
                <th>Used by</th>
              </tr>
            </thead>
            <tbody>
              {standard.map((p) => (
                <tr key={p.id}>
                  <th scope="row">
                    <Link href={`/policies/${p.id}`}>{p.title}</Link>
                    <div className="muted small wrap">{p.about}</div>
                  </th>
                  <td>
                    <Badge>Built in</Badge>
                  </td>
                  <td>
                    <Teams teams={p.teams} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
      <Card title={policies.length === 1 ? '1 policy of your own' : `${policies.length} policies of your own`} flush>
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
                      <Kind d={p.definition} last={tests.get(p.id)?.[0]} />
                    </td>
                    <td>
                      <Teams teams={p.teams} />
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

/** The kind, and who answers. A test that has ended is a fixed order, which surprises whoever started it. */
function Kind({ d, last }: { d: PolicyView['definition']; last: AbTest | undefined }) {
  if (d.kind === 'scored') return <Badge>Weighted</Badge>;
  if (d.kind === 'split') {
    return (
      <>
        <Badge tone="info">A/B test</Badge>
        <div className="muted small">{d.arms.map((a) => `${a.model} ${a.percent}%`).join(' / ')}</div>
      </>
    );
  }
  return (
    <>
      <Badge>Fixed order</Badge> {last?.state === 'ended' && last.winner === d.models[0] && <Badge tone="good" icon="✓">A/B test ended</Badge>}
      <div className="muted small">{d.models[0]} answers first</div>
    </>
  );
}
