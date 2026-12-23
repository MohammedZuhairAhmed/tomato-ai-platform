/** Small building blocks without state. They work in server and client components. */
import type { Metrics } from '@tomato/analytics';
import { formatInr, mcToCredits } from '@tomato/shared/money';
import type { ReactNode } from 'react';

export type Tone = 'good' | 'warn' | 'bad' | 'info' | '';

/** `icon` repeats the meaning of the color for people who cannot tell the colors apart. */
export const Badge = ({ tone = '', icon, children }: { tone?: Tone; icon?: string; children: ReactNode }) => (
  <span className={`badge ${tone}`}>
    {icon && <span aria-hidden="true">{icon}</span>}
    {children}
  </span>
);

export const Card = ({ title, actions, flush, children }: { title: ReactNode; actions?: ReactNode; flush?: boolean; children: ReactNode }) => (
  <section className="card">
    <header>
      <h2>{title}</h2>
      {actions && <div className="row">{actions}</div>}
    </header>
    {flush ? children : <div className="body">{children}</div>}
  </section>
);

export const Tile = ({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) => (
  <div className="tile">
    <span className="muted small">{label}</span>
    <b>{value}</b>
    {sub && <span className="muted small">{sub}</span>}
  </div>
);

export const Empty = ({ children }: { children: ReactNode }) => <p className="empty">{children}</p>;

export const Unavailable = ({ what }: { what: string }) => (
  <p className="note warn" role="status">
    {what} is not reachable right now. The rest of this app still works. Reload to try again.
  </p>
);

export const Meter = ({ used, label }: { used: number; label: string }) => (
  <div className={`meter ${used >= 1 ? 'over' : ''}`} role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, Math.round(used * 100))}>
    <i style={{ width: `${Math.min(100, used * 100)}%` }} />
  </div>
);

// ---------- formatting ----------

const int = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 });
const oneDecimal = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 1 });
export const fmtInt = (n: number): string => int.format(n);
export const fmtMs = (ms: number | null): string =>
  ms === null ? '–' : ms >= 10_000 ? `${(ms / 1000).toFixed(1)} s` : ms >= 100 ? `${int.format(ms)} ms` : `${ms.toFixed(1)} ms`;
export const fmtPct = (x: number | null): string => (x === null ? '–' : `${(x * 100).toFixed(x > 0 && x < 0.1 ? 1 : 0)}%`);
export const fmtCredits = (mc: number): string => `${oneDecimal.format(mcToCredits(mc))} credits`;

/** Rupees first, credits second. */
export const Money = ({ mc }: { mc: number }) => (
  <>
    {formatInr(mc)} <span className="muted small">{fmtCredits(mc)}</span>
  </>
);

export const hitRateOf = (m: Pick<Metrics, 'cache_hits' | 'cache_misses'>): number | null =>
  m.cache_hits + m.cache_misses === 0 ? null : m.cache_hits / (m.cache_hits + m.cache_misses);
export const errorRateOf = (m: Pick<Metrics, 'errors' | 'requests'>): number | null => (m.requests === 0 ? null : m.errors / m.requests);
