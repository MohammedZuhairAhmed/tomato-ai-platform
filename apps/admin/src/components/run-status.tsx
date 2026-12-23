import type { RunDetail } from '@/lib/data.ts';
import { Badge, Meter } from './ui.tsx';

export function RunStatus({ run }: { run: Pick<RunDetail, 'status' | 'done' | 'total'> }) {
  if (run.status === 'done') return <Badge tone="good" icon="✓">done</Badge>;
  if (run.status === 'failed') return <Badge tone="bad" icon="✕">failed</Badge>;
  return (
    <div className="stack" style={{ gap: 4 }}>
      <span className="nw">
        <Badge tone="info" icon="◷">
          {run.status}
        </Badge>{' '}
        <span className="num small">
          {run.done}/{run.total}
        </span>
      </span>
      <Meter used={run.total ? run.done / run.total : 0} label="Progress" />
    </div>
  );
}
