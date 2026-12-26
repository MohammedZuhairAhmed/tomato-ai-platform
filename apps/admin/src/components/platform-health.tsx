import type { User } from '@/lib/auth.ts';
import { type Health, health, listProviderKeys, type ProviderHealth, type ProviderKeyState } from '@/lib/ops.ts';
import Link from 'next/link';
import { FaultButton } from './fault-button.tsx';
import { Badge, Card, Empty, fmtInt, Unavailable } from './ui.tsx';
import { ConfirmAction, LocalTime } from './widgets.tsx';

export async function PlatformHealth({ role }: { role: User['role'] }) {
  const [h, keys] = await Promise.all([health(), listProviderKeys()]).catch(() => [null, []] as const);
  if (!h) return <Unavailable what="Redis (breaker states and alerts)" />;
  return (
    <div className="grid2">
      <Providers h={h} keys={keys} role={role} />
      <div className="stack" style={{ gap: 16 }}>
        <Alerts h={h} role={role} />
        <Pipeline h={h} />
      </div>
    </div>
  );
}

function BreakerBadge({ p }: { p: ProviderHealth }) {
  if (p.breaker === 'closed') return <Badge tone="good" icon="✓">Closed</Badge>;
  if (p.breaker === 'half_open') return <Badge tone="warn" icon="◐">Half-open</Badge>;
  return <Badge tone="bad" icon="✕">Open</Badge>;
}

const explain = (p: ProviderHealth): string =>
  p.breaker === 'closed'
    ? 'Traffic flows normally.'
    : p.breaker === 'half_open'
      ? 'A few probe requests decide whether it closes.'
      : p.probe_due
        ? 'Skipped. The next request will probe it.'
        : 'Skipped while it cools down.';

function Providers({ h, keys, role }: { h: Health; keys: readonly ProviderKeyState[]; role: User['role'] }) {
  // A pause that is over stays in Redis until the key fails again.
  const out = keys.filter(({ state }) => {
    const until = (state as { until?: number | null } | null)?.until;
    return until == null || until > Date.now();
  });
  return (
    <Card title="Providers and circuit breakers" flush>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>Provider</th>
              <th>Breaker</th>
              <th>Simulated outage</th>
            </tr>
          </thead>
          <tbody>
            {h.providers.map((p) => (
              <tr key={p.provider}>
                <th scope="row">
                  <Link href={`/providers/${p.provider}`}>{p.provider}</Link>
                </th>
                <td>
                  <BreakerBadge p={p} /> <span className="muted small">{explain(p)}</span>
                  {p.changed_at && (
                    <div className="muted small">
                      Changed <LocalTime at={p.changed_at} />
                    </div>
                  )}
                </td>
                <td>
                  {p.fault ? (
                    <div className="stack" style={{ gap: 4 }}>
                      <span className="small">
                        Until <LocalTime at={p.fault.until} style="time" />, by {p.fault.by}
                      </span>
                      <span>
                        <ConfirmAction
                          label="End now"
                          title={`End the simulated outage of ${p.provider}?`}
                          text="Gateways send traffic to it again once its breaker closes."
                          confirm="End outage"
                          method="DELETE"
                          path="/api/admin/faults"
                          body={{ provider: p.provider }}
                          done="Outage ended"
                          disabled={role !== 'admin'}
                        />
                      </span>
                    </div>
                  ) : (
                    <FaultButton provider={p.provider} disabled={role !== 'admin'} />
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {out.length > 0 && (
        <p className="note warn" style={{ margin: 14 }}>
          {out.length === 1 ? 'One provider key is' : `${out.length} provider keys are`} out of use:{' '}
          {out.map((k, i) => (
            <span key={`${k.provider}/${k.label}`}>
              {i > 0 && ', '}
              <Link href={`/providers/${k.provider}`} className="mono">
                {k.label}
              </Link>
            </span>
          ))}
        </p>
      )}
    </Card>
  );
}

function Alerts({ h, role }: { h: Health; role: User['role'] }) {
  return (
    <Card title="Alerts" flush>
      {h.alerts.length === 0 ? (
        <Empty>No open alerts.</Empty>
      ) : (
        <div className="scroll">
          <table>
            <tbody>
              {h.alerts.map((a) => (
                <tr key={a.id}>
                  <td>
                    <Badge tone={a.severity === 'critical' ? 'bad' : 'warn'} icon={a.severity === 'critical' ? '✕' : '!'}>
                      {a.severity}
                    </Badge>
                  </td>
                  <td className="wrap">
                    {a.message}
                    <div className="muted small">
                      {a.count > 1 ? `${fmtInt(a.count)} times, last ` : ''}
                      <LocalTime at={a.last_at} />
                    </div>
                  </td>
                  <td className="r">
                    <ConfirmAction
                      label="Clear"
                      title="Clear this alert?"
                      text="It comes back if the problem happens again."
                      confirm="Clear alert"
                      method="DELETE"
                      path={`/api/admin/alerts/${encodeURIComponent(a.id)}`}
                      done="Alert cleared"
                      disabled={role === 'viewer'}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function Pipeline({ h }: { h: Health }) {
  const dead = h.dlq.reduce((n, t) => n + t.count, 0);
  const spool = h.gateways.reduce((n, g) => n + g.spool_depth, 0);
  return (
    <Card title="Pipeline">
      <dl className="kv">
        <div>
          <dt>Dead-letter messages</dt>
          <dd>
            {dead === 0 ? '0' : <Badge tone="bad" icon="!">{fmtInt(dead)}</Badge>}
            {h.dlq.filter((t) => t.count > 0).map((t) => (
              <div key={t.topic} className="mono small">
                {t.topic}: {fmtInt(t.count)}
              </div>
            ))}
          </dd>
        </div>
        <div>
          <dt>Usage events on disk (spool)</dt>
          <dd>{spool === 0 ? '0' : <Badge tone="warn" icon="!">{fmtInt(spool)}</Badge>}</dd>
        </div>
        <div>
          <dt>Gateways reporting</dt>
          <dd>
            {h.gateways.length === 0 ? <Badge tone="warn" icon="!">none in the last 15 s</Badge> : h.gateways.length}
            {h.gateways.map((g) => (
              <div key={g.id} className="mono small">
                {g.id}: {fmtInt(g.in_flight)} in flight
              </div>
            ))}
          </dd>
        </div>
      </dl>
    </Card>
  );
}
