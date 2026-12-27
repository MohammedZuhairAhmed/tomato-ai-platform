/** "What must pass" on a prompt's page. */
import Link from 'next/link';
import type { PackView } from '@/lib/packs.ts';
import { CaseButton, ImportPack, PackRule } from './pack-forms.tsx';
import { Badge, Card, fmtPct } from './ui.tsx';
import { ConfirmAction } from './widgets.tsx';

/** One line for each check, in words. */
export function describeChecks(expect: PackView['cases'][number]['expect']): string[] {
  const show = (v: unknown): string => {
    if (Array.isArray(v)) return v.map(show).join(', ');
    if (typeof v === 'object' && v !== null) return 'pattern' in v ? `/${String(v.pattern)}/` : JSON.stringify(v);
    return String(v);
  };
  return Object.entries(expect).map(([k, v]) => `${k.replaceAll('_', ' ')}: ${show(v)}`);
}

export function PackCard({ promptId, critical, pack, variables, models, role }: { promptId: string; critical: boolean; pack: PackView | null; variables: string[]; models: string[]; role: string }) {
  const caseProps = { promptId, variables, revision: pack?.revision ?? null, critical, role, hasTools: (pack?.tools.length ?? 0) > 0, generic: pack?.kind !== 'refund_agent' };
  if (!pack) {
    return (
      <Card title="What must pass" actions={<><ImportPack role={role} primary /> <CaseButton {...caseProps} /></>}>
        <p>
          This prompt has no eval pack yet. Download an <a href={`/api/admin/packs/example?prompt=${promptId}`} download="eval-pack.json">example file</a>, write your own cases into it and import it, or add the first case here.
        </p>
        {critical && <p className="note warn">The prompt is critical, so no new version can go live before it has a pack.</p>}
      </Card>
    );
  }
  const must = pack.cases.filter((c) => c.must_pass).length;
  return (
    <Card
      title={
        <>
          What must pass{' '}
          {critical ? (
            <Badge tone="good" icon="✓">
              gate on
            </Badge>
          ) : (
            <Badge>gate off</Badge>
          )}
        </>
      }
      flush
      actions={
        <>
          <Link className="button" href={`/evals?prompt=${promptId}`}>
            Run now
          </Link>
          <CaseButton {...caseProps} />
          <PackRule promptId={promptId} pack={pack} models={models} role={role} />
          <ImportPack role={role} />
          <a className="button" href={`/api/admin/prompts/${promptId}/pack/file`} download="eval-pack.json">
            Export
          </a>
        </>
      }
    >
      <p style={{ padding: '10px 14px', margin: 0 }}>
        {pack.cases.length} cases, {must} of them must pass. Accuracy at least {fmtPct(pack.pass.min_accuracy)}, and at most {fmtPct(pack.pass.tolerance)}
        {pack.pass.or_one_case ? ' or one case' : ''} worse than the live version, on {pack.models.join(' and ')}.{' '}
        <span className="muted">
          {pack.auto_run ? 'A new version starts a run by itself. ' : ''}Revision {pack.revision}
          {pack.team && `, owned by ${pack.team}`}.
        </span>
      </p>
      {/* A long list scrolls by itself, so that the versions below stay near. */}
      <div className="cases" style={{ maxHeight: 460, overflowY: 'auto' }}>
        {pack.cases.map((c) => (
          <details className="case" key={c.id}>
            <summary>
              <span>
                <b>{c.name}</b> {c.must_pass && <Badge tone="warn">must pass</Badge>}
                <span className="muted small case-question">{c.messages.at(-1)?.content}</span>
              </span>
            </summary>
            <div className="detail">
              {c.messages.slice(0, -1).map((m, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: the list is static
                <p key={i}>
                  <span className="muted">{m.role}:</span> {m.content}
                </p>
              ))}
              <ul className="scores">
                {describeChecks(c.expect).map((line) => (
                  <li key={line} className="wrap">
                    {line}
                  </li>
                ))}
              </ul>
              {c.tool_results && c.tool_results.length > 0 && <pre>{JSON.stringify(c.tool_results, null, 2)}</pre>}
              {role !== 'viewer' && (
                <div className="row">
                  <CaseButton {...caseProps} edit={c} />
                  <ConfirmAction
                    label="Retire"
                    title={`Retire ${c.name}?`}
                    text={critical ? 'New runs leave it out. This makes the gate weaker, so it needs an admin and a reason. Old runs still show it.' : 'New runs leave it out. Old runs still show it.'}
                    confirm="Retire"
                    method="DELETE"
                    path={`/api/admin/prompts/${promptId}/pack/cases/${c.id}`}
                    reason={critical ? 'required' : 'optional'}
                    tone="danger"
                    done="Case retired"
                    disabled={critical && role !== 'admin'}
                  />
                </div>
              )}
            </div>
          </details>
        ))}
      </div>
    </Card>
  );
}
