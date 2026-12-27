import type { SplitSide } from '@tomato/analytics';
import { formatInr } from '@tomato/shared/money';
import Link from 'next/link';
import { type AbReport, ENOUGH } from '@/lib/ab-report.ts';
import type { AbTest } from '@/lib/ab-tests.ts';
import type { ModelChoices, PolicyView } from '@/lib/policies.ts';
import { RANGES } from '@/lib/ranges.ts';
import { NewAbTest } from './policy-form.tsx';
import { Badge, Card, Empty, fmtInt, fmtMs, fmtPct } from './ui.tsx';
import { ConfirmAction, QuerySelect } from './widgets.tsx';

const share = (n: number, of: number): string => (of === 0 ? '–' : `${fmtInt(n)} (${fmtPct(n / of)})`);
/** 50th and 95th percentile in one cell. */
const times = (p50: number | null, p95: number | null): string => (p50 === null ? '–' : `${fmtMs(p50)} / ${fmtMs(p95)}`);

const ROWS: [string, (s: SplitSide) => string][] = [
  ['Requests on this side', (s) => fmtInt(s.requests)],
  ['Answered by its own model', (s) => share(s.own, s.requests)],
  ['Failed (status 500 and above)', (s) => share(s.errors, s.requests)],
  ['Fell back to another provider', (s) => share(s.fallbacks, s.requests)],
  ['Answered from the cache', (s) => share(s.cache_hits, s.requests)],
  ['First byte of streams, p50 / p95', (s) => times(s.stream_p50_ms, s.stream_p95_ms)],
  ['Whole answer without streaming, p50 / p95', (s) => times(s.full_p50_ms, s.full_p95_ms)],
  ['Tokens out per request', (s) => (s.tokens_out === null ? '–' : fmtInt(s.tokens_out))],
  ['Cost per request', (s) => (s.cost_mc === null ? '–' : formatInr(s.cost_mc))],
];

export function AbReportCard({ policy, report, range, role, choices }: { policy: PolicyView; report: AbReport | null; range: string; role: string; choices: ModelChoices }) {
  const d = policy.definition;
  const running = d.kind === 'split';
  const tests = report?.tests ?? [];
  const shown = tests.find((t) => t.version === report?.version);
  /** The last test has ended, and its winner still leads the policy. An older test has nothing to say about now. */
  const answersNow = shown !== undefined && shown === tests[0] && d.kind === 'ordered' && d.models[0] === shown.winner;
  return (
    <Card
      title={shown ? `A/B test ${shown.n}` : 'A/B tests'}
      flush
      actions={
        <>
          {tests.length > 0 && <QuerySelect name="version" label="Test" value={String(report?.version ?? '')} options={tests.map((t) => ({ value: String(t.version), label: nameOf(t) }))} />}
          <QuerySelect name="range" label="Time range" value={range} options={Object.entries(RANGES).map(([value, r]) => ({ value, label: r.label }))} />
        </>
      }
    >
      {shown && <Outcome t={shown} now={answersNow} spares={d.kind === 'ordered' ? d.models.slice(1) : []} />}
      {!running && (
        <div className="row" style={{ margin: 14 }}>
          <NewAbTest policy={policy} models={choices.models} later={choices.later} disabled={role === 'viewer'} />
        </div>
      )}
      {!report || report.sides.length === 0 || report.sides.every((s) => s.requests === 0) ? (
        <Empty>No data yet. A request appears here a few seconds after its answer.</Empty>
      ) : (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>
                  <span className="sr-only">Measure</span>
                </th>
                {report.sides.map((s) => (
                  <th key={s.arm} className="r">
                    {s.arm}
                    {s.arm === shown?.winner && (
                      <>
                        {' '}
                        <Badge tone="good" icon={answersNow ? '●' : '✓'}>
                          {answersNow ? 'answers now' : 'was chosen'}
                        </Badge>
                      </>
                    )}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {ROWS.map(([label, show]) => (
                <tr key={label}>
                  <th scope="row">{label}</th>
                  {report.sides.map((s) => (
                    <td key={s.arm} className="r num nw">
                      {show(s)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="body stack">
        {report?.sides.some((s) => s.requests > 0 && s.measured < ENOUGH) && (
          <p className="note warn">
            Not enough requests yet: {report.sides.map((s) => `${fmtInt(s.measured)} measured for ${s.arm}`).join(', ')}. Below {ENOUGH} on a side, small differences mean nothing.
          </p>
        )}
        <p className="muted small">
          Speed, tokens and cost count only what a side's own model answered without the cache. Chaos tests are left out. This measures speed, errors and cost. Whether the answers are good needs an <Link href="/evals">eval run</Link>.
        </p>
        <p className="muted small">
          A caller stays on one side as long as it sends the same <span className="mono">X-Tomato-User</span>. Without it, every trace is placed on its own. A changed share or model starts a new test.{shown && ` In traces, test ${shown.n} is policy version ${shown.version}.`}
        </p>
        {policy.definition.kind === 'split' && shown?.state === 'running' && (
          <div className="row">
            {policy.definition.arms.map(({ model }) => (
              <ConfirmAction
                key={model}
                label={`Use ${model} for everyone`}
                title={`End the test with ${model}?`}
                text={`Every team on this policy gets ${model} first in about a second, and the other model stays as its spare. The numbers stay here.`}
                confirm="End the test"
                path={`/api/admin/policies/${policy.id}/end`}
                body={{ model, expected_revision: policy.revision }}
                tone="primary"
                done="Test ended"
                disabled={role === 'viewer'}
              />
            ))}
          </div>
        )}
      </div>
    </Card>
  );
}

const nameOf = (t: AbTest): string => `Test ${t.n}: ${t.arms.map((a) => `${a.model} ${a.percent}%`).join(' / ')}${t.state === 'running' ? ' (running)' : ''}`;

/** What became of the test on the screen, not of the newest one. */
function Outcome({ t, now, spares }: { t: AbTest; now: boolean; spares: string[] }) {
  if (t.state === 'running') return null;
  return (
    <p className={`note ${now ? 'good' : ''}`} style={{ margin: 14 }}>
      {now ? (
        <>
          This test has ended. <b>{t.winner}</b> now answers everyone on this policy.{spares.length > 0 && ` ${spares.join(', then ')} only steps in when it fails.`}
        </>
      ) : t.winner ? (
        <>
          This test has ended, and <b>{t.winner}</b> was chosen. The policy has changed since then.
        </>
      ) : (
        'This test was replaced by other settings before a model was chosen.'
      )}
    </p>
  );
}
