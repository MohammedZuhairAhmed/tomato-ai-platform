'use client';
import { formatInr, mcToInr } from '@tomato/shared/money';
import { type KeyboardEvent, type PointerEvent, useEffect, useRef, useState } from 'react';
import { niceTicks } from './ticks.ts';
import { useMounted } from './widgets.tsx';

export interface Series {
  label: string;
  /** A CSS color, normally one of the --series variables. */
  color: string;
  values: (number | null)[];
}
type Unit = 'ms' | 'count' | 'inr';

const HEIGHT = 170;
const PAD = { top: 10, right: 12, bottom: 22, left: 52 };

const format = (v: number, unit: Unit): string =>
  unit === 'inr' ? formatInr(v) : unit === 'ms' ? (v >= 10_000 ? `${(v / 1000).toFixed(1)} s` : `${v < 10 ? v.toFixed(1) : Math.round(v)} ms`) : v.toLocaleString('en-IN', { maximumFractionDigits: 1 });

/** Shorter than `format`: ticks are round numbers, and the axis has room for about eight characters. */
const formatTick = (v: number, unit: Unit): string => {
  const round = (n: number) => Number(n.toPrecision(6)); // 0.1 * 3 is 0.30000000000000004
  if (unit === 'inr') return `₹${round(mcToInr(v)).toLocaleString('en-IN', { maximumFractionDigits: 6 })}`;
  if (unit === 'ms') return v >= 1000 ? `${round(v / 1000)} s` : `${round(v)} ms`;
  return v.toLocaleString('en-IN');
};

