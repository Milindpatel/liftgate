/** Monte-Carlo check of the statistics engine: `npm run validate:stats`. */
import { simulatePeeking } from './index.js';

const base = {
  runs: 2000,
  looks: 28,
  unitsPerLook: 500,
  correlation: 0.6,
  alpha: 0.05,
  minEffect: 0.05,
  seed: 7,
};
const percent = (x: number) => `${(x * 100).toFixed(1)}%`;

console.log(`${base.runs} simulated experiments, ${base.looks} daily looks, α = ${base.alpha}\n`);
console.table(
  [0, 0.03, 0.05].map((effect) => {
    const r = simulatePeeking({ ...base, effect });
    return {
      'true lift': percent(effect),
      'fixed test, ever significant': percent(r.fixedEver),
      'sequential, ever significant': percent(r.sequentialEver),
      'sequential, no CUPED': percent(r.sequentialWithoutCuped),
      'interval covers truth at every look': percent(r.coverage),
      'SRM false alarms': percent(r.sampleRatioFalseAlarms),
    };
  }),
);
