import type { ShadowCopy, TraceRow } from '@tomato/analytics';
import type { LedgerLine } from '@tomato/db';
import { formatInr } from '@tomato/shared/money';
import Link from 'next/link';
import { conversations, readable, type Turn } from '@/lib/conversation.ts';
import { orderSpans, type SpanNode } from '@/lib/span-tree.ts';
import { Badge, Card, Empty, fmtCredits, fmtInt, fmtMs } from './ui.tsx';
import { LocalTime } from './widgets.tsx';

/** One trace: a card per gateway request, then every span as a waterfall. Opening a row needs no script. */
export function TraceView({ requests, spans, charges = [], copies = [], isPublic = false }: { requests: TraceRow[]; spans: Parameters<typeof orderSpans>[0]; charges?: LedgerLine[]; copies?: ShadowCopy[]; isPublic?: boolean }) {
  const nodes = orderSpans(spans);
  const start = Math.min(...spans.map((s) => s.start_ms));
  const total = Math.max(1, ...spans.map((s) => s.start_ms + s.duration_ms - start));
  return (
    <>
      <Conversations spans={spans} />
      <Card title={`Timeline, ${fmtMs(spans.length ? total : null)}`} flush>
        {nodes.length === 0 ? (
          <Empty>No spans are stored for this trace.</Empty>
        ) : (
          <div className="spans">
            {nodes.map((s) => (
              <SpanRow key={s.span_id} s={s} start={start} total={total} />
            ))}
          </div>
        )}
      </Card>
      {requests.map((r) => (
        <RequestCard key={r.request_id} r={r} isPublic={isPublic} />
      ))}
      {copies.map((c) => (
        <ShadowBox key={`${c.test_id}/${c.span_id}`} c={c} />
      ))}
      {charges.length > 0 && <Charges lines={charges} />}
    </>
  );
}

/** The same text as in the spans below, but in the order in which it was said. */
function Conversations({ spans }: { spans: Parameters<typeof conversations>[0] }) {
  const all = conversations(spans);
  if (all.length === 0) {
    if (!spans.some((s) => s.service === 'gateway')) return null;
    return <Card title="Conversation">No text is stored for this trace. The team has switched that off, or the request was refused before it was read.</Card>;
  }
  return all.map((c, i) => (
    <Card key={c.span_id} title={all.length > 1 ? `Conversation ${i + 1} of ${all.length}` : 'Conversation'} actions={<span className="muted small">{c.model && `${c.model} · `}personal data removed</span>} flush>
      <ol className="talk">
        {c.turns.map((t, n) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the list is static, and the same thing can be said twice
          <TurnRow key={n} t={t} />
        ))}
        {c.error && (
          <li>
            <span className="muted">No answer</span>
            <span>{c.error}</span>
          </li>
        )}
      </ol>
    </Card>
  ));
}

const SPEAKER: Record<string, string> = { user: 'User', assistant: 'Model' };

function TurnRow({ t }: { t: Turn }) {
  if (t.kind === 'text') {
    if (t.role === 'system' || t.role === 'developer') {
      return (
        <li>
          <span className="muted">Instructions</span>
          <details>
            <summary>Show the system prompt</summary>
            <pre>{t.text}</pre>
          </details>
        </li>
      );
    }
    return (
      <li>
        <b>{SPEAKER[t.role] ?? t.role}</b>
        <pre className="said">{t.text}</pre>
      </li>
    );
  }
  const call = t.kind === 'call';
  return (
    <li className="tool">
      <span>{call ? <Badge tone="info" icon="→">tool call</Badge> : <Badge icon="←">tool result</Badge>}</span>
      <div>
        {t.tool && <code>{t.tool}</code>}
        <pre className="said">{readable(call ? t.args : t.text)}</pre>
      </div>
    </li>
  );
}

/** Apart from the timeline: it ran after the answer, and the caller never saw it. */
function ShadowBox({ c }: { c: ShadowCopy }) {
  return (
    <Card title="Shadow copy" actions={c.outcome === 'ok' ? <Badge tone="good" icon="✓">ok</Badge> : <Badge tone="warn" icon="!">{c.reason}</Badge>}>
      <dl className="kv">
        <div>
          <dt>Sent to</dt>
          <dd>
            {c.shadow_model} ({c.shadow_provider})
          </dd>
        </div>
        <div>
          <dt>Time</dt>
          <dd>{c.outcome === 'ok' ? fmtMs(c.shadow_ms) : '–'}</dd>
        </div>
        <div>
          <dt>Cost, paid by the platform</dt>
          <dd>{formatInr(Number(c.shadow_cost_mc))}</dd>
        </div>
        <div>
          <dt>Test</dt>
          <dd>
            <Link href={`/policies/shadow/${c.test_id}`}>Report</Link>
          </dd>
        </div>
      </dl>
    </Card>
  );
}

