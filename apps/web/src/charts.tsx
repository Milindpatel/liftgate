import { useId, useState, type PointerEvent } from 'react';
import type { Comparison, TimelinePoint } from '@liftgate/engine';
import { day, integer, signedPercent } from './format';

/** Half-width of a symmetric axis that fits every interval, with a little air. */
export function symmetricExtent(values: number[]): number {
  return Math.max(0.01, ...values.map(Math.abs)) * 1.1;
}

/** One effect estimate with its always-valid interval, drawn on an axis shared by the table. */
export function IntervalMark({
  comparison,
  extent,
  margin,
}: {
  comparison: Comparison;
  extent: number;
  /** Signed guardrail threshold, if any. */
  margin: number | null;
}) {
  const { relative, relativeInterval } = comparison;
  if (relative === null || !relativeInterval) return <span className="muted">No data yet</span>;
  const x = (value: number) => `${50 + (value / extent) * 50}%`;
  const label = `${signedPercent(relative)}, interval ${signedPercent(relativeInterval.lower)} to ${signedPercent(relativeInterval.upper)}`;
  return (
    <svg className="interval" role="img" aria-label={label}>
      <title>{label}</title>
      <line className="zero" x1="50%" x2="50%" y1="0" y2="100%" />
      {margin !== null && (
        <line className="margin" x1={x(margin)} x2={x(margin)} y1="0" y2="100%" />
      )}
      <line
        className="range"
        x1={x(relativeInterval.lower)}
        x2={x(relativeInterval.upper)}
        y1="50%"
        y2="50%"
      />
      <circle className="estimate" cx={x(relative)} cy="50%" r="5" />
    </svg>
  );
}

const WIDTH = 640;
const HEIGHT = 220;
const PAD = { top: 12, right: 16, bottom: 26, left: 52 };

function niceStep(range: number): number {
  const rough = range / 4;
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  return [1, 2, 5, 10].map((m) => m * magnitude).find((s) => s >= rough)!;
}

/** Cumulative effect and interval by exposure day. The band narrows toward the true effect. */
export function TimelineChart({ points, title }: { points: TimelinePoint[]; title: string }) {
  const [active, setActive] = useState<number | null>(null);
  const titleId = useId();
  if (points.length < 2) return <p className="muted">Needs two days of data.</p>;

  const low = Math.min(0, ...points.map((p) => p.lower));
  const high = Math.max(0, ...points.map((p) => p.upper));
  const step = niceStep(high - low);
  const min = Math.floor(low / step) * step;
  const max = Math.ceil(high / step) * step;
  const ticks = Array.from(
    { length: Math.round((max - min) / step) + 1 },
    (_, i) => min + i * step,
  );

  const x = (i: number) => PAD.left + (i / (points.length - 1)) * (WIDTH - PAD.left - PAD.right);
  const y = (v: number) => PAD.top + ((max - v) / (max - min)) * (HEIGHT - PAD.top - PAD.bottom);
  const path = (get: (p: TimelinePoint) => number, list = points, offset = (i: number) => i) =>
    list.map((p, i) => `${x(offset(i))},${y(get(p))}`).join(' L');
  const last = points.length - 1;
  const band = `M${path((p) => p.upper)} L${path(
    (p) => p.lower,
    [...points].reverse(),
    (i) => last - i,
  )} Z`;
  const labelEvery = Math.ceil(points.length / 7);

  const onMove = (event: PointerEvent<SVGSVGElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const position = ((event.clientX - box.left) / box.width) * WIDTH;
    const ratio = (position - PAD.left) / (WIDTH - PAD.left - PAD.right);
    setActive(Math.max(0, Math.min(last, Math.round(ratio * last))));
  };
  const shown = active === null ? null : points[active]!;

  return (
    <figure className="timeline">
      <figcaption id={titleId}>{title}</figcaption>
      <div className="plot">
        <svg
          viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
          role="img"
          aria-labelledby={titleId}
          onPointerMove={onMove}
          onPointerLeave={() => setActive(null)}
        >
          {ticks.map((t) => (
            <g key={t}>
              <line
                className={Math.abs(t) < step / 1000 ? 'zero' : 'grid'}
                x1={PAD.left}
                x2={WIDTH - PAD.right}
                y1={y(t)}
                y2={y(t)}
              />
              <text className="tick" x={PAD.left - 8} y={y(t) + 4} textAnchor="end">
                {signedPercent(t, step < 0.01 ? 1 : 0)}
              </text>
            </g>
          ))}
          {points.map(
            (p, i) =>
              i % labelEvery === 0 && (
                <text className="tick" key={p.day} x={x(i)} y={HEIGHT - 6} textAnchor="middle">
                  {day(p.day)}
                </text>
              ),
          )}
          <path className="band" d={band} />
          <path className="line" d={`M${path((p) => p.relative)}`} />
          {shown && active !== null && (
            <>
              <line
                className="crosshair"
                x1={x(active)}
                x2={x(active)}
                y1={PAD.top}
                y2={HEIGHT - PAD.bottom}
              />
              <circle className="estimate" cx={x(active)} cy={y(shown.relative)} r="5" />
            </>
          )}
        </svg>
        {shown && active !== null && (
          <div
            className="tooltip"
            style={
              active > last / 2
                ? { right: `${100 - (x(active) / WIDTH) * 100 + 2}%` }
                : { left: `${(x(active) / WIDTH) * 100 + 2}%` }
            }
          >
            <strong>{signedPercent(shown.relative)}</strong>
            <span>
              {signedPercent(shown.lower)} to {signedPercent(shown.upper)}
            </span>
            <span>
              {day(shown.day)}, {integer(shown.units)} units
            </span>
          </div>
        )}
      </div>
      <details>
        <summary>Show as table</summary>
        <table className="numbers">
          <thead>
            <tr>
              <th>Through</th>
              <th>Units</th>
              <th>Effect</th>
              <th>Interval</th>
            </tr>
          </thead>
          <tbody>
            {points.map((p) => (
              <tr key={p.day}>
                <td>{day(p.day)}</td>
                <td>{integer(p.units)}</td>
                <td>{signedPercent(p.relative)}</td>
                <td>
                  {signedPercent(p.lower)} to {signedPercent(p.upper)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </figure>
  );
}
