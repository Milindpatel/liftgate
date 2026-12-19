import { buildReport, type Report, type ReportCell } from '@liftgate/engine';
import { transaction, type Pool, type Queryable } from './db.js';
import { getExperiment, type Experiment } from './experiments.js';
import { conflict } from './errors.js';

export interface Results extends Report {
  /** Units that saw more than one variant. Excluded from the analysis. */
  crossovers: number;
  /** Units waiting for a worker, across all experiments. Above 0, the numbers are still settling. */
  backlog: number;
}

/** All queries share one snapshot, so the arm counts and the metric sums describe the same units. */
export function getResults(pool: Pool, key: string): Promise<Results> {
  return transaction(
    pool,
    (db) => computeResults(db, key),
    'ISOLATION LEVEL REPEATABLE READ READ ONLY',
  );
}

/** Aggregates to sufficient statistics in SQL; per-unit rows never leave the database. */
async function computeResults(db: Queryable, key: string): Promise<Results> {
  const experiment: Experiment = await getExperiment(db, key);
  if (experiment.status === 'draft') {
    throw conflict('not_started', 'A draft has no results yet');
  }
  const units = await db.query<{ variant: string; crossover: boolean; n: number }>(
    `SELECT variant_key AS variant, crossover, count(*)::int AS n FROM unit_states
      WHERE experiment_id = $1 GROUP BY 1, 2`,
    [experiment.id],
  );
  const cells = await db.query<ReportCell>(
    `SELECT to_char(s.first_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, s.variant_key AS variant,
            um.metric_key AS metric, count(*)::int AS n,
            sum(um.y) AS "sumY", sum(um.y * um.y) AS "sumYY",
            sum(um.x) AS "sumX", sum(um.x * um.x) AS "sumXX", sum(um.x * um.y) AS "sumXY"
       FROM unit_states s
       JOIN unit_metrics um ON um.experiment_id = s.experiment_id AND um.unit_id = s.unit_id
      WHERE s.experiment_id = $1 AND NOT s.crossover GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`,
    [experiment.id],
  );
  const backlog = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM dirty_units');

  const unitCounts: Record<string, number> = {};
  let crossovers = 0;
  for (const row of units.rows) {
    if (row.crossover) crossovers += row.n;
    else unitCounts[row.variant] = row.n;
  }
  return {
    ...buildReport({
      variants: experiment.variants,
      metrics: experiment.metrics,
      cells: cells.rows,
      unitCounts,
      alpha: experiment.alpha,
      minEffect: experiment.minEffect,
    }),
    crossovers,
    backlog: backlog.rows[0]!.n,
  };
}
