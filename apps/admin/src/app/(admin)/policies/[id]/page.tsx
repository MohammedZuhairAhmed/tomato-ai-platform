import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { AbReportCard } from '@/components/ab-report.tsx';
import { PolicyForm, PreviewTable } from '@/components/policy-form.tsx';
import { Teams } from '@/components/policy-tabs.tsx';
import { Badge, Card } from '@/components/ui.tsx';
import { ConfirmAction, LocalTime } from '@/components/widgets.tsx';
import { abReport } from '@/lib/ab-report.ts';
import { requireUser } from '@/lib/auth.ts';
import { getPolicy, modelChoices, previewStandard, type StandardPolicy, standardPolicies, teamNames, teamsThatSkip } from '@/lib/policies.ts';
import { parseRange } from '@/lib/ranges.ts';

export const metadata: Metadata = { title: 'Policy' };

async function StandardPolicyPage({ p }: { p: StandardPolicy }) {
  return (
    <>
      <div className="head">
        <div>
          <h1>
            {p.title} <Badge>Built in</Badge>
          </h1>
          <p className="muted small mono">{p.id}</p>
        </div>
      </div>
      <p className="muted">
        {p.about} Then the best model of each other provider, so that an outage costs only one attempt. It is part of the code and cannot be changed. For another order, <Link href="/policies/new">make a policy of your own</Link>.
      </p>
      <p>
        Used by: <Teams teams={p.teams} />
      </p>
      <Card title="The order right now" flush>
        <PreviewTable p={await previewStandard(p.id)} />
      </Card>
    </>
  );
}

export default async function PolicyPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ version?: string; range?: string }> }) {
  const { role } = await requireUser();
  const { id } = await params;
  const standard = (await standardPolicies()).find((p) => p.id === id);
  if (standard) return <StandardPolicyPage p={standard} />;
  const policy = await getPolicy(id);
  if (!policy) notFound();
  const q = await searchParams;
  const range = parseRange(q.range, Date.now(), '24h');
  const report = await abReport(policy, Number(q.version) || null, range);
  const [{ models, later }, skipping, teams] = await Promise.all([modelChoices(), teamsThatSkip(policy), teamNames()]);
  return (
    <>
      <div className="head">
        <div>
          <h1>{policy.name}</h1>
          <p className="muted small">
            <span className="mono">{policy.id}</span> · changed <LocalTime at={policy.updated_at} />
          </p>
        </div>
        <div className="row">
          <Link className="button" href={`/audit?target=${encodeURIComponent(policy.id)}`}>
            History
          </Link>
          <ConfirmAction
            label="Delete policy"
            title={`Delete ${policy.name}?`}
            text={policy.teams.length ? `It is still used by ${policy.teams.map((t) => t.name).join(', ')}. Give these teams another policy first.` : 'No team uses it. Old traces keep its name.'}
            confirm="Delete policy"
            method="DELETE"
            path={`/api/admin/policies/${policy.id}`}
            tone="danger"
            done="Policy deleted"
            next="/policies"
            disabled={role === 'viewer'}
          />
        </div>
      </div>
      <p className="muted">
        {policy.teams.length === 0 ? (
          'No team uses this policy yet. Choose it in the settings of a team.'
        ) : (
          <>
            Used by <Teams teams={policy.teams} />. A change reaches them in about a second.
          </>
        )}
      </p>
      {skipping.length > 0 && (
        <div className="note warn">
          These teams may not use every provider of this policy, so its models there are skipped for them:{' '}
          {skipping.map((t, i) => (
            <span key={t.id}>
              {i > 0 && ', '}
              <Link href={`/teams/${t.id}`}>{t.name}</Link> (not {t.providers.join(', ')})
            </span>
          ))}
          .
        </div>
      )}
      {(policy.definition.kind === 'split' || (report?.versions.length ?? 0) > 0) && <AbReportCard policy={policy} report={report} range={range.key} role={role} choices={{ models, later }} />}
      <PolicyForm key={policy.revision} policy={policy} models={models} later={later} teams={teams} role={role} />
    </>
  );
}
