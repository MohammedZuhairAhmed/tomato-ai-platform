import { byPromptVersion } from '@tomato/analytics';
import { formatInr } from '@tomato/shared';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Suspense } from 'react';
import { PackCard } from '@/components/pack-card.tsx';
import { AddVersion, EditDescription, Promote, Revoke } from '@/components/prompt-forms.tsx';
import { Badge, Card, Empty, errorRateOf, fmtInt, fmtMs, fmtPct, Unavailable } from '@/components/ui.tsx';
import { ConfirmAction, LocalTime, QuerySelect } from '@/components/widgets.tsx';
import { requireUser } from '@/lib/auth.ts';
import { ch } from '@/lib/clients.ts';
import { evalModels, getPrompt, type PromptDetail } from '@/lib/data.ts';
import { diffLines } from '@/lib/diff.ts';
import { getPack } from '@/lib/packs.ts';
import { parseRange } from '@/lib/ranges.ts';

export const metadata: Metadata = { title: 'Prompt' };

export default async function PromptPage({
  params, searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ from?: string; to?: string }>;
}) {
  const { role } = await requireUser();
  const p = await getPrompt((await params).id);
  if (!p) notFound();
  const [pack, models] = await Promise.all([getPack(p.id), evalModels(p.team_id)]);
  const q = await searchParams;
  const live = p.versions.find((v) => v.version === p.live_version);
  // By default: what would change if the newest version replaced the live one.
  const newest = p.versions[0];
  const to = p.versions.find((v) => v.version === Number(q.to)) ?? newest;
  const from = p.versions.find((v) => v.version === Number(q.from)) ?? (live && live !== to ? live : (p.versions.find((v) => v !== to) ?? to));
  return (
    <>
      <div className="head">
        <div>
          <h1>{p.name}</h1>
          <div className="muted small row">
            {p.description} <EditDescription promptId={p.id} description={p.description} disabled={role === 'viewer'} />
          </div>
        </div>
        <div className="row">
          {p.critical && <Badge tone="info">eval gate required</Badge>}
          <AddVersion promptId={p.id} from={(live ?? newest)?.template ?? ''} disabled={role === 'viewer'} />
          <ConfirmAction
            label="Roll back"
            title="Roll back to the previous live version?"
            text="The version that was live before this one becomes live again. It skips the eval gate because it was already live."
            confirm="Roll back"
            path={`/api/admin/prompts/${p.id}/rollback`}
            body={{ expected_revision: p.revision }}
            reason="optional"
            done="Rolled back"
            disabled={role === 'viewer' || !p.events.some((e) => e.action === 'promote' && e.from_version !== null)}
          />
        </div>
      </div>
      <PackCard promptId={p.id} critical={p.critical} pack={pack} variables={newest?.variables ?? []} models={models.usable} role={role} />
      <div className="grid2">
        <Versions p={p} role={role} />
        <div className="stack" style={{ gap: 16 }}>
          {from && to && <Diff p={p} from={from} to={to} />}
          <Suspense fallback={<div className="skeleton" role="status" aria-label="Loading traffic" />}>
            <Traffic id={p.id} live={p.live_version} />
          </Suspense>
        </div>
      </div>
      <History p={p} />
    </>
  );
}

function Versions({ p, role }: { p: PromptDetail; role: string }) {
  return (
    <Card title="Versions" flush>
      {p.versions.map((v) => {
        const isLive = v.version === p.live_version;
        const gate = p.gates[v.version];
        return (
          <article key={v.version} className={`version ${isLive ? 'live' : ''}`}>
            <div className="head">
              <div className="row">
                <h3>Version {v.version}</h3>
                {isLive && (
                  <Badge tone="good" icon="●">
                    live
                  </Badge>
                )}
                {v.revoked && (
                  <Badge tone="bad" icon="✕">
                    revoked, {v.revoked.mode}
                  </Badge>
                )}
                {gate?.required && (
                  <Badge tone={gate.passed ? 'good' : 'warn'} icon={gate.passed ? '✓' : '!'}>
                    {gate.passed ? 'gate passed' : 'gate not passed'}
                  </Badge>
                )}
              </div>
              <div className="row">
                {!isLive && !v.revoked && (
                  <>
                    <Promote promptId={p.id} version={v.version} liveVersion={p.live_version} revision={p.revision} gate={gate} role={role} />
                    <Revoke promptId={p.id} version={v.version} disabled={role !== 'admin'} />
                  </>
                )}
                {v.revoked && (
                  <ConfirmAction
                    label="Un-revoke"
                    title={`Un-revoke version ${v.version}?`}
                    text="Callers pinned to it are served again. It does not become live."
                    confirm="Un-revoke"
                    path={`/api/admin/prompts/${p.id}/unrevoke`}
                    body={{ version: v.version }}
                    reason="required"
                    done={`Version ${v.version} is available again`}
                    disabled={role !== 'admin'}
                  />
                )}
              </div>
            </div>
            <p className="muted small">
              <LocalTime at={v.created_at} /> by {v.created_by}
              {v.notes && ` · ${v.notes}`}
            </p>
            {gate?.required && !gate.passed && <p className="small">{gate.reason}.</p>}
            {v.revoked?.migration_note && <p className="small">Migration note: {v.revoked.migration_note}</p>}
            <details>
              <summary className="small">Template{v.variables.length > 0 && ` · ${v.variables.join(', ')}`}</summary>
              <pre className="note" style={{ marginTop: 6 }}>
                {v.template}
              </pre>
            </details>
          </article>
        );
      })}
    </Card>
  );
}

