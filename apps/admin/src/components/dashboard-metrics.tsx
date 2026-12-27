import Link from 'next/link';
import { type Dashboard, dashboard } from '@/lib/dashboard.ts';
import type { BudgetView } from '@/lib/data.ts';
import { describeError, log } from '@/lib/log.ts';
import type { TimeRange } from '@/lib/ranges.ts';
import { formatInr } from '@tomato/shared/money';
import { LineChart } from './line-chart.tsx';
import { Badge, Card, Empty, errorRateOf, fmtCredits, fmtInt, fmtMs, fmtPct, hitRateOf, Meter, Money, Tile, Unavailable } from './ui.tsx';

export async function DashboardMetrics({ range, team }: { range: TimeRange; team: string | undefined }) {
  const d = await dashboard(range, team).catch((e: unknown) => {
    log('error', 'dashboard query failed', { error: describeError(e) });
    return null;
  });
  if (!d) return <Unavailable what="The trace store (ClickHouse)" />;
  const t = d.totals;
  const times = d.series.map((p) => p.t);
  return (
    <>
      <div className="tiles">
        <Tile label="Requests" value={fmtInt(t.requests)} sub={`${fmtInt(t.limited)} answered 429`} />
        {d.platform ? (
          <Tile label="Total bill" value={formatInr(Number(t.cost_mc) + d.platform.total_mc)} sub={`teams ${formatInr(Number(t.cost_mc))} + platform ${formatInr(d.platform.total_mc)}`} />
        ) : (
          <Tile label="Spend" value={formatInr(t.cost_mc)} sub={fmtCredits(t.cost_mc)} />
        )}
        <Tile label="Customer wait, p50" value={fmtMs(t.p50_ms)} sub="half were faster, model included" />
        <Tile label="Customer wait, p95" value={fmtMs(t.p95_ms)} sub="95 of 100 were faster, model included" />
        <Tile label="Our own time, p95" value={fmtMs(t.overhead_p95_ms)} sub={`goal under 50 ms · p50 ${fmtMs(t.overhead_p50_ms)} · model excluded`} />
        <Tile label="Error rate" value={fmtPct(errorRateOf(t))} sub={`${fmtInt(t.errors)} with status 5xx`} />
        <Tile label="Cache hit rate" value={fmtPct(hitRateOf(t))} sub={`${fmtInt(t.cache_hits)} of ${fmtInt(t.cache_hits + t.cache_misses)}`} />
        <Tile label="Fallbacks" value={fmtInt(t.fallbacks)} sub="another provider answered" />
      </div>
      <div className="grid3">
        <Card title="Customer wait">
          <LineChart
            title="Latency over time"
            unit="ms"
            times={times}
            series={[
              { label: 'p50', color: 'var(--series-1)', values: d.series.map((p) => p.p50_ms) },
              { label: 'p95', color: 'var(--series-2)', values: d.series.map((p) => p.p95_ms) },
            ]}
          />
        </Card>
        <Card title="Requests and errors">
          <LineChart
            title="Requests and errors over time"
            unit="count"
            times={times}
            series={[
              { label: 'Requests', color: 'var(--series-1)', values: d.series.map((p) => p.requests) },
              { label: 'Errors (5xx)', color: 'var(--critical)', values: d.series.map((p) => p.errors) },
            ]}
          />
        </Card>
        <Card title={d.platform ? 'Spend of the teams' : 'Spend'}>
          <LineChart title="Spend over time" unit="inr" times={times} series={[{ label: 'Spend', color: 'var(--series-1)', values: d.series.map((p) => p.cost_mc) }]} />
        </Card>
      </div>
      <TeamTable d={d} />
      <div className="grid2">
        <ModelTable d={d} />
        <PromptTable d={d} />
      </div>
    </>
  );
}

function TeamTable({ d }: { d: Dashboard }) {
  return (
    <Card title="By team" flush>
      {d.teams.length === 0 && !d.platform?.total_mc ? (
        <Empty>No requests in this time range.</Empty>
      ) : (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Team</th>
                <th className="r">Spend</th>
                <th>Monthly budget used</th>
                <th className="r">Debt</th>
                <th className="r">Requests</th>
                <th className="r">p50</th>
                <th className="r">p95</th>
                <th className="r">Errors</th>
                <th className="r">Cache hits</th>
              </tr>
            </thead>
            <tbody>
              {d.teams.map((t) => (
                <tr key={t.team_id}>
                  <th scope="row">
                    <Link href={`/teams/${t.team_id}`}>{t.team || t.team_id}</Link>
                  </th>
                  <td className="r">
                    <Money mc={t.cost_mc} />
                    {Number(t.eval_cost_mc) > 0 && <div className="muted small">of this {formatInr(Number(t.eval_cost_mc))} for evals</div>}
                  </td>
                  <td>
                    <BudgetUse b={t.budgets.find((b) => b.period === 'monthly')} />
                  </td>
                  <td className="r">{formatInr(Math.max(0, ...t.budgets.map((b) => b.debt_mc)))}</td>
                  <td className="r">{fmtInt(t.requests)}</td>
                  <td className="r">{fmtMs(t.p50_ms)}</td>
                  <td className="r">{fmtMs(t.p95_ms)}</td>
                  <td className="r">{fmtPct(errorRateOf(t))}</td>
                  <td className="r">{fmtPct(hitRateOf(t))}</td>
                </tr>
              ))}
            </tbody>
            {d.platform && <PlatformRows p={d.platform} teamsMc={Number(d.totals.cost_mc)} />}
          </table>
        </div>
      )}
    </Card>
  );
}

