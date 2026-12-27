import { formatInr } from '@tomato/shared';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { describeChecks } from '@/components/pack-card.tsx';
import { Promote } from '@/components/prompt-forms.tsx';
import { RunStatus } from '@/components/run-status.tsx';
import { Badge, Card, Empty, fmtCredits, fmtMs, fmtPct } from '@/components/ui.tsx';
import { AutoRefresh, ConfirmAction, LocalTime } from '@/components/widgets.tsx';
import { requireUser } from '@/lib/auth.ts';
import { getPrompt, getRun, type RunDetail } from '@/lib/data.ts';
import type { PackView } from '@/lib/packs.ts';
import { bestVersion } from '@/lib/eval-winner.ts';

export const metadata: Metadata = { title: 'Eval run' };

export default async function EvalRunPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ show?: string }> }) {
  const { role } = await requireUser();
  const run = await getRun((await params).id);
  if (!run) notFound();
  const prompt = await getPrompt(run.prompt_id);
  const running = run.status === 'queued' || run.status === 'running';
  const onlyFailed = (await searchParams).show === 'failed';
  return (
    <>
      <div className="head">
        <div>
          <h1>
            {run.prompt}: {run.versions.map((v) => `v${v}`).join(' vs ')}
          </h1>
          <p className="muted small">
            {run.dataset}
            {run.pack_revision !== null && `, revision ${run.pack_revision}`} · started <LocalTime at={run.created_at.toISOString()} /> by {run.created_by}
          </p>
        </div>
        <div className="row">
          {running && <AutoRefresh seconds={3} />}
          <RunStatus run={run} />
          <Link className="button" href={`/prompts/${run.prompt_id}`}>
            Open prompt
          </Link>
        </div>
      </div>
      {run.error && <p className="note bad">{run.error}</p>}
      {run.status === 'failed' && (
        <div className="row">
          <ConfirmAction
            label="Continue the run"
            title="Continue this run?"
            text={`${run.done} of ${run.total} answers are stored and are not paid for again. Only the rest is asked.`}
            confirm="Continue"
            path={`/api/admin/evals/runs/${run.id}/continue`}
            done="The run goes on"
            disabled={role === 'viewer'}
          />
        </div>
      )}
      <Summary run={run} live={prompt?.live_version ?? null}>
        {(version) =>
          prompt && (
            <Promote
              label={`Promote v${version}`}
              promptId={prompt.id}
              version={version}
              liveVersion={prompt.live_version}
              revision={prompt.revision}
              gate={prompt.gates[version]}
              role={role}
            />
          )
        }
      </Summary>
      <Cases run={run} onlyFailed={onlyFailed} live={prompt?.live_version ?? null} />
    </>
  );
}

