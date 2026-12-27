import { formatInr } from '@tomato/shared';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Guard, LastRun } from '@/components/last-run.tsx';
import { PiiForm } from '@/components/pii-form.tsx';
import { BudgetEdit, CacheForm, CreateKey, FlagsForm, LimitsForm, RoutingForm, TopicsForm, TopUp } from '@/components/team-forms.tsx';
import { Badge, Card, Empty, fmtInt, fmtPct, Meter, Money } from '@/components/ui.tsx';
import { ConfirmAction, LocalTime } from '@/components/widgets.tsx';
import { requireUser } from '@/lib/auth.ts';
import { getTeam, listPrompts, type TeamDetail } from '@/lib/data.ts';
import { guardOf } from '@/lib/packs.ts';
import { policyOptions } from '@/lib/policies.ts';
import { refreshKnown } from '@/lib/providers.ts';
import { providers } from '@/lib/schemas.ts';

export const metadata: Metadata = { title: 'Team' };

/** Remounts a form when its saved values change, so it never keeps showing an outdated value. */
const keyOf = (...values: unknown[]): string => JSON.stringify(values);

export default async function TeamPage({ params }: { params: Promise<{ id: string }> }) {
  const { role } = await requireUser();
  const detail = await getTeam((await params).id);
  if (!detail) notFound();
  const { team } = detail;
  const catalogue = await refreshKnown();
  const enabled = new Set(catalogue.providers.map((p) => p.id));
  const options = providers().map((id) => ({ id, open: id === 'mock' || catalogue.openProviders.includes(id), enabled: id === 'mock' || enabled.has(id) }));
  const policies = await policyOptions(team.allowed_providers);
  const admin = role === 'admin';
  return (
    <>
      <div className="head">
        <div>
          <h1>{team.name}</h1>
          <p className="muted small">
            <span className="mono">{team.id}</span> · created <LocalTime at={detail.created_at} />
          </p>
        </div>
        <div className="row">
          {team.created_via_eval_hook && <Badge>made by the test hook</Badge>}
          <Link className="button" href={`/?team=${encodeURIComponent(team.id)}&range=24h`}>
            Dashboard
          </Link>
          <Link className="button" href={`/traces?team=${encodeURIComponent(team.id)}`}>
            Traces
          </Link>
          <Link className="button" href={`/audit?target=${encodeURIComponent(team.id)}`}>
            History
          </Link>
          <ConfirmAction
            label="Delete team"
            title={`Delete ${team.name}?`}
            text="All its keys stop working within about a second. Its ledger and traces are kept."
            confirm="Delete team"
            method="DELETE"
            path={`/api/admin/teams/${team.id}`}
            reason="optional"
            tone="danger"
            done="Team deleted"
            disabled={!admin}
          />
        </div>
      </div>
      <Budgets detail={detail} admin={admin} />
      <Keys detail={detail} admin={admin} />
      <TeamPrompts teamId={team.id} evals={detail.evals} />
      {team.shadow && new Date(team.shadow.ends_at) > new Date() && (
        <p className="note">
          A <Link href={`/policies/shadow/${team.shadow.id}`}>shadow test</Link> is running: copies of {team.shadow.percent}% of this team's requests go to {team.shadow.model}, with placeholders in place of personal data, until <LocalTime at={team.shadow.ends_at} />.
        </p>
      )}
      <div className="grid2">
        <div className="stack" style={{ gap: 16 }}>
          <RoutingForm key={keyOf(team.routing)} team={team} role={role} custom={policies} />
          <LimitsForm key={keyOf(team.rpm, team.tpm, team.max_output_tokens)} team={team} role={role} />
          <CacheForm
            key={keyOf(team.cache)}
            team={team}
            role={role}
            actions={
              <ConfirmAction
                label="Purge cache"
                title="Purge this team's cache?"
                text="Every stored answer becomes unreachable at once. New answers are cached as usual."
                confirm="Purge cache"
                path={`/api/admin/teams/${team.id}/purge-cache`}
                reason="optional"
                done="Cache purged"
                disabled={!admin}
              />
            }
          />
          <TopicsForm key={keyOf(team.blocked_topics)} team={team} role={role} />
        </div>
        <div className="stack" style={{ gap: 16 }}>
          <PiiForm key={keyOf(team.pii)} team={team} role={role} />
          <FlagsForm
            key={keyOf(team.registry_only, team.pii_rehydrate, team.payload_logging, team.allowed_providers, team.output_schema)}
            team={team}
            role={role}
            providers={options}
          />
        </div>
      </div>
    </>
  );
}

