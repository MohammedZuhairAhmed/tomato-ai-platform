import { loadCatalogue } from '@tomato/db';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { AbReportCard } from '@/components/ab-report.tsx';
import { PolicyForm } from '@/components/policy-form.tsx';
import { ConfirmAction, LocalTime } from '@/components/widgets.tsx';
import { abReport } from '@/lib/ab-report.ts';
import { requireUser } from '@/lib/auth.ts';
import { db } from '@/lib/clients.ts';
import { getPolicy } from '@/lib/policies.ts';
import { parseRange } from '@/lib/ranges.ts';

export const metadata: Metadata = { title: 'Policy' };

export default async function PolicyPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ version?: string; range?: string }> }) {
  const { role } = await requireUser();
  const policy = await getPolicy((await params).id);
  if (!policy) notFound();
  const q = await searchParams;
  const range = parseRange(q.range, Date.now(), '24h');
  const report = await abReport(policy, Number(q.version) || null, range);
  const models = (await loadCatalogue(db())).policyModels.map((m) => ({ id: m.id, provider: m.provider }));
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
            Used by{' '}
            {policy.teams.map((t, i) => (
              <span key={t.id}>
                {i > 0 && ', '}
                <Link href={`/teams/${t.id}`}>{t.name}</Link>
              </span>
            ))}
            . A change reaches them in about a second.
          </>
        )}
      </p>
      {(policy.definition.kind === 'split' || (report?.versions.length ?? 0) > 0) && <AbReportCard policy={policy} report={report} range={range.key} role={role} />}
      <PolicyForm key={policy.revision} policy={policy} models={models} role={role} />
    </>
  );
}
