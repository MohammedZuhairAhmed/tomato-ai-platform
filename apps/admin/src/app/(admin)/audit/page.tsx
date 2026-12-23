import type { Metadata } from 'next';
import Link from 'next/link';
import { Card, Empty } from '@/components/ui.tsx';
import { LocalTime } from '@/components/widgets.tsx';
import { requireUser } from '@/lib/auth.ts';
import { listAudit } from '@/lib/data.ts';

export const metadata: Metadata = { title: 'Audit log' };
const PAGE = 50;

export default async function AuditPage({ searchParams }: { searchParams: Promise<{ before?: string; target?: string }> }) {
  await requireUser();
  const { before, target } = await searchParams;
  const rows = await listAudit({ before: Number(before) || undefined, target, limit: PAGE });
  const older = new URLSearchParams({ before: String(rows.at(-1)?.id ?? ''), ...(target && { target }) });
  return (
    <>
      <div className="head">
        <h1>Audit log</h1>
        {target && (
          <span className="row">
            <span className="muted">
              Only <span className="mono">{target}</span>
            </span>
            <Link className="button" href="/audit">
              Show all
            </Link>
          </span>
        )}
      </div>
      <Card
        title="Changes, newest first"
        flush
        actions={
          rows.length === PAGE && (
            <Link className="button" href={`/audit?${older}`}>
              Older
            </Link>
          )
        }
      >
        {rows.length === 0 ? (
          <Empty>Nothing recorded.</Empty>
        ) : (
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>When</th>
                  <th>Who</th>
                  <th>Action</th>
                  <th>Target</th>
                  <th>Reason</th>
                  <th>Change</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id}>
                    <td className="nw">
                      <LocalTime at={r.at} />
                    </td>
                    <td className="wrap">{r.actor}</td>
                    <td className="mono nw">{r.action}</td>
                    <td className="mono small">
                      <Link href={`/audit?target=${encodeURIComponent(r.target)}`}>{r.target}</Link>
                    </td>
                    <td className="wrap">{r.reason || <span className="muted">–</span>}</td>
                    <td style={{ minWidth: 200 }}>
                      {r.before || r.after ? (
                        <details>
                          <summary className="small">Before and after</summary>
                          <pre>{JSON.stringify({ before: r.before ?? undefined, after: r.after ?? undefined }, null, 2)}</pre>
                        </details>
                      ) : (
                        <span className="muted">–</span>
                      )}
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
