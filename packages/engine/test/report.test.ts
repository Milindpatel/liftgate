import { describe, expect, it } from 'vitest';
import { buildReport, type ReportCell, type ReportInput } from '../src/index.js';

/** A cell whose n units have exactly this mean and (population) standard deviation. */
function cell(variant: string, metric: string, n: number, mean: number, sd: number): ReportCell {
  const sumYY = n * (sd * sd + mean * mean);
  return {
    day: '2026-01-01',
    variant,
    metric,
    n,
    sumY: n * mean,
    sumYY,
    sumX: 0,
    sumXX: 0,
    sumXY: 0,
  };
}

function input(
  cells: ReportCell[],
  unitCounts: Record<string, number> = { control: 10_000, a: 10_000 },
): ReportInput {
  return {
    variants: Object.keys(unitCounts).map((key) => ({
      key,
      weight: 1,
      isControl: key === 'control',
    })),
    metrics: [
      { key: 'clicks', name: 'Clicks', role: 'primary', direction: 'increase', margin: 0 },
      { key: 'errors', name: 'Errors', role: 'guardrail', direction: 'decrease', margin: 0.1 },
    ],
    cells,
    unitCounts,
    alpha: 0.05,
    minEffect: 0.05,
  };
}
const control = [
  cell('control', 'clicks', 10_000, 10, 10),
  cell('control', 'errors', 10_000, 1, 1),
];
const decide = (clicks: number, errors: number) =>
  buildReport(
    input([
      ...control,
      cell('a', 'clicks', 10_000, clicks, 10),
      cell('a', 'errors', 10_000, errors, 1),
    ]),
  ).decision;

describe('buildReport', () => {
  it('ships a treatment that improves the primary metric and holds its guardrails', () => {
    expect(decide(11, 1)).toMatchObject({ status: 'ship', variant: 'a' });
  });

  it('does not ship a win that breaks a guardrail', () => {
    const decision = decide(11, 1.3);
    expect(decision.status).toBe('stop');
    expect(decision.reasons[0]).toContain('worse than its 10% margin');
  });

  it('waits while a guardrail cannot be cleared', () => {
    const decision = decide(11, 1.08);
    expect(decision.status).toBe('keep_running');
    expect(decision.reasons[0]).toContain('cannot be cleared yet');
  });

  it('stops on a regression and keeps running without evidence', () => {
    expect(decide(9, 1).status).toBe('stop');
    expect(decide(10.05, 1).status).toBe('keep_running');
  });

  it('treats a decrease as good for a lower-is-better guardrail', () => {
    expect(decide(11, 0.5).status).toBe('ship');
  });

  it('refuses to conclude anything from a mismatched split', () => {
    const report = buildReport(
      input([...control, cell('a', 'clicks', 8_000, 20, 10), cell('a', 'errors', 8_000, 1, 1)], {
        control: 10_000,
        a: 8_000,
      }),
    );
    expect(report.sampleRatio.healthy).toBe(false);
    expect(report.decision).toMatchObject({ status: 'invalid', variant: null });
  });

  it('collects data until every arm is large enough', () => {
    const report = buildReport(input([], { control: 50, a: 48 }));
    expect(report.decision.status).toBe('collecting');
    expect(report.metrics[0]!.comparisons[0]!.sequential.interval).toBeNull();
  });

  it('corrects α for several treatments and picks the larger winner', () => {
    const report = buildReport(
      input(
        [
          ...control,
          cell('a', 'clicks', 10_000, 11, 10),
          cell('a', 'errors', 10_000, 1, 1),
          cell('b', 'clicks', 10_000, 12, 10),
          cell('b', 'errors', 10_000, 1, 1),
        ],
        { control: 10_000, a: 10_000, b: 10_000 },
      ),
    );
    expect(report.adjustedAlpha).toBe(0.025);
    expect(report.decision.variant).toBe('b');
  });

  it('accumulates the timeline across days up to the full result', () => {
    const second = (c: ReportCell) => ({ ...c, day: '2026-01-02' });
    const day1 = [
      ...control,
      cell('a', 'clicks', 10_000, 11, 10),
      cell('a', 'errors', 10_000, 1, 1),
    ];
    const report = buildReport(
      input([...day1.map(second), ...day1], { control: 20_000, a: 20_000 }),
    );
    const [first, last] = report.timeline[0]!.points;
    expect([first!.units, last!.units]).toEqual([20_000, 40_000]);
    expect(last!.upper - last!.lower).toBeLessThan(first!.upper - first!.lower);
    expect(last!.relative).toBe(report.metrics[0]!.comparisons[0]!.relative);
  });
});
