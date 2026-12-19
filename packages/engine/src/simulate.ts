import { difference, fixedHorizonTest, sampleRatioPValue, sequentialTest } from './inference.js';
import { cupedEstimates, EMPTY, observe, type Moments } from './moments.js';
import { Random } from './random.js';

export interface PeekingSimulation {
  runs: number;
  looks: number;
  unitsPerLook: number;
  /** True relative effect. 0 makes it an A/A test. */
  effect: number;
  /** Correlation between the covariate and the metric. */
  correlation: number;
  alpha: number;
  minEffect: number;
  seed: number;
}

export interface PeekingResult {
  /** Share of runs in which the test was significant at *any* look. */
  fixedEver: number;
  sequentialEver: number;
  sequentialWithoutCuped: number;
  /** Share of runs in which the sequential interval covered the truth at *every* look. */
  coverage: number;
  sampleRatioFalseAlarms: number;
}

/** Monte-Carlo estimate of how each test behaves when someone checks it after every batch. */
export function simulatePeeking(options: PeekingSimulation): PeekingResult {
  const random = new Random(options.seed);
  const mean = 10;
  const sd = 10;
  const delta = mean * options.effect;
  const residual = Math.sqrt(1 - options.correlation ** 2);
  const hits = { fixed: 0, sequential: 0, raw: 0, covered: 0, ratio: 0 };

  for (let run = 0; run < options.runs; run++) {
    const arms: [Moments, Moments] = [{ ...EMPTY }, { ...EMPTY }];
    let fixed = false;
    let sequential = false;
    let raw = false;
    let covered = true;
    let ratio = false;
    for (let look = 0; look < options.looks; look++) {
      for (let i = 0; i < options.unitsPerLook; i++) {
        const arm = random.bernoulli(0.5) ? 1 : 0;
        const x = random.normal();
        const y = mean + arm * delta + sd * (options.correlation * x + residual * random.normal());
        observe(arms[arm], y, x);
      }
      const { arms: estimates } = cupedEstimates(arms);
      const [control, treatment] = [estimates[0]!, estimates[1]!];
      const effect = difference(control, treatment);
      const tau = options.minEffect * Math.abs(control.mean);
      const result = sequentialTest(effect, options.alpha, tau);
      fixed ||= fixedHorizonTest(effect, options.alpha).pValue < options.alpha;
      sequential ||= result.pValue < options.alpha;
      const interval = result.interval!;
      covered &&= interval.lower <= delta && delta <= interval.upper;
      const unadjusted = {
        delta: treatment.rawMean - control.rawMean,
        variance: control.rawVariance / control.n + treatment.rawVariance / treatment.n,
      };
      raw ||= sequentialTest(unadjusted, options.alpha, tau).pValue < options.alpha;
      ratio ||= sampleRatioPValue([arms[0].n, arms[1].n], [1, 1]) < 0.001;
    }
    hits.fixed += Number(fixed);
    hits.sequential += Number(sequential);
    hits.raw += Number(raw);
    hits.covered += Number(covered);
    hits.ratio += Number(ratio);
  }
  return {
    fixedEver: hits.fixed / options.runs,
    sequentialEver: hits.sequential / options.runs,
    sequentialWithoutCuped: hits.raw / options.runs,
    coverage: hits.covered / options.runs,
    sampleRatioFalseAlarms: hits.ratio / options.runs,
  };
}