function Diff({ p, from, to }: { p: PromptDetail; from: PromptDetail['versions'][number]; to: PromptDetail['versions'][number] }) {
  const options = p.versions.map((v) => ({ value: String(v.version), label: `v${v.version}${v.version === p.live_version ? ' (live)' : ''}` }));
  const lines = diffLines(from.template, to.template);
  const mark = { same: ' ', add: '+', remove: '−' } as const;
  return (
    <Card
      title="Compare"
      actions={
        <>
          <QuerySelect name="from" label="Compare from" value={String(from.version)} options={options} />
          <span aria-hidden="true">→</span>
          <QuerySelect name="to" label="Compare to" value={String(to.version)} options={options} />
        </>
      }
    >
      {lines.every((l) => l.kind === 'same') ? (
        <p className="muted">{from.version === to.version ? 'Pick two different versions to compare.' : 'These versions have the same text.'}</p>
      ) : (
        <div className="diff">
          {lines.map((l, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the list is static, and lines can repeat
            <div key={i} className={l.kind}>
              <span>{mark[l.kind]}</span>
              <span>{l.text || ' '}</span>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

async function Traffic({ id, live }: { id: string; live: number | null }) {
  const range = parseRange('24h');
  const rows = await byPromptVersion(ch(), { from: range.from, to: range.to, promptId: id }).catch(() => null);
  return (
    <Card title="Traffic by version, last 24 hours" flush={rows !== null}>
      {rows === null ? (
        <Unavailable what="The trace store (ClickHouse)" />
      ) : rows.length === 0 ? (
        <Empty>No requests used this prompt in the last 24 hours.</Empty>
      ) : (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Version</th>
                <th className="r">Requests</th>
                <th className="r">Errors</th>
                <th className="r">p95</th>
                <th className="r">Spend</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.prompt_version}>
                  <th scope="row" className="nw">
                    v{r.prompt_version}{' '}
                    {r.prompt_version === live && (
                      <Badge tone="good" icon="●">
                        live
                      </Badge>
                    )}
                  </th>
                  <td className="r">{fmtInt(r.requests)}</td>
                  <td className="r">{fmtPct(errorRateOf(r))}</td>
                  <td className="r">{fmtMs(r.p95_ms)}</td>
                  <td className="r">{formatInr(r.cost_mc)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

const describe = (e: PromptDetail['events'][number]): string => {
  if (e.action === 'create') return `Created with version ${e.to_version}`;
  if (e.action === 'revoke') return `Revoked version ${e.from_version} (${e.mode})`;
  if (e.action === 'unrevoke') return `Un-revoked version ${e.to_version}`;
  const verb = e.action === 'promote' ? 'Promoted' : 'Rolled back to';
  return `${verb} version ${e.to_version}${e.from_version === null ? '' : ` (was ${e.from_version})`}`;
};

function History({ p }: { p: PromptDetail }) {
  return (
    <Card title="History" flush>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>When</th>
              <th>What</th>
              <th>Who</th>
              <th>Reason</th>
            </tr>
          </thead>
          <tbody>
            {p.events.map((e) => (
              <tr key={e.id}>
                <td className="nw">
                  <LocalTime at={e.at} />
                </td>
                <td>
                  {describe(e)}{' '}
                  {e.mode === 'gate_overridden' && (
                    <Badge tone="warn" icon="!">
                      gate overridden
                    </Badge>
                  )}{' '}
                  {e.eval_run_id && <Link href={`/evals/${e.eval_run_id}`}>eval run</Link>}
                </td>
                <td className="wrap">{e.actor}</td>
                <td className="wrap">{e.reason || <span className="muted">–</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}
