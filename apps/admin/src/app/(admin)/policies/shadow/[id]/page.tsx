import type { ShadowSide } from '@tomato/analytics';
import { formatInr } from '@tomato/shared';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { CompareAnswers } from '@/components/shadow-forms.tsx';
import { Badge, Card, Empty, fmtInt, fmtMs, fmtPct, Tile } from '@/components/ui.tsx';
import { AutoRefresh, ConfirmAction, LocalTime } from '@/components/widgets.tsx';
import { requireUser } from '@/lib/auth.ts';
import { getTeam } from '@/lib/data.ts';
import { getShadowTest, shadowReportOf } from '@/lib/shadow.ts';

export const metadata: Metadata = { title: 'Shadow test' };

const sum = (l: ShadowSide[], f: (s: ShadowSide) => number): number => l.reduce((n, s) => n + Number(f(s)), 0);

export default async function ShadowTestPage({ params }: { params: Promise<{ id: string }> }) {
  const { role } = await requireUser();
  const t = await getShadowTest((await params).id);
  if (!t) notFound();
  const [r, team] = await Promise.all([shadowReportOf(t), getTeam(t.team_id)]);
  const of = (outcome: string) => r.outcomes.filter((o) => o.outcome === outcome).reduce((n, o) => n + Number(o.n), 0);
  const sides = r.sides ?? [];
  const votes = r.votes.real + r.votes.shadow + r.votes.same;
  return (
    <>
      <div className="head">
        <div>
          <h1>
            {t.team} on {t.model} {t.running ? <Badge tone="info" icon="●">Running</Badge> : <Badge>Ended</Badge>}
          </h1>
          <p className="muted small">
            <Link href="/policies/shadow">Shadow tests</Link> · {t.percent}% of the requests of <Link href={`/teams/${t.team_id}`}>{t.team}</Link> · {t.running ? 'ends' : 'ended'} <LocalTime at={t.ended_at ?? t.ends_at} />
          </p>
        </div>
        <div className="row">
          {t.running && <AutoRefresh seconds={10} />}
          {t.running && (
            <ConfirmAction
              label="End test"
              title="End this shadow test?"
              text="No more copies are made in about a second. The report stays."
              confirm="End test"
              method="DELETE"
              path={`/api/admin/shadow/${t.id}`}
              tone="danger"
              done="Shadow test ended"
              disabled={role !== 'admin'}
            />
          )}
        </div>
      </div>
      <div className="tiles">
        <Tile label="Copies compared" value={fmtInt(of('ok'))} />
        <Tile label="Failed" value={fmtInt(of('failed'))} sub="only the copy, never the real request" />
        <Tile label="Skipped" value={fmtInt(of('skipped'))} sub="to protect real traffic or the limit" />
        <Tile label="Spent today" value={r.spent_today_mc === null ? '–' : formatInr(r.spent_today_mc)} sub={`of ${formatInr(t.daily_limit_mc)}, paid by the platform`} />
      </div>
      <Card title={`Compared with ${t.model}`} flush>
        {sides.length === 0 ? <Empty>No data yet. A copy appears here a few seconds after the real answer.</Empty> : <Sides sides={sides} candidate={t.model} />}
        {sides.length > 0 && (
          <p style={{ padding: 14 }}>
            If all of these {fmtInt(sum(sides, (s) => s.copies))} requests had gone to <b>{t.model}</b>, they would have cost <b>{formatInr(sum(sides, (s) => s.shadow_cost_mc))}</b> in place of <b>{formatInr(sum(sides, (s) => s.real_cost_mc))}</b>.
          </p>
        )}
        <p className="muted small" style={{ padding: '0 14px 14px' }}>
          A copy runs a moment after the real call and has no retries, so the comparison of speed is close and not exact. Few requests say little.
        </p>
      </Card>
      {r.outcomes.some((o) => o.outcome !== 'ok') && (
        <Card title="Failed and skipped" flush>
          <div className="scroll">
            <table>
              <tbody>
                {r.outcomes
                  .filter((o) => o.outcome !== 'ok')
                  .map((o) => (
                    <tr key={`${o.outcome}/${o.reason}`}>
                      <th scope="row">{o.outcome === 'failed' ? <Badge tone="warn">failed</Badge> : <Badge>skipped</Badge>}</th>
                      <td>{o.reason}</td>
                      <td className="r num">{fmtInt(Number(o.n))}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
      <Card title="What people say">
        <p>
          {votes === 0
            ? 'Nobody has compared answers yet.'
            : `${votes === 1 ? '1 comparison' : `${fmtInt(votes)} comparisons`}: ${fmtInt(r.votes.shadow)} for ${t.model}, ${fmtInt(r.votes.real)} for the real answer, ${fmtInt(r.votes.same)} about the same.`}
        </p>
        <p className="muted small">Numbers do not show whether an answer is good. People do, and they vote before they see the names.</p>
      </Card>
      {team && !team.team.payload_logging ? (
        <p className="note">This team does not store answers, so there is nothing to compare side by side.</p>
      ) : role === 'viewer' ? (
        <p className="muted small">An editor or admin can compare answers here.</p>
      ) : (
        <CompareAnswers testId={t.id} />
      )}
    </>
  );
}

function Sides({ sides, candidate }: { sides: ShadowSide[]; candidate: string }) {
  const pct = (n: number, of: number) => (Number(of) === 0 ? '–' : fmtPct(Number(n) / Number(of)));
  return (
    <div className="scroll">
      <table>
        <thead>
          <tr>
            <th>Real model</th>
            <th className="r">Copies</th>
            <th>Side</th>
            <th className="r">p50 / p95</th>
            <th className="r">Tokens out</th>
            <th className="r">Cost per request</th>
            <th className="r">Valid JSON</th>
            <th className="r">Same tools</th>
          </tr>
        </thead>
        <tbody>
          {sides.flatMap((s) => {
            const id = `${s.real_model}/${s.stream}`;
            const n = Number(s.copies);
            return [
              <tr key={`${id}/real`}>
                <th scope="row" rowSpan={2}>
                  {s.real_model}
                  <div className="muted small">{s.stream ? 'streams, first content' : 'whole answers'}</div>
                </th>
                <td className="r num" rowSpan={2}>
                  {fmtInt(n)}
                </td>
                <td className="nw">real</td>
                <td className="r num nw">
                  {fmtMs(s.real_p50_ms)} / {fmtMs(s.real_p95_ms)}
                </td>
                <td className="r num">{fmtInt(s.real_tokens_out)}</td>
                <td className="r num nw">{formatInr(Number(s.real_cost_mc) / n)}</td>
                <td className="r num">{pct(s.real_json_valid, s.json_asked)}</td>
                <td className="r num" rowSpan={2}>
                  {pct(s.same_tools, s.tools_asked)}
                </td>
              </tr>,
              <tr key={`${id}/shadow`}>
                <td className="nw">{candidate}</td>
                <td className="r num nw">
                  {fmtMs(s.shadow_p50_ms)} / {fmtMs(s.shadow_p95_ms)}
                </td>
                <td className="r num">{fmtInt(s.shadow_tokens_out)}</td>
                <td className="r num nw">{formatInr(Number(s.shadow_cost_mc) / n)}</td>
                <td className="r num">{pct(s.shadow_json_valid, s.json_asked)}</td>
              </tr>,
            ];
          })}
        </tbody>
      </table>
    </div>
  );
}
