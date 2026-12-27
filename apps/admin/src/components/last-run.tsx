import type { EvalSummaryRow } from '@tomato/db';
import Link from 'next/link';
import { Badge, fmtPct } from './ui.tsx';

export function Guard({ critical, pack }: { critical: boolean; pack: boolean }) {
  if (critical && !pack) {
    return (
      <Badge tone="warn" icon="!">
        on, but no pack
      </Badge>
    );
  }
  if (critical) {
    return (
      <Badge tone="good" icon="✓">
        on
      </Badge>
    );
  }
  return <span className="muted">{pack ? 'off, has a pack' : 'off'}</span>;
}

/** The newest version in the run, on the model where it did worst. */
export function LastRun({ run }: { run: { id: string; status: string; summary: EvalSummaryRow[] | null } | null }) {
  if (!run) return <span className="muted">never</span>;
  const newest = Math.max(...(run.summary ?? []).map((s) => s.version));
  const worst = run.summary?.filter((s) => s.version === newest).toSorted((a, b) => a.accuracy - b.accuracy)[0];
  return (
    <Link href={`/evals/${run.id}`} className="nw">
      {worst ? `v${worst.version}: ${worst.passed}/${worst.total} (${fmtPct(worst.accuracy)})` : run.status}
    </Link>
  );
}
