import { useState, type FormEvent } from 'react';
import type { DecisionStatus, MetricReport, Verdict } from '@liftgate/engine';
import { request, useApi, type AuditEntry, type Experiment, type Results } from './api';
import { IntervalMark, symmetricExtent, TimelineChart } from './charts';
import { dateTime, decimal, integer, percent, pValue, signedPercent } from './format';

const DECISIONS: Record<DecisionStatus, { icon: string; tone: string; title: string }> = {
  ship: { icon: '✓', tone: 'good', title: 'Ship it' },
  stop: { icon: '✕', tone: 'critical', title: 'Stop: every treatment is worse' },
  invalid: { icon: '!', tone: 'critical', title: 'Results are not trustworthy' },
  keep_running: { icon: '…', tone: 'neutral', title: 'Keep running' },
  collecting: { icon: '…', tone: 'neutral', title: 'Collecting data' },
};

const VERDICTS: Record<Verdict, { icon: string; tone: string; label: string }> = {
  improved: { icon: '✓', tone: 'good', label: 'Improved' },
  safe: { icon: '✓', tone: 'good', label: 'Within margin' },
  regressed: { icon: '✕', tone: 'critical', label: 'Worse' },
  harmed: { icon: '✕', tone: 'critical', label: 'Beyond margin' },
  inconclusive: { icon: '…', tone: 'neutral', label: 'Not conclusive' },
};

