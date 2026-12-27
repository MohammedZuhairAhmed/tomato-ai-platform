import { mcToInr } from '@tomato/shared';
import type { Metadata } from 'next';
import Link from 'next/link';
import { BudgetUse } from '@/components/dashboard-metrics.tsx';
import { CreateTeam } from '@/components/team-create.tsx';
import { Badge, Card, Empty, fmtInt } from '@/components/ui.tsx';
import { ConfirmAction } from '@/components/widgets.tsx';
import { requireUser } from '@/lib/auth.ts';
import { listTeams } from '@/lib/data.ts';
import { policyNames, policyOptions } from '@/lib/policies.ts';

export const metadata: Metadata = { title: 'Teams' };

export default async function TeamsPage({ searchParams }: { searchParams: Promise<{ hook?: string }> }) {
  const user = await requireUser();
  const withHook = (await searchParams).hook === '1';
  const [teams, policies, nameOf] = await Promise.all([listTeams(withHook), policyOptions(), policyNames()]);
  return (
    <>
      <div className="head">
        <h1>Teams</h1>
        <CreateTeam disabled={user.role !== 'admin'} policies={policies} />
      </div>
      <Card
        title={`${teams.length} teams`}
        flush
        actions={
          <div className="row">
            <Link href={withHook ? '/teams' : '/teams?hook=1'}>{withHook ? 'Hide test-hook teams' : 'Show test-hook teams'}</Link>
            <ConfirmAction
              label="Purge all caches"
              title="Purge the cache of every team?"
              text="Every stored answer of every team becomes unreachable at once. Until the caches fill again, more questions go to a model, which is slower and costs more. For one team, use the button on its page."
              confirm="Purge all caches"
              path="/api/admin/cache/purge-all"
              reason="required"
              tone="danger"
              done="All caches purged"
              disabled={user.role !== 'admin'}
            />
          </div>
        }
      >
        {teams.length === 0 ? (
          <Empty>No teams yet. An admin can create the first one.</Empty>
        ) : (
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>Team</th>
                  <th>Policy</th>
                  <th className="r">Requests/min</th>
                  <th>Today</th>
                  <th>This month</th>
                  <th className="r">Active keys</th>
                </tr>
              </thead>
              <tbody>
                {teams.map((t) => (
                  <tr key={t.id}>
                    <th scope="row">
                      <Link href={`/teams/${t.id}`}>{t.name}</Link>{' '}
                      {t.budgets.some((b) => b.exhausted) && (
                        <Badge tone="bad" icon="✕">
                          budget used up
                        </Badge>
                      )}
                      {t.created_via_eval_hook && <Badge>test hook</Badge>}
                    </th>
                    <td className="nw">
                      {nameOf(t.routing.default).replace('_', ' ')}
                      {Object.keys(t.routing.routes).length > 0 && <span className="muted small"> + {Object.keys(t.routing.routes).length} routes</span>}
                    </td>
                    <td className="r">{fmtInt(t.rpm)}</td>
                    {(['daily', 'monthly'] as const).map((p) => {
                      const b = t.budgets.find((x) => x.period === p);
                      return (
                        <td key={p}>
                          {b?.grant_mc === null ? <span className="num">₹{mcToInr(b.spent_mc).toFixed(2)} <span className="muted">no ₹ limit</span></span> : <BudgetUse b={b} />}
                        </td>
                      );
                    })}
                    <td className="r">{t.active_keys}</td>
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