async function TeamPrompts({ teamId, evals }: { teamId: string; evals: TeamDetail['evals'] }) {
  const prompts = await listPrompts(teamId);
  const guards = await guardOf(prompts.map((p) => p.id));
  return (
    <Card title="Prompts and evals" flush>
      {evals && (
        <p style={{ padding: '10px 14px', margin: 0 }}>
          Evals cost this team {formatInr(evals.spent.daily)} today and {formatInr(evals.spent.monthly)} this month. The part of its budget for evals is{' '}
          {evals.parts.map((p) => `${formatInr(p.limit_mc)} ${p.period === 'daily' ? 'a day' : 'a month'}`).join(' and ')}.{' '}
          <span className="muted">Evals stop there, and what they do not use stays for normal requests.</span>
        </p>
      )}
      {prompts.length === 0 ? (
        <Empty>
          This team owns no prompt yet. <Link href="/prompts">Create one</Link>, or import an eval pack that names this team.
        </Empty>
      ) : (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Prompt</th>
                <th>Live</th>
                <th>Eval gate</th>
                <th>Last run</th>
              </tr>
            </thead>
            <tbody>
              {prompts.map((p) => (
                <tr key={p.id}>
                  <th scope="row">
                    <Link href={`/prompts/${p.id}`}>{p.name}</Link>
                    <div className="muted small">{p.description}</div>
                  </th>
                  <td>{p.live_version === null ? <span className="muted">none</span> : `v${p.live_version}`}</td>
                  <td>
                    <Guard critical={p.critical} pack={guards.get(p.id)?.pack ?? false} />
                  </td>
                  <td>
                    <LastRun run={guards.get(p.id)?.last ?? null} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function Budgets({ detail, admin }: { detail: TeamDetail; admin: boolean }) {
  return (
    <Card title="Budgets" flush>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>Period</th>
              <th>Limit</th>
              <th>Spent</th>
              <th>Used</th>
              <th className="r">Top-ups</th>
              <th className="r">Debt carried in</th>
              <th className="r">Debt now</th>
              <th>
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {detail.limits.map((l) => {
              const b = detail.balances.find((x) => x.period === l.period);
              const pending = b && (b.limit_mc !== l.limit_mc || b.limit_tokens !== l.limit_tokens);
              const used = !b ? null : b.grant_mc === null ? null : b.grant_mc > 0 ? b.spent_mc / b.grant_mc : 1;
              const usedTokens = !b || b.grant_tokens === null ? null : b.grant_tokens > 0 ? b.spent_tokens / b.grant_tokens : 1;
              return (
                <tr key={l.period}>
                  <th scope="row">
                    {l.period === 'daily' ? 'Daily' : 'Monthly'}
                    <div className="muted small">{b?.period_key}</div>
                  </th>
                  <td className="nw">
                    {l.limit_mc === null ? <span className="muted">no ₹ limit</span> : <Money mc={l.limit_mc} />}
                    {l.eval_limit_mc !== null && <div className="muted small">of this {formatInr(l.eval_limit_mc)} for evals</div>}
                    <div className="muted small">{l.limit_tokens === null ? 'no token limit' : `${fmtInt(l.limit_tokens)} tokens`}</div>
                    {pending && <Badge tone="info">being applied</Badge>}
                  </td>
                  <td className="nw">
                    <Money mc={b?.spent_mc ?? 0} />
                    <div className="muted small">{fmtInt(b?.spent_tokens ?? 0)} tokens</div>
                  </td>
                  <td>
                    {used === null && usedTokens === null && <span className="muted">–</span>}
                    {used !== null && (
                      <div>
                        ₹ {fmtPct(used)} <Meter used={used} label={`${l.period} rupee budget used`} />
                      </div>
                    )}
                    {usedTokens !== null && (
                      <div>
                        Tokens {fmtPct(usedTokens)} <Meter used={usedTokens} label={`${l.period} token budget used`} />
                      </div>
                    )}
                    {b?.exhausted && (
                      <Badge tone="bad" icon="✕">
                        used up, requests get 429
                      </Badge>
                    )}
                  </td>
                  <td className="r">{formatInr(b?.top_up_mc ?? 0)}</td>
                  <td className="r">{formatInr(b?.carried_mc ?? 0)}</td>
                  <td className="r">{formatInr(b?.debt_mc ?? 0)}</td>
                  <td>
                    <div className="row" style={{ justifyContent: 'flex-end', flexWrap: 'nowrap' }}>
                      <BudgetEdit teamId={detail.team.id} limit={l} disabled={!admin} />
                      <TopUp teamId={detail.team.id} period={l.period} disabled={!admin || l.limit_mc === null} />
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function Keys({ detail, admin }: { detail: TeamDetail; admin: boolean }) {
  return (
    <Card title="API keys" flush actions={<CreateKey teamId={detail.team.id} disabled={!admin} />}>
      {detail.keys.length === 0 ? (
        <Empty>No keys. This team cannot call the gateway yet.</Empty>
      ) : (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Key</th>
                <th className="r">Requests/min</th>
                <th>Created</th>
                <th>Status</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {detail.keys.map((k) => (
                <tr key={k.id}>
                  <th scope="row">{k.name}</th>
                  <td className="mono nw">{k.prefix}…</td>
                  <td className="r">{k.rpm === null ? <span className="muted">team limit</span> : fmtInt(k.rpm)}</td>
                  <td className="nw">
                    <LocalTime at={k.created_at} />
                  </td>
                  <td className="nw">
                    {k.revoked_at ? (
                      <>
                        <Badge tone="bad" icon="✕">
                          revoked
                        </Badge>{' '}
                        <span className="muted small">
                          <LocalTime at={k.revoked_at} />
                        </span>
                      </>
                    ) : (
                      <Badge tone="good" icon="✓">
                        active
                      </Badge>
                    )}
                  </td>
                  <td className="r">
                    {!k.revoked_at && (
                      <ConfirmAction
                        label="Revoke"
                        title={`Revoke key "${k.name}"?`}
                        text="Requests with it get 401 within about a second. This cannot be undone."
                        confirm="Revoke key"
                        method="DELETE"
                        path={`/api/admin/keys/${k.id}`}
                        reason="optional"
                        tone="danger"
                        done="Key revoked"
                        disabled={!admin}
                      />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