export function LineChart({ title, unit, times, series }: { title: string; unit: Unit; times: number[]; series: Series[] }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(560);
  const [at, setAt] = useState<number | null>(null);
  const mounted = useMounted();
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const watch = new ResizeObserver(() => setWidth(Math.max(240, el.clientWidth)));
    watch.observe(el);
    return () => watch.disconnect();
  }, []);

  const last = times.length - 1;
  const ticks = niceTicks(Math.max(0, ...series.flatMap((s) => s.values.map((v) => v ?? 0))), unit === 'count');
  const top = ticks.at(-1) ?? 1;
  const x = (i: number) => PAD.left + (last > 0 ? i / last : 0.5) * (width - PAD.left - PAD.right);
  const y = (v: number) => HEIGHT - PAD.bottom - (v / top) * (HEIGHT - PAD.top - PAD.bottom);

  const spanMs = (times[last] ?? 0) - (times[0] ?? 0);
  const timeLabel = (t: number) => {
    if (!mounted) return '';
    const d = new Date(t);
    const clock = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    return spanMs > 2 * 86_400_000 ? `${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} ${clock}` : clock;
  };
  const labelEvery = Math.max(1, Math.ceil((last + 1) / Math.max(2, Math.floor((width - 60) / 110))));

  const move = (e: PointerEvent<SVGSVGElement>) => {
    const px = e.clientX - e.currentTarget.getBoundingClientRect().left;
    const i = Math.round(((px - PAD.left) / (width - PAD.left - PAD.right)) * last);
    setAt(Math.min(last, Math.max(0, i)));
  };
  const step = (e: KeyboardEvent) => {
    const by = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!by) return;
    e.preventDefault();
    setAt((i) => Math.min(last, Math.max(0, (i ?? (by > 0 ? -1 : last + 1)) + by)));
  };

  return (
    <div className="chart" ref={box}>
      {series.length > 1 && (
        <div className="legend">
          {series.map((s) => (
            <span key={s.label}>
              <i className="key" style={{ background: s.color }} />
              {s.label}
            </span>
          ))}
        </div>
      )}
      <div style={{ position: 'relative' }}>
        {/* Focusable so that the arrow keys can read the values that the pointer reads. */}
        <svg
          height={HEIGHT}
          viewBox={`0 0 ${width} ${HEIGHT}`}
          role="img"
          aria-label={`${title}. Use the left and right arrow keys to read values.`}
          tabIndex={0}
          onPointerMove={move}
          onPointerLeave={() => setAt(null)}
          onKeyDown={step}
          onBlur={() => setAt(null)}
        >
          {ticks.map((t) => (
            <g key={t}>
              <line x1={PAD.left} x2={width - PAD.right} y1={y(t)} y2={y(t)} stroke="var(--border)" />
              <text x={PAD.left - 6} y={y(t) + 4} textAnchor="end">
                {formatTick(t, unit)}
              </text>
            </g>
          ))}
          {times.map((t, i) =>
            i % labelEvery === 0 ? (
              <text key={t} x={x(i)} y={HEIGHT - 6} textAnchor={i === 0 ? 'start' : x(i) > width - 40 ? 'end' : 'middle'}>
                {timeLabel(t)}
              </text>
            ) : null,
          )}
          {at !== null && <line x1={x(at)} x2={x(at)} y1={PAD.top} y2={HEIGHT - PAD.bottom} stroke="var(--border-strong)" />}
          {series.map((s) => (
            <g key={s.label}>
              {/* A thin dashed line leads over a quiet time, so the points read as one series and the gap stays visible. */}
              <path d={bridgePath(s.values, x, y)} fill="none" stroke={s.color} strokeWidth={1.5} strokeDasharray="2 5" strokeLinecap="round" opacity={0.6} />
              <path d={linePath(s.values, x, y)} fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
              {/* The ends at a gap get a dot: those are measured, the dashes are not. */}
              {s.values.map((v, i) =>
                v !== null && (i === at || (hasGap(s.values) && ((s.values[i - 1] ?? null) === null || (s.values[i + 1] ?? null) === null))) ? (
                  <circle key={times[i]} cx={x(i)} cy={y(v)} r={i === at ? 4 : 3} fill={s.color} stroke="var(--surface)" strokeWidth={2} />
                ) : null,
              )}
            </g>
          ))}
        </svg>
        {at !== null && (
          <div className="tip" style={x(at) > width / 2 ? { right: width - x(at) + 10 } : { left: x(at) + 10 }}>
            <div className="muted">{timeLabel(times[at] ?? 0)}</div>
            {series.every((s) => (s.values[at] ?? null) === null) && <div className="muted">No requests in this time</div>}
            {series.map((s) => (
              <div key={s.label}>
                <i className="key" style={{ background: s.color }} />
                <b className="num">{valueText(s.values[at], unit)}</b> <span className="muted">{s.label}</span>
              </div>
            ))}
          </div>
        )}
      </div>
      {series.some((x) => bridgePath(x.values, (i) => i, (v) => v) !== '') && <p className="muted small" style={{ margin: '4px 0 0' }}>Dotted: no requests in this time</p>}
      <details>
        <summary className="muted">Show as table</summary>
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Time</th>
                {series.map((s) => (
                  <th key={s.label} className="r">
                    {s.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {times.map((t, i) => (
                <tr key={t}>
                  <td>{timeLabel(t)}</td>
                  {series.map((s) => (
                    <td key={s.label} className="r">
                      {valueText(s.values[i], unit)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}

const valueText = (v: number | null | undefined, unit: Unit): string => (v === null || v === undefined ? 'no data' : format(v, unit));

const hasGap = (values: (number | null)[]): boolean => values.includes(null);

/** From the last value before a gap to the first one after it. */
function bridgePath(values: (number | null)[], x: (i: number) => number, y: (v: number) => number): string {
  let d = '';
  let before = -1;
  values.forEach((v, i) => {
    if (v === null) return;
    if (before >= 0 && i - before > 1) d += `M${x(before).toFixed(1)},${y(values[before] as number).toFixed(1)}L${x(i).toFixed(1)},${y(v).toFixed(1)}`;
    before = i;
  });
  return d;
}

/** Starts a new stroke after every gap, so a quiet period is not drawn as a value. */
function linePath(values: (number | null)[], x: (i: number) => number, y: (v: number) => number): string {
  let d = '';
  let pen = false;
  values.forEach((v, i) => {
    if (v !== null) d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
    pen = v !== null;
  });
  return d;
}