/** Makes the table add up to the bill. No team asked for these calls, so no team pays for them. */
function PlatformRows({ p, teamsMc }: { p: NonNullable<Dashboard['platform']>; teamsMc: number }) {
  const parts: [string, number, React.ReactNode][] = [
    ['Shadow tests', p.shadow_mc, <>Copies of questions to a model that is being tried. <Link href="/policies/shadow">Shadow tests</Link></>],
    ['Embeddings', p.cache_mc, 'To find an earlier question that means the same, for the cache'],
    ['Checks', p.check_mc, <>Test calls for a new key or model. <Link href="/providers">Providers</Link></>],
  ];
  if (p.other_mc > 0) parts.push(['Not labelled', p.other_mc, 'Shadow tests and checks from before they were counted apart']);
  return (
    <tfoot>
      <tr>
        <th scope="row">Platform's own cost</th>
        <td className="r">
          <Money mc={p.total_mc} />
        </td>
        <td colSpan={7} className="muted small">
          Paid by the platform, not by a team
        </td>
      </tr>
      {parts.map(([name, mc, about]) => (
        <tr key={name} className="part">
          <th scope="row">{name}</th>
          <td className="r">{mc > 0 ? <Money mc={mc} /> : <span className="muted">₹0</span>}</td>
          <td colSpan={7} className="muted small">
            {about}
          </td>
        </tr>
      ))}
      <tr>
        <th scope="row">Total bill</th>
        <td className="r">
          <b>
            <Money mc={teamsMc + p.total_mc} />
          </b>
        </td>
        <td colSpan={7} />
      </tr>
    </tfoot>
  );
}

/** Share of what may be spent this period: limit + top-ups - debt. */
export function BudgetUse({ b }: { b: BudgetView | undefined }) {
  if (!b || b.grant_mc === null) return <span className="muted">no ₹ limit</span>;
  const used = b.grant_mc > 0 ? b.spent_mc / b.grant_mc : 1;
  return (
    <div className="stack" style={{ gap: 4, minWidth: 130 }}>
      <span className="num">
        {fmtPct(used)} <span className="muted">of {formatInr(b.grant_mc)}</span>
      </span>
      <Meter used={used} label={`${b.period} budget used`} />
    </div>
  );
}

function ModelTable({ d }: { d: Dashboard }) {
  return (
    <Card title="By provider and model" flush>
      {d.models.length === 0 ? (
        <Empty>No provider calls in this time range.</Empty>
      ) : (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Model</th>
                <th className="r">Requests</th>
                <th className="r">p50</th>
                <th className="r">p95</th>
                <th className="r">Errors</th>
                <th className="r">Spend</th>
              </tr>
            </thead>
            <tbody>
              {d.models.map((m) => (
                <tr key={`${m.provider}/${m.model}`}>
                  <th scope="row">
                    {m.model} <span className="muted small">{m.provider}</span>
                  </th>
                  <td className="r">{fmtInt(m.requests)}</td>
                  <td className="r">{fmtMs(m.p50_ms)}</td>
                  <td className="r">{fmtMs(m.p95_ms)}</td>
                  <td className="r">{fmtPct(errorRateOf(m))}</td>
                  <td className="r">{formatInr(m.cost_mc)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function PromptTable({ d }: { d: Dashboard }) {
  return (
    <Card title="Prompt traffic by version" flush>
      {d.prompts.length === 0 ? (
        <Empty>No requests used a registry prompt in this time range.</Empty>
      ) : (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Prompt</th>
                <th>Version</th>
                <th className="r">Requests</th>
                <th className="r">p95</th>
                <th className="r">Spend</th>
              </tr>
            </thead>
            <tbody>
              {d.prompts.map((p) => (
                <tr key={`${p.prompt_id}@${p.prompt_version}`}>
                  <th scope="row">
                    <Link href={`/prompts/${p.prompt_id}`}>{p.prompt}</Link>
                  </th>
                  <td className="nw">
                    v{p.prompt_version}{' '}
                    {p.live && (
                      <Badge tone="good" icon="●">
                        live
                      </Badge>
                    )}
                  </td>
                  <td className="r">{fmtInt(p.requests)}</td>
                  <td className="r">{fmtMs(p.p95_ms)}</td>
                  <td className="r">{formatInr(p.cost_mc)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