export function Detail({ experimentKey }: { experimentKey: string }) {
  const path = `/experiments/${encodeURIComponent(experimentKey)}`;
  const experiment = useApi<Experiment>(path);
  const started = experiment.data !== null && experiment.data.status !== 'draft';
  const results = useApi<Results>(started ? `${path}/results` : null, 10_000);
  const audit = useApi<AuditEntry[]>(`${path}/audit`);

  if (experiment.error) return <p className="error">{experiment.error.message}</p>;
  if (!experiment.data) return <p className="muted">Loading…</p>;
  const e = experiment.data;
  const reload = () => {
    experiment.reload();
    results.reload();
    audit.reload();
  };
  const variantName = (key: string) => e.variants.find((v) => v.key === key)?.name ?? key;

  return (
    <>
      <header className="page-head">
        <div>
          <h1>{e.name}</h1>
          <p className="lede">{e.hypothesis}</p>
        </div>
        <Controls experiment={e} path={path} onChange={reload} />
      </header>

      {e.status === 'draft' && (
        <p className="panel">
          This is a draft. Starting it reserves {percent(e.slotSize / 10_000, 0)} of the “{e.layer}”
          layer and freezes its variants, weights and metrics.
        </p>
      )}
      {e.stopReason && (
        <p className="panel">
          <strong>Stopped:</strong> {e.stopReason}
        </p>
      )}
      {results.error && <p className="error">{results.error.message}</p>}
      {results.data && <ResultsView results={results.data} variantName={variantName} />}

      <section>
        <h2>History</h2>
        <ul className="history">
          {audit.data?.map((entry) => (
            <li key={`${entry.createdAt}${entry.action}`}>
              <span>{describe(entry)}</span>
              <time dateTime={entry.createdAt}>{dateTime(entry.createdAt)}</time>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}

function describe({ action, detail }: AuditEntry): string {
  if (action === 'started') return `Started at ${String(detail.rampPercent)}% of its slot`;
  if (action === 'ramped') return `Ramped from ${String(detail.from)}% to ${String(detail.to)}%`;
  if (action === 'stopped') return `Stopped: ${String(detail.reason)}`;
  return 'Created';
}

function ResultsView({
  results,
  variantName,
}: {
  results: Results;
  variantName: (key: string) => string;
}) {
  const { decision, sampleRatio } = results;
  const look = DECISIONS[decision.status];
  const units = sampleRatio.arms.reduce((s, a) => s + a.observed, 0);
  return (
    <>
      <section className={`decision ${look.tone}`} aria-label="Decision">
        <span className="badge" aria-hidden="true">
          {look.icon}
        </span>
        <div>
          <h2>
            {look.title}
            {decision.variant && `: ${variantName(decision.variant)}`}
          </h2>
          {decision.reasons.map((reason) => (
            <p key={reason}>{reason}</p>
          ))}
        </div>
      </section>

      <div className={sampleRatio.healthy ? undefined : 'distrusted'}>
        {(['primary', 'guardrail', 'secondary'] as const).map((role) => {
          const metrics = results.metrics.filter((m) => m.role === role);
          return (
            metrics.length > 0 && (
              <MetricTable key={role} role={role} metrics={metrics} variantName={variantName} />
            )
          );
        })}

        <section>
          <h2>Effect over time</h2>
          <p className="note">
            Primary metric, cumulative by day of first exposure. The band holds for every day at
            once, so stopping when it clears zero is safe.
          </p>
          <div className="multiples">
            {results.timeline.map((t) => (
              <TimelineChart
                key={t.variant}
                points={t.points}
                title={`${variantName(t.variant)} vs control`}
              />
            ))}
          </div>
        </section>
      </div>

      <section>
        <h2>Traffic</h2>
        <table className="numbers">
          <thead>
            <tr>
              <th>Variant</th>
              <th>Units</th>
              <th>Expected</th>
              <th>Difference</th>
            </tr>
          </thead>
          <tbody>
            {sampleRatio.arms.map((a) => (
              <tr key={a.variant}>
                <td>{variantName(a.variant)}</td>
                <td>{integer(a.observed)}</td>
                <td>{integer(a.expected)}</td>
                <td>{a.expected > 0 ? signedPercent(a.observed / a.expected - 1) : '–'}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="note">
          Split check p = {pValue(sampleRatio.pValue)} across {integer(units)} units.{' '}
          {integer(results.crossovers)} units saw more than one variant and were left out.
          {results.backlog > 0 && ` ${integer(results.backlog)} units are still being processed.`}
        </p>
      </section>
    </>
  );
}

const ROLE_TITLES = { primary: 'Primary metric', guardrail: 'Guardrails', secondary: 'Secondary' };

function MetricTable({
  role,
  metrics,
  variantName,
}: {
  role: keyof typeof ROLE_TITLES;
  metrics: MetricReport[];
  variantName: (key: string) => string;
}) {
  const signedMargin = (m: MetricReport) =>
    role === 'guardrail' ? (m.direction === 'increase' ? -m.margin : m.margin) : null;
  const extent = symmetricExtent(
    metrics.flatMap((m) => [
      signedMargin(m) ?? 0,
      ...m.comparisons.flatMap((c) =>
        c.relativeInterval ? [c.relativeInterval.lower, c.relativeInterval.upper] : [],
      ),
    ]),
  );
  return (
    <section>
      <h2>{ROLE_TITLES[role]}</h2>
      <div className="scroll">
        <table className="metrics">
          <thead>
            <tr>
              <th>Metric</th>
              <th>Variant</th>
              <th className="num">Control</th>
              <th className="num">Variant mean</th>
              <th className="num">Change</th>
              <th className="plot-head">
                <span>{signedPercent(-extent, 0)}</span>
                <span>0</span>
                <span>{signedPercent(extent, 0)}</span>
              </th>
              <th className="num">p</th>
              <th>Verdict</th>
            </tr>
          </thead>
          <tbody>
            {metrics.flatMap((m) =>
              m.comparisons.map((c, i) => {
                const verdict = VERDICTS[c.verdict];
                return (
                  <tr key={`${m.key}/${c.variant}`}>
                    <td>
                      {i === 0 && (
                        <>
                          {m.name}
                          <small>
                            {m.direction === 'increase' ? 'Higher' : 'Lower'} is better
                            {m.varianceReduction > 0.01 &&
                              `, CUPED removed ${percent(m.varianceReduction, 0)} of variance`}
                          </small>
                        </>
                      )}
                    </td>
                    <td>{variantName(c.variant)}</td>
                    <td className="num">{decimal(m.arms[0]!.mean)}</td>
                    <td className="num">
                      {decimal(m.arms.find((a) => a.variant === c.variant)!.mean)}
                    </td>
                    <td className="num">{c.relative === null ? '–' : signedPercent(c.relative)}</td>
                    <td className="plot-cell">
                      <IntervalMark comparison={c} extent={extent} margin={signedMargin(m)} />
                    </td>
                    <td className="num">{pValue(c.sequential.pValue)}</td>
                    <td>
                      <span className={`verdict ${verdict.tone}`}>
                        <span aria-hidden="true">{verdict.icon}</span> {verdict.label}
                      </span>
                    </td>
                  </tr>
                );
              }),
            )}
          </tbody>
        </table>
      </div>
      {role === 'primary' && (
        <p className="note">
          Means are raw. Change and interval are adjusted for each unit’s behaviour before exposure,
          so they can differ slightly from the ratio of the means.
        </p>
      )}
      {role === 'guardrail' && (
        <p className="note">
          The dashed line is the margin: the largest degradation you agreed to accept.
        </p>
      )}
    </section>
  );
}

function Controls({
  experiment,
  path,
  onChange,
}: {
  experiment: Experiment;
  path: string;
  onChange: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);

  async function run(action: string, body: object) {
    setBusy(true);
    setError(null);
    try {
      await request(`${path}/${action}`, body);
      setStopping(false);
      onChange();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const submit = (event: FormEvent<HTMLFormElement>, action: string) => {
    event.preventDefault();
    const value = String(new FormData(event.currentTarget).get('value'));
    void run(action, action === 'stop' ? { reason: value } : { rampPercent: Number(value) });
  };

  if (experiment.status === 'stopped') return null;
  const isDraft = experiment.status === 'draft';
  return (
    <div className="controls">
      {(isDraft || experiment.rampPercent < 100) && !stopping && (
        <form onSubmit={(event) => submit(event, isDraft ? 'start' : 'ramp')}>
          <label>
            Ramp %
            <input
              name="value"
              type="number"
              min={isDraft ? 1 : experiment.rampPercent}
              max={100}
              step="any"
              defaultValue={isDraft ? 10 : 100}
              required
            />
          </label>
          <button className="primary" disabled={busy}>
            {isDraft ? 'Start' : 'Ramp up'}
          </button>
        </form>
      )}
      {!isDraft && !stopping && (
        <button type="button" onClick={() => setStopping(true)}>
          Stop experiment
        </button>
      )}
      {stopping && (
        <form onSubmit={(event) => submit(event, 'stop')}>
          <label>
            Reason
            <input name="value" required maxLength={2000} autoFocus />
          </label>
          <button className="danger" disabled={busy}>
            Stop for good
          </button>
          <button type="button" onClick={() => setStopping(false)}>
            Cancel
          </button>
        </form>
      )}
      {error && <p className="error">{error}</p>}
    </div>
  );
}
