import { addMoments, cupedEstimates, EMPTY, type Moments } from './moments.js';
import {
  difference,
  fixedHorizonTest,
  sampleRatioPValue,
  sequentialTest,
  type Interval,
  type TestResult,
} from './inference.js';

export type MetricRole = 'primary' | 'guardrail' | 'secondary';
export type Direction = 'increase' | 'decrease';

export interface ReportMetric {
  key: string;
  name: string;
  role: MetricRole;
  /** Which way is good. */
  direction: Direction;
  /** Guardrails only: the largest relative degradation we are willing to accept. */
  margin: number;
}

export interface ReportVariant {
  key: string;
  weight: number;
  isControl: boolean;
}

/** One aggregated cell: all units in `variant` first exposed on `day`. */
export interface ReportCell extends Moments {
  day: string;
  variant: string;
  metric: string;
}

export interface ReportInput {
  variants: ReportVariant[];
  metrics: ReportMetric[];
  cells: ReportCell[];
  /** Units per variant, excluding crossovers. */
  unitCounts: Record<string, number>;
  alpha: number;
  /** Smallest relative effect worth shipping. Tunes the sequential test. */
  minEffect: number;
}

export type Verdict = 'improved' | 'regressed' | 'safe' | 'harmed' | 'inconclusive';

export interface Comparison {
  variant: string;
  delta: number;
  /** Relative to the control mean; null when the control mean is zero. */
  relative: number | null;
  relativeInterval: Interval | null;
  fixed: TestResult;
  sequential: TestResult;
  verdict: Verdict;
}

export interface MetricReport {
  key: string;
  name: string;
  role: MetricRole;
  direction: Direction;
  margin: number;
  arms: { variant: string; n: number; mean: number; standardDeviation: number }[];
  /** Share of variance removed by CUPED, 0–1. */
  varianceReduction: number;
  comparisons: Comparison[];
}

export interface TimelinePoint {
  day: string;
  units: number;
  relative: number;
  lower: number;
  upper: number;
}

export type DecisionStatus = 'collecting' | 'invalid' | 'ship' | 'stop' | 'keep_running';

export interface Decision {
  status: DecisionStatus;
  variant: string | null;
  reasons: string[];
}

export interface Report {
  decision: Decision;
  sampleRatio: {
    pValue: number;
    healthy: boolean;
    arms: { variant: string; observed: number; expected: number }[];
  };
  /** Significance level after Bonferroni correction for the number of treatments. */
  adjustedAlpha: number;
  metrics: MetricReport[];
  timeline: { metric: string; variant: string; points: TimelinePoint[] }[];
}

/** Below this many units per arm the normal approximation is not trusted and nothing is claimed. */
export const MIN_UNITS_PER_ARM = 100;
export const SAMPLE_RATIO_ALPHA = 0.001;

export function buildReport(input: ReportInput): Report {
  const control = input.variants.find((v) => v.isControl);
  if (!control) throw new Error('experiment has no control variant');
  // Control first, then treatments in declared order.
  const variants = [control, ...input.variants.filter((v) => v !== control)];
  const alpha = input.alpha / Math.max(1, variants.length - 1);

  const observed = variants.map((v) => input.unitCounts[v.key] ?? 0);
  const totalUnits = observed.reduce((a, b) => a + b, 0);
  const totalWeight = variants.reduce((s, v) => s + v.weight, 0);
  const pValue = sampleRatioPValue(
    observed,
    variants.map((v) => v.weight),
  );

  const totals = new Map<string, Moments>();
  for (const cell of input.cells) {
    const id = cellId(cell.metric, cell.variant);
    totals.set(id, addMoments(totals.get(id) ?? EMPTY, cell));
  }

  const metrics = input.metrics.map((metric) =>
    analyzeMetric(
      metric,
      variants,
      variants.map((v) => totals.get(cellId(metric.key, v.key)) ?? EMPTY),
      alpha,
      input.minEffect,
    ),
  );

  const sampleRatio = {
    pValue,
    healthy: pValue >= SAMPLE_RATIO_ALPHA,
    arms: variants.map((v, i) => ({
      variant: v.key,
      observed: observed[i]!,
      expected: (totalUnits * v.weight) / totalWeight,
    })),
  };

  return {
    decision: decide(variants, metrics, sampleRatio.healthy, Math.min(...observed)),
    sampleRatio,
    adjustedAlpha: alpha,
    metrics,
    timeline: buildTimeline(input, variants, alpha),
  };
}

const cellId = (metric: string, variant: string) => JSON.stringify([metric, variant]);

function analyzeMetric(
  metric: ReportMetric,
  variants: ReportVariant[],
  moments: Moments[],
  alpha: number,
  minEffect: number,
): MetricReport {
  const { arms } = cupedEstimates(moments);
  const control = arms[0]!;
  const raw = arms.reduce((s, a) => s + a.rawVariance * a.n, 0);
  const adjusted = arms.reduce((s, a) => s + a.variance * a.n, 0);

  const comparisons = variants.slice(1).map((variant, i): Comparison => {
    const treatment = arms[i + 1]!;
    if (control.n < 2 || treatment.n < 2) return emptyComparison(variant.key);

    const effect = difference(control, treatment);
    const scale = Math.abs(control.mean);
    const tau = scale > 0 ? minEffect * scale : 0.1 * Math.sqrt(control.variance) || 1;
    const sequential = sequentialTest(effect, alpha, tau);
    const relativeInterval =
      scale > 0 && sequential.interval
        ? { lower: sequential.interval.lower / scale, upper: sequential.interval.upper / scale }
        : null;
    const enough = Math.min(control.n, treatment.n) >= MIN_UNITS_PER_ARM;
    return {
      variant: variant.key,
      delta: effect.delta,
      relative: scale > 0 ? effect.delta / scale : null,
      relativeInterval,
      fixed: fixedHorizonTest(effect, alpha),
      sequential,
      verdict: enough && relativeInterval ? verdictFor(metric, relativeInterval) : 'inconclusive',
    };
  });

  return {
    ...metric,
    arms: variants.map((v, i) => ({
      variant: v.key,
      n: arms[i]!.n,
      mean: arms[i]!.rawMean,
      standardDeviation: Math.sqrt(arms[i]!.rawVariance),
    })),
    varianceReduction: raw > 0 ? Math.max(0, 1 - adjusted / raw) : 0,
    comparisons,
  };
}

