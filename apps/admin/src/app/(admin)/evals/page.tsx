import type { Metadata } from 'next';
import Link from 'next/link';
import { StartRun } from '@/components/eval-start.tsx';
import { RunStatus } from '@/components/run-status.tsx';
import { Card, Empty, fmtPct } from '@/components/ui.tsx';
import { AutoRefresh, LocalTime } from '@/components/widgets.tsx';
import { requireUser } from '@/lib/auth.ts';
import { evalModels, getPrompt, listDatasets, listPrompts, listRuns } from '@/lib/data.ts';

export const metadata: Metadata = { title: 'Evals' };

export default async function EvalsPage({ searchParams }: { searchParams: Promise<{ prompt?: string }> }) {
  const { role } = await requireUser();
  const [runs, datasets, prompts, models] = await Promise.all([listRuns(), listDatasets(), listPrompts(), evalModels()]);
  const wanted = (await searchParams).prompt;
  const selected = prompts.find((p) => p.id === wanted) ?? prompts.find((p) => p.critical) ?? prompts[0];
  const detail = selected ? await getPrompt(selected.id) : null;
  return (
    <>
      <div className="head">
        <h1>Evals</h1>
        {runs.some((r) => r.status === 'queued' || r.status === 'running') && <AutoRefresh seconds={3} />}
      </div>
      {detail && datasets.length > 0 ? (
        <StartRun
          key={detail.id}
          prompts={prompts.map((p) => ({ id: p.id, name: p.name }))}
          promptId={detail.id}
          versions={detail.versions.map((v) => ({ version: v.version, live: v.version === detail.live_version }))}
          datasets={datasets}
          models={models.usable}
          blocked={models.blocked}
          disabled={role === 'viewer'}
        />
      ) : (
        <p className="note">To start a run there must be at least one prompt and one dataset with cases.</p>
      )}
      <Card title="Runs" flush>
        {runs.length === 0 ? (
          <Empty>No runs yet.</Empty>
        ) : (
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>Run</th>
                  <th>Status</th>
                  <th>Best accuracy</th>
                  <th>Dataset</th>
                  <th>Started</th>
                </tr>
              </thead>
              <tbody>
                {runs.map((r) => {
                  const best = r.summary?.toSorted((a, b) => b.accuracy - a.accuracy)[0];
                  return (
                    <tr key={r.id}>
                      <th scope="row">
                        <Link href={`/evals/${r.id}`}>
                          {r.prompt} {r.versions.map((v) => `v${v}`).join(' vs ')}
                        </Link>
                        <div className="muted small">{r.models.join(', ')}</div>
                      </th>
                      <td>
                        <RunStatus run={r} />
                      </td>
                      <td className="nw">
                        {best ? (
                          <>
                            {best.passed}/{best.total} ({fmtPct(best.accuracy)}) <span className="muted small">v{best.version}, {best.model}</span>
                          </>
                        ) : (
                          <span className="muted">–</span>
                        )}
                      </td>
                      <td>{r.dataset}</td>
                      <td className="nw">
                        <LocalTime at={r.created_at.toISOString()} />
                        <div className="muted small">{r.created_by}</div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}
