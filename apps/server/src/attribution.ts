import { transaction, type Pool } from './db.js';

/**
 * Claims a batch of dirty units and recomputes their derived rows from the raw facts.
 *
 * Recomputing (instead of incrementing counters per event) makes the result a pure function of the
 * stored facts: late, duplicated and out-of-order delivery all converge on the same numbers, and a
 * crash mid-batch rolls back to "still dirty". Any number of workers can run this concurrently.
 */
export async function processDirtyUnits(pool: Pool, limit: number): Promise<number> {
  return transaction(pool, async (db) => {
    const { rows } = await db.query<{ unit_id: string }>(
      `DELETE FROM dirty_units WHERE unit_id IN (
         SELECT unit_id FROM dirty_units ORDER BY marked_at LIMIT $1 FOR UPDATE SKIP LOCKED
       ) RETURNING unit_id`,
      [limit],
    );
    if (rows.length === 0) return 0;
    const units = rows.map((r) => r.unit_id);

    await db.query(
      `INSERT INTO unit_states (experiment_id, unit_id, variant_key, first_at, crossover)
       SELECT experiment_id, unit_id, (array_agg(variant_key ORDER BY first_at, variant_key))[1],
              min(first_at), count(*) > 1
         FROM exposures WHERE unit_id = ANY($1) GROUP BY experiment_id, unit_id
       ON CONFLICT (experiment_id, unit_id) DO UPDATE
         SET variant_key = excluded.variant_key, first_at = excluded.first_at,
             crossover = excluded.crossover`,
      [units],
    );

    // y: the metric from first exposure until the experiment stopped.
    // x: the same metric over the covariate window before first exposure, used by CUPED.
    await db.query(
      `INSERT INTO unit_metrics (experiment_id, unit_id, metric_key, y, x)
       SELECT s.experiment_id, s.unit_id, m.key,
              metric_value(m.aggregation, m.cap, agg.y_count, agg.y_sum),
              metric_value(m.aggregation, m.cap, agg.x_count, agg.x_sum)
         FROM unit_states s
         JOIN experiments e ON e.id = s.experiment_id
         JOIN experiment_metrics em ON em.experiment_id = e.id
         JOIN metrics m ON m.key = em.metric_key
        CROSS JOIN LATERAL (
          SELECT count(*) FILTER (WHERE ev.occurred_at >= s.first_at) AS y_count,
                 sum(ev.value) FILTER (WHERE ev.occurred_at >= s.first_at) AS y_sum,
                 count(*) FILTER (WHERE ev.occurred_at < s.first_at) AS x_count,
                 sum(ev.value) FILTER (WHERE ev.occurred_at < s.first_at) AS x_sum
            FROM events ev
           WHERE ev.unit_id = s.unit_id AND ev.name = m.event_name
             AND ev.occurred_at >= s.first_at - make_interval(days => e.covariate_days)
             AND ev.occurred_at < coalesce(e.stopped_at, 'infinity')
        ) agg
        WHERE s.unit_id = ANY($1)
       ON CONFLICT (experiment_id, unit_id, metric_key) DO UPDATE SET y = excluded.y, x = excluded.x`,
      [units],
    );
    return units.length;
  });
}

/** Processes until the queue is empty. Returns the number of units recomputed. */
export async function drain(pool: Pool, batchSize = 500): Promise<number> {
  let total = 0;
  for (;;) {
    const processed = await processDirtyUnits(pool, batchSize);
    if (processed === 0) return total;
    total += processed;
  }
}
