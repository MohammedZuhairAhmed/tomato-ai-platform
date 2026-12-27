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
import { type Tally, tally } from '@/lib/eval-progress.ts';
import { bestVersion } from '@/lib/eval-winner.ts';

export const metadata: Metadata = { title: 'Eval run' };

export default async function EvalRunPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ show?: string }> }) {
  const { role } = await requireUser();
  const run = await getRun((await params).id);
  if (!run) notFound();
  const prompt = await getPrompt(run.prompt_id);
  const running = isOpen(run);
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
          {running && <AutoRefresh seconds={2} />}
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

const answersOf = (run: RunDetail, version: number, model?: string) => run.results.filter((r) => r.version === version && (!model || r.model === model));
const isOpen = (run: RunDetail): boolean => run.status === 'queued' || run.status === 'running';

/** The place of a value that is still to come. A run that stopped has a dash there. */
const Waiting = ({ open, what, pill = false }: { open: boolean; what: string; pill?: boolean }) =>
  open ? (
    <span className={`shimmer ${pill ? 'pill' : ''}`}>
      <span className="sr-only">{what}: waiting</span>
    </span>
  ) : (
    <span className="muted">–</span>
  );

const Passed = ({ t, open }: { t: Tally; open: boolean }) =>
  t.answered === t.total ? (
    <>
      <b>
        {t.passed}/{t.total}
      </b>{' '}
      ({fmtPct(t.total ? t.passed / t.total : 0)})
    </>
  ) : (
    <>
      <Waiting open={open} what="Passed" /> <span className="muted small">{t.answered}/{t.total} answered</span>
    </>
  );

const MustPass = ({ t, open }: { t: Tally['must']; open: boolean }) => (
  <>
    {t.answered === t.total ? `${t.passed}/${t.total}` : <Waiting open={open} what="Must pass" />}{' '}
    {t.passed < t.answered && (
      <Badge tone="bad" icon="✕">
        failed
      </Badge>
    )}
  </>
);

function Summary({ run, live, children }: { run: RunDetail; live: number | null; children: (version: number) => React.ReactNode }) {
  const open = isOpen(run);
  const best = run.summary && bestVersion(run.summary);
  const versions = run.versions.toSorted((a, b) => a - b);
  const models = run.models.toSorted();
  return (
    <>
      <Card title="Results" flush>
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Version</th>
                <th>Passed</th>
                <th>Must pass</th>
                <th className="r">Cost per case</th>
                <th className="r">Errors</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {versions.map((v) => {
                const t = tally(answersOf(run, v), run.cases, models.length);
                const complete = t.answered === t.total;
                return (
                  <tr key={v} className="result-row">
                    <th scope="row" className="nw">
                      v{v}{' '}
                      {v === best && (
                        <Badge tone="info" icon="★">
                          best
                        </Badge>
                      )}{' '}
                      {v === live && (
                        <Badge tone="good" icon="●">
                          live
                        </Badge>
                      )}
                    </th>
                    <td className="nw">
                      <Passed t={t} open={open} />
                    </td>
                    <td className="nw">
                      <MustPass t={t.must} open={open} />
                    </td>
                    <td className="r nw">{complete && t.meanCostMc !== null ? <Cost mc={t.meanCostMc} /> : <Waiting open={open} what="Cost per case" />}</td>
                    <td className="r">{complete ? t.errors : <Waiting open={open} what="Errors" />}</td>
                    <td className="r">{v === best && v !== live && children(v)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>
      <Card title="By model" flush>
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Model</th>
                {versions.map((v) => (
                  <th key={v}>Version {v}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {models.map((m) => (
                <tr key={m}>
                  <th scope="row" className="nw">
                    {m}
                  </th>
                  {versions.map((v) => {
                    const t = tally(answersOf(run, v, m), run.cases, 1);
                    const s = run.summary?.find((x) => x.version === v && x.model === m);
                    return (
                      <td key={v} className="nw model-cell">
                        <div>
                          <Passed t={t} open={open} />
                        </div>
                        <div className="small muted">{s ? `p50 ${fmtMs(s.p50_ms)} · p95 ${fmtMs(s.p95_ms)}` : <Waiting open={open} what="Speed" />}</div>
                        <div className="small muted">{s ? `${formatInr(s.mean_cost_mc)} per case` : <Waiting open={open} what="Cost per case" />}</div>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </>
  );
}

const Cost = ({ mc }: { mc: number }) => (
  <>
    {formatInr(mc)} <span className="muted small">{fmtCredits(mc)}</span>
  </>
);

/** One column for each version and model, versions side by side. All cases are there from the start, and each answer fills its place. */
function Cases({ run, onlyFailed, live }: { run: RunDetail; onlyFailed: boolean; live: number | null }) {
  const open = isOpen(run);
  const versions = run.versions.toSorted((a, b) => a - b);
  const models = run.models.toSorted();
  const columns = { '--columns': `minmax(220px, 1fr) ${versions.map(() => `repeat(${models.length}, 88px)`).join(' ')}`, '--matrix-width': `${248 + versions.length * models.length * 88}px` } as React.CSSProperties;
  const byCase = Map.groupBy(run.results, (r) => r.case_id);
  const cases = onlyFailed ? run.cases.filter((c) => byCase.get(c.id)?.some((r) => !r.passed)) : run.cases;
  return (
    <Card
      title="Cases"
      flush
      actions={
        <nav className="seg" aria-label="Filter cases">
          <Link href="?" aria-current={!onlyFailed} scroll={false}>
            All {run.cases.length}
          </Link>
          <Link href="?show=failed" aria-current={onlyFailed} scroll={false}>
            With a failure
          </Link>
        </nav>
      }
    >
      {cases.length === 0 && <Empty>{!onlyFailed ? 'No cases.' : open ? 'No case failed so far.' : 'No case failed.'}</Empty>}
      {cases.length > 0 && (
        <div className="scroll">
          <div className={`cases matrix ${open ? 'filling' : ''}`} style={columns}>
            <div className="matrix-row matrix-head">
              <span className="muted small">Open a case to see the answers and why it failed</span>
              {versions.map((v) => {
                const t = tally(answersOf(run, v), run.cases, models.length);
                return (
                  <span key={v} className="matrix-version" style={{ gridColumn: `span ${models.length}` }}>
                    <b className="nw">Version {v}</b>{' '}
                    {v === live && (
                      <Badge tone="good" icon="●">
                        live
                      </Badge>
                    )}
                    <span className="muted small case-question">{t.answered === t.total ? `${t.passed} of ${t.total} passed` : `${t.answered} of ${t.total} answered`}</span>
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
            {cases.map((c) => (
              <Case key={c.id} c={c} rows={byCase.get(c.id) ?? []} versions={versions} models={models} open={open} />
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}

const fmtCases = (n: number): string => `${n} ${n === 1 ? 'case' : 'cases'}`;

function Case({ c, rows, versions, models, open }: { c: RunDetail['cases'][number]; rows: RunDetail['results']; versions: number[]; models: string[]; open: boolean }) {
  return (
    <details className="case">
      <summary className="matrix-row">
        <span>
          <b>{c.name}</b> {c.critical && <Badge tone="warn">must pass</Badge>}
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
                  <Waiting open={open} what={`version ${v} on ${m}`} pill />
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
        {rows.length === 0 && <p className="muted">No answer yet.</p>}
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
