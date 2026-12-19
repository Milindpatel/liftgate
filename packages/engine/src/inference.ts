import type { ArmEstimate } from './moments.js';
import { lgamma, normalQuantile, normalSf } from './special.js';

export interface Interval {
  lower: number;
  upper: number;
}

export interface TestResult {
  pValue: number;
  /** Null when there is no observed variance, so nothing can be said. */
  interval: Interval | null;
}

export interface Effect {
  /** Treatment mean minus control mean, in metric units. */
  delta: number;
  /** Squared standard error of `delta`. */
  variance: number;
}

export function difference(control: ArmEstimate, treatment: ArmEstimate): Effect {
  return {
    delta: treatment.mean - control.mean,
    variance: control.variance / control.n + treatment.variance / treatment.n,
  };
}

/** Classical two-sided z-test. Valid only if you look once, at a sample size chosen in advance. */
export function fixedHorizonTest({ delta, variance }: Effect, alpha: number): TestResult {
  if (variance <= 0) return NO_EVIDENCE;
  const se = Math.sqrt(variance);
  const half = normalQuantile(1 - alpha / 2) * se;
  return {
    pValue: Math.min(1, 2 * normalSf(Math.abs(delta) / se)),
    interval: { lower: delta - half, upper: delta + half },
  };
}

/**
 * Mixture sequential probability ratio test with a N(0, τ²) mixture over the effect (Johari et al.,
 * 2017). The p-value and interval hold *simultaneously over all sample sizes*, so the experiment can
 * be monitored continuously and stopped at any time without inflating the false-positive rate.
 *
 * τ sets where the test is most sensitive; a sensible choice is the smallest effect worth shipping.
 * Validity does not depend on getting it right, only power does.
 */
export function sequentialTest(
  { delta, variance: v }: Effect,
  alpha: number,
  tau: number,
): TestResult {
  if (v <= 0) return NO_EVIDENCE;
  const t2 = tau * tau;
  const logLikelihoodRatio =
    0.5 * Math.log(v / (v + t2)) + (t2 * delta * delta) / (2 * v * (v + t2));
  const half = Math.sqrt(
    ((v * (v + t2)) / t2) * (2 * Math.log(1 / alpha) + Math.log((v + t2) / v)),
  );
  return {
    pValue: Math.min(1, Math.exp(-logLikelihoodRatio)),
    interval: { lower: delta - half, upper: delta + half },
  };
}

/** No observed variance (e.g. nobody has converted yet): claim nothing. */
const NO_EVIDENCE: TestResult = { pValue: 1, interval: null };

/**
 * Sample-ratio-mismatch check: a sequential multinomial test with a Dirichlet mixture (Lindon &
 * Malek, 2022). Like `sequentialTest`, it can be re-run on every page load; a χ² test cannot.
 */
export function sampleRatioPValue(counts: readonly number[], weights: readonly number[]): number {
  const total = weights.reduce((a, b) => a + b, 0);
  const n = counts.reduce((a, b) => a + b, 0);
  if (n === 0) return 1;
  // Concentration of the prior around the expected split: small enough to notice a real imbalance.
  const concentration = 100 * counts.length;
  let logBayesFactor = lgamma(concentration) - lgamma(concentration + n);
  counts.forEach((count, i) => {
    const theta = weights[i]! / total;
    const a = theta * concentration;
    logBayesFactor += lgamma(a + count) - lgamma(a) - count * Math.log(theta);
  });
  return Math.min(1, Math.exp(-logBayesFactor));
}

export interface PowerInput {
  mean: number;
  standardDeviation: number;
  /** Smallest relative change worth detecting, e.g. 0.05 for 5%. */
  relativeEffect: number;
  alpha: number;
  power: number;
  /** Correlation between the metric and its pre-exposure value; CUPED shrinks variance by 1 − ρ². */
  covariateCorrelation?: number;
}

/** Units needed per arm for a fixed-horizon two-sided test. */
export function sampleSizePerArm(input: PowerInput): number {
  const delta = Math.abs(input.mean * input.relativeEffect);
  if (delta === 0) throw new RangeError('mean and relativeEffect must be non-zero');
  const z = normalQuantile(1 - input.alpha / 2) + normalQuantile(input.power);
  const rho = input.covariateCorrelation ?? 0;
  const variance = input.standardDeviation ** 2 * (1 - rho * rho);
  return Math.ceil((2 * variance * z * z) / (delta * delta));
}
