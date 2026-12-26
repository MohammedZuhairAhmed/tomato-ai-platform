import { formatInr } from '@tomato/shared';
import type { Metadata } from 'next';
import Link from 'next/link';
import { PolicyTabs } from '@/components/policy-tabs.tsx';
import { StartShadow } from '@/components/shadow-forms.tsx';
import { Badge, Card, Empty } from '@/components/ui.tsx';
import { LocalTime } from '@/components/widgets.tsx';
import { requireUser } from '@/lib/auth.ts';
import { listShadowTests, shadowChoices } from '@/lib/shadow.ts';

export const metadata: Metadata = { title: 'Shadow tests' };

export default async function ShadowPage() {
  const { role } = await requireUser();
  const [tests, choices] = await Promise.all([listShadowTests(), shadowChoices()]);
  return (
    <>
      <div className="head">
        <h1>Policies</h1>
        <StartShadow choices={choices} disabled={role !== 'admin'} />
      </div>
      <div>
        <PolicyTabs current="shadow" />
      </div>
      <p className="muted">A shadow test sends a copy of some requests to a second model and only measures it. Callers notice nothing. It costs extra, so only an admin can start one.</p>
      <Card title={tests.length === 1 ? '1 shadow test' : `${tests.length} shadow tests`} flush>
        {tests.length === 0 ? (
          <Empty>No shadow test yet.</Empty>
        ) : (
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>Test</th>
                  <th>State</th>
                  <th className="r">Share</th>
                  <th className="r">Daily limit</th>
                  <th>Ends</th>
                </tr>
              </thead>
              <tbody>
                {tests.map((t) => (
                  <tr key={t.id}>
                    <th scope="row">
                      <Link href={`/policies/shadow/${t.id}`}>
                        {t.team} on {t.model}
                      </Link>
                      <div className="muted small">
                        Started <LocalTime at={t.created_at} /> by {t.created_by}
                      </div>
                    </th>
                    <td>{t.running ? <Badge tone="info" icon="●">Running</Badge> : <Badge>Ended</Badge>}</td>
                    <td className="r">{t.percent}%</td>
                    <td className="r">{formatInr(t.daily_limit_mc)}</td>
                    <td className="nw">
                      <LocalTime at={t.ended_at ?? t.ends_at} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}