function Summary({ run, live, children }: { run: RunDetail; live: number | null; children: (version: number) => React.ReactNode }) {
  if (!run.summary) {
    return <Card title="Results">{run.status === 'failed' ? 'This run did not finish.' : 'The comparison appears here when every case has run.'}</Card>;
  }
  const best = bestVersion(run.summary);
  const rows = run.summary.toSorted((a, b) => a.model.localeCompare(b.model) || a.version - b.version);
  return (
    <Card title="Results" flush>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>Version</th>
              <th>Model</th>
              <th className="r">Accuracy</th>
              <th className="r">Must pass</th>
              <th className="r">p50</th>
              <th className="r">p95</th>
              <th className="r">Cost per case</th>
              <th className="r">Errors</th>
              <th>
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => {
              const firstOfVersion = rows.find((r) => r.version === s.version) === s;
              return (
                <tr key={`${s.version}/${s.model}`}>
                  <th scope="row" className="nw">
                    v{s.version}{' '}
                    {s.version === best && (
                      <Badge tone="info" icon="★">
                        best
                      </Badge>
                    )}{' '}
                    {s.version === live && (
                      <Badge tone="good" icon="●">
                        live
                      </Badge>
                    )}
                  </th>
                  <td className="nw">{s.model}</td>
                  <td className="r">
                    <b>
                      {s.passed}/{s.total}
                    </b>{' '}
                    ({fmtPct(s.accuracy)})
                  </td>
                  <td className="r">
                    {s.critical_passed}/{s.critical_total}
                    {s.critical_passed < s.critical_total && (
                      <>
                        {' '}
                        <Badge tone="bad" icon="✕">
                          failed
                        </Badge>
                      </>
                    )}
                  </td>
                  <td className="r">{fmtMs(s.p50_ms)}</td>
                  <td className="r">{fmtMs(s.p95_ms)}</td>
                  <td className="r">
                    {formatInr(s.mean_cost_mc)}
                    <div className="muted small">{fmtCredits(s.mean_cost_mc)}</div>
                  </td>
                  <td className="r">{s.errors}</td>
                  <td className="r">{s.version === best && s.version !== live && firstOfVersion && children(s.version)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

/** One column for each version and model, versions side by side, so that a look down shows which version is better. */
function Cases({ run, onlyFailed, live }: { run: RunDetail; onlyFailed: boolean; live: number | null }) {
  // Those that must pass come first. They decide.
  const all = [...Map.groupBy(run.results, (r) => r.case_id).values()].sort((a, b) => Number(b[0]?.critical) - Number(a[0]?.critical));
  const versions = run.versions.toSorted((a, b) => a - b);
  const models = run.models.toSorted();
  const columns = { '--columns': `minmax(220px, 1fr) ${versions.map(() => `repeat(${models.length}, 104px)`).join(' ')}`, '--matrix-width': `${250 + versions.length * models.length * 104}px` } as React.CSSProperties;
  const cases = onlyFailed ? all.filter((rows) => rows.some((r) => !r.passed)) : all;
  return (
    <Card
      title="Cases"
      flush
      actions={
        <nav className="seg" aria-label="Filter cases">
          <Link href="?" aria-current={!onlyFailed} scroll={false}>
            All {all.length}
          </Link>
          <Link href="?show=failed" aria-current={onlyFailed} scroll={false}>
            With a failure
          </Link>
        </nav>
      }
    >
      {cases.length === 0 && <Empty>{onlyFailed && all.length ? 'No case failed.' : 'No results yet.'}</Empty>}
      {cases.length > 0 && (
        <div className="scroll">
          <div className="cases matrix" style={columns}>
            <div className="matrix-row matrix-head">
              <span className="muted small">Open a case to see the answers and why it failed</span>
              {versions.map((v) => {
                const mine = run.results.filter((x) => x.version === v);
                return (
                  <span key={v} className="matrix-version" style={{ gridColumn: `span ${models.length}` }}>
                    <b>Version {v}</b>{' '}
                    {v === live && (
                      <Badge tone="good" icon="●">
                        live
                      </Badge>
                    )}
                    <span className="muted small">
                      {' '}
                      {mine.filter((x) => x.passed).length} of {mine.length} passed
                    </span>
                  </span>
                );
              })}
            </div>
            <div className="matrix-row matrix-models small muted">
              <span>{fmtCases(cases.length)}</span>
              {versions.flatMap((v) =>
                models.map((m, i) => (
                  <span key={`${v}/${m}`} className={i === 0 ? 'matrix-first' : ''}>
                    {m}
                  </span>
                )),
              )}
            </div>
            {cases.map((rows) => (
              <Case key={rows[0]?.case_id} rows={rows} versions={versions} models={models} />
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}

const fmtCases = (n: number): string => `${n} ${n === 1 ? 'case' : 'cases'}`;

function Case({ rows, versions, models }: { rows: RunDetail['results']; versions: number[]; models: string[] }) {
  const c = rows[0];
  if (!c) return null;
  return (
    <details className="case">
      <summary className="matrix-row">
        <span>
          <b>{c.case_name}</b> {c.critical && <Badge tone="warn">must pass</Badge>}
          <span className="muted small case-question">{c.question}</span>
        </span>
        {versions.flatMap((v) =>
          models.map((m, i) => {
            const one = rows.find((x) => x.version === v && x.model === m);
            return (
              <span key={`${v}/${m}`} className={`matrix-cell ${i === 0 ? 'matrix-first' : ''}`}>
                {one ? (
                  <Badge tone={one.passed ? 'good' : 'bad'} icon={one.passed ? '✓' : '✕'}>
                    {one.passed ? 'pass' : one.error ? 'error' : 'fail'}
                    <span className="sr-only">
                      {' '}
                      version {v} on {m}
                    </span>
                  </Badge>
                ) : (
                  <span className="muted">–</span>
                )}
              </span>
            );
          }),
        )}
      </summary>
      <div className="detail">
        {c.messages.map((m, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the list is static
          <p key={i}>
            <span className="muted">{i === c.messages.length - 1 ? 'Question' : m.role}:</span> {m.content}
          </p>
        ))}
        <p>
          {c.expected_decision ? (
            <>
              <span className="muted">Expected decision:</span> <code>{c.expected_decision}</code>
            </>
          ) : (
            <span className="muted wrap">Expected: {describeChecks(c.expected as PackView['cases'][number]['expect']).join(' · ')}</span>
          )}
        </p>
        <div className="grid2">
          {rows.map((r) => (
            <div key={`${r.version}/${r.model}`} className="card">
              <div className="body">
                <div className="head">
                  <h3>
                    v{r.version} on {r.model}
                  </h3>
                  <span className="small muted num">
                    {fmtMs(r.latency_ms)} · {formatInr(r.cost_mc)} {r.trace_id && <Link href={`/traces/${r.trace_id}`}>trace</Link>}
                  </span>
                </div>
                {c.expected_decision && (
                  <p>
                    <span className="muted">Decision:</span> <code>{r.decision ?? 'none'}</code>
                  </p>
                )}
                {r.tool_calls.length > 0 && (
                  <details>
                    <summary className="small">
                      {r.tool_calls.length} tool {r.tool_calls.length === 1 ? 'call' : 'calls'}: {r.tool_calls.map((t) => t.name).join(', ')}
                      {r.tool_calls.some((t) => t.note) && (
                        <>
                          {' '}
                          <Badge tone="warn" icon="!">
                            no result
                          </Badge>
                        </>
                      )}
                    </summary>
                    <ul className="scores">
                      {r.tool_calls.map((t, i) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: the list is static, and calls can repeat
                        <li key={i} className="wrap">
                          <code>
                            {t.name}({JSON.stringify(t.args)})
                          </code>{' '}
                          <span className="muted">→ {JSON.stringify(t.result)}</span>
                          {t.note && <span className="no"> {t.note}</span>}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
                <ul className="scores">
                  {Object.entries(r.scores).map(([name, s]) => (
                    <li key={name}>
                      <span className={s.pass ? 'ok' : 'no'}>{s.pass ? '✓' : '✕'}</span> {name}
                      {s.detail && <span className="muted">: {s.detail}</span>}
                    </li>
                  ))}
                </ul>
                {r.error ? <p className="note bad">{r.error}</p> : <pre>{r.output}</pre>}
              </div>
            </div>
          ))}
        </div>
      </div>
    </details>
  );
}