/** The last step of a request: the worker has put it in the ledger. */
function Charges({ lines }: { lines: LedgerLine[] }) {
  return (
    <Card title="Charged in the ledger" flush>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>Recorded</th>
              <th>Model</th>
              <th className="r">Tokens</th>
              <th className="r">Cost</th>
              <th>Prices</th>
            </tr>
          </thead>
          <tbody>
            {lines.map((l) => (
              <tr key={`${l.event_id}/${l.provider}/${l.model}/${l.recorded_at.getTime()}`}>
                <th scope="row" className="nw">
                  <LocalTime at={l.recorded_at.toISOString()} />
                </th>
                <td className="nw">{l.model}</td>
                <td className="r">{fmtInt(l.tokens)}</td>
                <td className="r">{formatInr(-l.amount_mc)}</td>
                <td>{l.pricing_version}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function SpanRow({ s, start, total }: { s: SpanNode; start: number; total: number }) {
  const attributes = Object.entries(s.attributes);
  const failed = s.status === 'error';
  return (
    <details>
      <summary>
        <span className="name" style={{ paddingLeft: Math.min(s.depth, 8) * 14 }}>
          <span className="caret" aria-hidden="true" />
          <span title={s.name}>{s.name}</span>
          {s.service !== 'gateway' && <Badge>{s.service}</Badge>}
          {failed && (
            <Badge tone="bad" icon="✕">
              error
            </Badge>
          )}
        </span>
        <span className="track" aria-hidden="true">
          <i
            className={failed ? 'err' : s.service === 'gateway' ? '' : 'other'}
            style={{ left: `${Math.min(99.5, ((s.start_ms - start) / total) * 100)}%`, width: `${(s.duration_ms / total) * 100}%` }}
          />
        </span>
        <span className="num small" style={{ textAlign: 'right' }}>
          {fmtMs(s.duration_ms)}
        </span>
      </summary>
      <div className="detail">
        {attributes.length === 0 && !s.input && !s.output && <p className="muted">This span has no attributes.</p>}
        {attributes.length > 0 && (
          <dl className="kv">
            {attributes.map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd className="mono">{String(v)}</dd>
              </div>
            ))}
          </dl>
        )}
        <Payload title="Input" text={s.input} />
        <Payload title="Output" text={s.output} />
        {s.truncated && <p className="muted small">Long parts were cut before they were stored.</p>}
      </div>
    </details>
  );
}

function Payload({ title, text }: { title: string; text: string }) {
  if (!text) return null;
  return (
    <div className="field">
      <span>{title} (personal data removed)</span>
      <pre>{pretty(text)}</pre>
    </div>
  );
}

const pretty = (text: string): string => {
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === 'string' ? v : JSON.stringify(v, null, 2);
  } catch {
    return text;
  }
};

export function StatusBadge({ r }: { r: Pick<TraceRow, 'status' | 'error_code'> }) {
  if (r.status < 400) return <Badge tone="good" icon="✓">{r.status}</Badge>;
  return (
    <Badge tone={r.status >= 500 ? 'bad' : 'warn'} icon={r.status >= 500 ? '✕' : '!'}>
      {r.status} {r.error_code}
    </Badge>
  );
}

function RequestCard({ r, isPublic }: { r: TraceRow; isPublic: boolean }) {
  const redactions = Object.entries(r.redactions).map(([label, n]) => `${label} ${n}`);
  const facts: [string, React.ReactNode][] = [
    ['Team', isPublic ? r.team : <Link href={`/teams/${r.team_id}`}>{r.team}</Link>],
    ['Route', r.route],
    ['Asked for', r.requested_model],
    ['Answered by', r.provider ? `${r.model} (${r.provider})` : 'no provider'],
    ['Attempts', `${r.attempts}${r.fallback ? ', fell back' : ''}${r.chaos ? ', chaos test' : ''}`],
    ['Cache', r.cache_layer ? `${r.cache} (${r.cache_layer})` : r.cache],
    ['Tokens', `${fmtInt(r.tokens_in)} in${r.tokens_cached ? ` (${fmtInt(r.tokens_cached)} cached)` : ''}, ${fmtInt(r.tokens_out)} out${r.usage_estimated ? ', estimated' : ''}`],
    ['Cost', `${formatInr(r.cost_mc)} (${fmtCredits(r.cost_mc)})`],
    ['Latency', `${fmtMs(r.latency_ms)}, first byte ${fmtMs(r.ttfb_ms)}`],
    ['Gateway overhead', fmtMs(r.overhead_ms)],
    ['Prompt', r.prompt_id ? `${isPublic ? '' : `${r.prompt_id} `}v${r.prompt_version}${r.prompt_redirected ? ', redirected' : ''}` : 'none'],
    ['Redacted', redactions.length ? redactions.join(', ') : 'nothing'],
    ['Pricing version', r.pricing_version || '–'],
  ];
  if (!isPublic && r.policy_id) facts.push(['Policy', <Link key="p" href={`/policies/${r.policy_id}`}>{`version ${r.policy_version}`}</Link>], ...(r.arm ? ([['Side of the A/B test', r.arm]] as [string, React.ReactNode][]) : []));
  if (!isPublic) facts.push(['Key', `${r.key_prefix}…`], ['End user', r.user || '–']);
  return (
    <Card
      title={
        <>
          Gateway request <span className="muted small">at <LocalTime at={utc(r.ts)} style="time" /></span>
        </>
      }
      actions={<StatusBadge r={r} />}
    >
      <dl className="kv">
        {facts.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}

/** ClickHouse answers `2026-12-23 10:00:00.000` in UTC but does not say so. */
export const utc = (ts: string): string => `${ts.replace(' ', 'T')}Z`;
