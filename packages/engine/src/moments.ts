/**
 * Sufficient statistics for one arm and one metric: everything the analysis needs, so the database
 * can aggregate and the statistics never touch per-user rows. `y` is the in-experiment metric value
 * and `x` is the same metric measured before exposure (the CUPED covariate).
 */
export interface Moments {
  n: number;
  sumY: number;
  sumYY: number;
  sumX: number;
  sumXX: number;
  sumXY: number;
}

export const EMPTY: Readonly<Moments> = { n: 0, sumY: 0, sumYY: 0, sumX: 0, sumXX: 0, sumXY: 0 };

export function addMoments(a: Readonly<Moments>, b: Readonly<Moments>): Moments {
  return {
    n: a.n + b.n,
    sumY: a.sumY + b.sumY,
    sumYY: a.sumYY + b.sumYY,
    sumX: a.sumX + b.sumX,
    sumXX: a.sumXX + b.sumXX,
    sumXY: a.sumXY + b.sumXY,
  };
}

export function observe(m: Moments, y: number, x = 0): void {
  m.n += 1;
  m.sumY += y;
  m.sumYY += y * y;
  m.sumX += x;
  m.sumXX += x * x;
  m.sumXY += x * y;
}

export interface ArmEstimate {
  n: number;
  /** Raw sample mean, for display. */
  rawMean: number;
  /** Covariate-adjusted mean. Equals the raw mean when θ is 0. */
  mean: number;
  /** Variance of the adjusted per-unit value. */
  variance: number;
  rawVariance: number;
}

function centered(m: Moments) {
  const n = m.n;
  return {
    yy: Math.max(0, m.sumYY - (m.sumY * m.sumY) / n),
    xx: Math.max(0, m.sumXX - (m.sumX * m.sumX) / n),
    xy: m.sumXY - (m.sumX * m.sumY) / n,
  };
}

/**
 * CUPED (Deng et al., 2013). θ is estimated within arms and pooled across them, so a treatment
 * effect on `y` cannot leak into the adjustment.
 */
export function cupedEstimates(arms: readonly Moments[]): { theta: number; arms: ArmEstimate[] } {
  const parts = arms.map((m) => (m.n > 1 ? centered(m) : { yy: 0, xx: 0, xy: 0 }));
  const xx = parts.reduce((s, p) => s + p.xx, 0);
  const xy = parts.reduce((s, p) => s + p.xy, 0);
  const theta = xx > 1e-12 ? xy / xx : 0;
  const n = arms.reduce((s, m) => s + m.n, 0);
  const grandX = n > 0 ? arms.reduce((s, m) => s + m.sumX, 0) / n : 0;

  return {
    theta,
    arms: arms.map((m, i) => {
      if (m.n === 0) return { n: 0, rawMean: 0, mean: 0, variance: 0, rawVariance: 0 };
      const { yy, xx: sxx, xy: sxy } = parts[i]!;
      const rawMean = m.sumY / m.n;
      const dof = Math.max(1, m.n - 1);
      return {
        n: m.n,
        rawMean,
        mean: rawMean - theta * (m.sumX / m.n - grandX),
        variance: Math.max(0, yy + theta * theta * sxx - 2 * theta * sxy) / dof,
        rawVariance: yy / dof,
      };
    }),
  };
}
