import { describe, expect, it } from 'vitest';
import {
  cupedEstimates,
  EMPTY,
  fixedHorizonTest,
  lgamma,
  normalQuantile,
  normalSf,
  observe,
  Random,
  sampleRatioPValue,
  sampleSizePerArm,
  sequentialTest,
  simulatePeeking,
} from '../src/index.js';

describe('special functions', () => {
  it('match known values', () => {
    expect(normalSf(1.959963984540054)).toBeCloseTo(0.025, 12);
    expect(normalSf(-1)).toBeCloseTo(0.8413447460685429, 12);
    expect(normalSf(6) / 9.865876450376946e-10).toBeCloseTo(1, 9);
    expect(normalQuantile(0.975)).toBeCloseTo(1.959963984540054, 10);
    expect(normalQuantile(0.001)).toBeCloseTo(-3.090232306167813, 10);
    expect(lgamma(10)).toBeCloseTo(Math.log(362_880), 10);
    expect(lgamma(0.5)).toBeCloseTo(Math.log(Math.PI) / 2, 10);
  });
});

describe('cupedEstimates', () => {
  it('matches a hand-computed mean and variance without a covariate', () => {
    const m = { ...EMPTY };
    [2, 4, 4, 4, 5, 5, 7, 9].forEach((y) => observe(m, y));
    const { theta, arms } = cupedEstimates([m]);
    expect(theta).toBe(0);
    expect(arms[0]!.mean).toBe(5);
    expect(arms[0]!.variance).toBeCloseTo(32 / 7, 12);
  });

  it('removes about ρ² of the variance and leaves the effect unbiased', () => {
    const random = new Random(1);
    const arms = [{ ...EMPTY }, { ...EMPTY }];
    for (let i = 0; i < 40_000; i++) {
      const x = random.normal();
      observe(arms[i % 2]!, (i % 2) * 0.5 + 0.8 * x + 0.6 * random.normal(), x);
    }
    const [control, treatment] = cupedEstimates(arms).arms;
    expect(1 - control!.variance / control!.rawVariance).toBeCloseTo(0.64, 1);
    expect(treatment!.mean - control!.mean).toBeCloseTo(0.5, 1);
  });
});

describe('sequentialTest', () => {
  it('excludes zero from the interval exactly when p < α', () => {
    for (let z = 0; z < 6; z += 0.05) {
      const { pValue, interval } = sequentialTest({ delta: z, variance: 1 }, 0.05, 0.7);
      expect(interval!.lower > 0).toBe(pValue < 0.05);
    }
  });

  it('is more conservative than the fixed-horizon test', () => {
    const effect = { delta: 2, variance: 1 };
    expect(sequentialTest(effect, 0.05, 1).pValue).toBeGreaterThan(
      fixedHorizonTest(effect, 0.05).pValue,
    );
  });

  it('claims nothing when there is no variance', () => {
    expect(sequentialTest({ delta: 1, variance: 0 }, 0.05, 1)).toEqual({
      pValue: 1,
      interval: null,
    });
  });

  it('keeps its error rate under daily peeking, where the classical test does not', () => {
    const result = simulatePeeking({
      runs: 400,
      looks: 20,
      unitsPerLook: 200,
      effect: 0,
      correlation: 0.5,
      alpha: 0.05,
      minEffect: 0.1,
      seed: 11,
    });
    expect(result.fixedEver).toBeGreaterThan(0.15);
    expect(result.sequentialEver).toBeLessThan(0.05);
    expect(result.coverage).toBeGreaterThan(0.95);
  });

  it('finds a real effect, and finds it more often with CUPED', () => {
    const result = simulatePeeking({
      runs: 200,
      looks: 20,
      unitsPerLook: 200,
      effect: 0.1,
      correlation: 0.7,
      alpha: 0.05,
      minEffect: 0.1,
      seed: 12,
    });
    expect(result.sequentialEver).toBeGreaterThan(0.8);
    expect(result.sequentialEver).toBeGreaterThan(result.sequentialWithoutCuped);
  });
});

describe('sampleRatioPValue', () => {
  it('accepts a fair split and rejects a broken one', () => {
    expect(sampleRatioPValue([5_030, 4_970], [1, 1])).toBeGreaterThan(0.05);
    expect(sampleRatioPValue([5_300, 4_700], [1, 1])).toBeLessThan(0.001);
    expect(sampleRatioPValue([7_500, 2_500], [3, 1])).toBeGreaterThan(0.05);
    expect(sampleRatioPValue([0, 0], [1, 1])).toBe(1);
  });
});

describe('sampleSizePerArm', () => {
  const input = { mean: 10, standardDeviation: 10, relativeEffect: 0.05, alpha: 0.05, power: 0.8 };

  it('matches the textbook formula', () => {
    // 2 · 100 · (1.95996 + 0.84162)² / 0.25
    expect(sampleSizePerArm(input)).toBe(6280);
  });

  it('shrinks with a useful covariate', () => {
    expect(sampleSizePerArm({ ...input, covariateCorrelation: 0.6 })).toBe(4019);
  });
});