function emptyComparison(variant: string): Comparison {
  const nothing = { pValue: 1, interval: null };
  return {
    variant,
    delta: 0,
    relative: null,
    relativeInterval: null,
    fixed: nothing,
    sequential: nothing,
    verdict: 'inconclusive',
  };
}

function verdictFor(metric: ReportMetric, interval: Interval): Verdict {
  // Re-orient so that positive always means good.
  const good =
    metric.direction === 'increase' ? interval : { lower: -interval.upper, upper: -interval.lower };
  if (metric.role === 'guardrail') {
    if (good.upper < -metric.margin) return 'harmed';
    return good.lower > -metric.margin ? 'safe' : 'inconclusive';
  }
  if (good.lower > 0) return 'improved';
  return good.upper < 0 ? 'regressed' : 'inconclusive';
}

function decide(
  variants: ReportVariant[],
  metrics: MetricReport[],
  ratioHealthy: boolean,
  smallestArm: number,
): Decision {
  // A broken split invalidates every other number, so it is checked before anything else.
  if (!ratioHealthy) {
    return {
      status: 'invalid',
      variant: null,
      reasons: [
        'Sample ratio mismatch: units are not arriving in the configured split. Check for lost exposure events, redirects or bots before reading any metric.',
      ],
    };
  }
  if (smallestArm < MIN_UNITS_PER_ARM) {
    return {
      status: 'collecting',
      variant: null,
      reasons: [
        `The smallest arm has ${smallestArm} units; at least ${MIN_UNITS_PER_ARM} are needed.`,
      ],
    };
  }

  const reasons: string[] = [];
  const shippable: { variant: string; lift: number }[] = [];
  let eliminated = 0;
  const treatments = variants.slice(1);

  for (const { key } of treatments) {
    const of = (m: MetricReport) => m.comparisons.find((c) => c.variant === key)!;
    const primary = metrics.filter((m) => m.role === 'primary');
    const guardrails = metrics.filter((m) => m.role === 'guardrail');
    const harmed = guardrails.filter((m) => of(m).verdict === 'harmed');
    const regressed = primary.filter((m) => of(m).verdict === 'regressed');
    const improved = primary.filter((m) => of(m).verdict === 'improved');
    const pending = guardrails.filter((m) => of(m).verdict === 'inconclusive');

    if (harmed.length > 0 || regressed.length > 0) {
      eliminated++;
      for (const m of harmed) {
        reasons.push(`${key}: ${m.name} is worse than its ${percent(m.margin)} margin.`);
      }
      for (const m of regressed) reasons.push(`${key}: ${m.name} got worse.`);
    } else if (improved.length === primary.length && pending.length === 0) {
      const headline = improved[0]!;
      const lift = of(headline).relative ?? 0;
      shippable.push({ variant: key, lift: headline.direction === 'increase' ? lift : -lift });
      reasons.push(`${key}: ${names(improved)} improved, guardrails hold.`);
    } else if (improved.length === primary.length) {
      reasons.push(
        `${key}: ${names(improved)} improved, but ${names(pending)} cannot be cleared yet.`,
      );
    } else {
      reasons.push(`${key}: no conclusive change in ${names(primary)} yet.`);
    }
  }

  if (shippable.length > 0) {
    const best = shippable.reduce((a, b) => (b.lift > a.lift ? b : a));
    return { status: 'ship', variant: best.variant, reasons };
  }
  return {
    status: eliminated === treatments.length ? 'stop' : 'keep_running',
    variant: null,
    reasons,
  };
}

const names = (list: MetricReport[]) => list.map((m) => m.name).join(', ');
const percent = (x: number) => `${+(x * 100).toFixed(2)}%`;

/**
 * Cumulative primary-metric effect by day of first exposure. Each point uses all units exposed up to
 * that day with their metric values as known now.
 */
function buildTimeline(
  input: ReportInput,
  variants: ReportVariant[],
  alpha: number,
): Report['timeline'] {
  const days = [...new Set(input.cells.map((c) => c.day))].sort();
  return input.metrics
    .filter((m) => m.role === 'primary')
    .flatMap((metric) => {
      const series = variants.slice(1).map((v) => ({
        metric: metric.key,
        variant: v.key,
        points: [] as TimelinePoint[],
      }));
      const running = new Map<string, Moments>(variants.map((v) => [v.key, { ...EMPTY }]));
      for (const day of days) {
        for (const cell of input.cells) {
          if (cell.day !== day || cell.metric !== metric.key) continue;
          running.set(cell.variant, addMoments(running.get(cell.variant) ?? EMPTY, cell));
        }
        const moments = variants.map((v) => running.get(v.key)!);
        if (moments.some((m) => m.n < MIN_UNITS_PER_ARM)) continue;
        const result = analyzeMetric(metric, variants, moments, alpha, input.minEffect);
        result.comparisons.forEach((c, i) => {
          if (c.relative === null || !c.relativeInterval) return;
          series[i]!.points.push({
            day,
            units: moments.reduce((s, m) => s + m.n, 0),
            relative: c.relative,
            ...c.relativeInterval,
          });
        });
      }
      return series;
    });
}
