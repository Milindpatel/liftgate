import { randomBytes } from 'node:crypto';
import { BUCKETS, type ExperimentConfig, type MetricRole } from '@liftgate/engine';
import { transaction, type Pool, type Queryable } from './db.js';
import { AppError, conflict, isPgError, notFound } from './errors.js';
import { markDirty } from './ingest.js';
import { slotBuckets, type ExperimentInput, type LayerInput, type MetricInput } from './schemas.js';

export type Status = 'draft' | 'running' | 'stopped';

export interface Experiment extends ExperimentConfig {
  id: string;
  name: string;
  hypothesis: string;
  layer: string;
  status: Status;
  slotSize: number;
  alpha: number;
  minEffect: number;
  covariateDays: number;
  stopReason: string | null;
  createdAt: string;
  startedAt: string | null;
  stoppedAt: string | null;
  variants: { key: string; name: string; weight: number; isControl: boolean }[];
  metrics: {
    key: string;
    name: string;
    role: MetricRole;
    direction: 'increase' | 'decrease';
    margin: number;
  }[];
}

const SELECT = `
  SELECT e.id, e.key, e.name, e.hypothesis, e.layer_key AS layer, e.salt, l.salt AS "layerSalt",
         e.status, e.slot_size AS "slotSize", e.ramp_percent AS "rampPercent",
         json_build_object('start', coalesce(lower(e.slot), 0), 'end', coalesce(upper(e.slot), 0)) AS slot,
         e.targeting, e.overrides, e.alpha, e.min_effect AS "minEffect",
         e.covariate_days AS "covariateDays", e.stop_reason AS "stopReason",
         e.created_at AS "createdAt", e.started_at AS "startedAt", e.stopped_at AS "stoppedAt",
         (SELECT json_agg(json_build_object('key', v.key, 'name', v.name, 'weight', v.weight,
                                            'isControl', v.is_control) ORDER BY v.position)
            FROM variants v WHERE v.experiment_id = e.id) AS variants,
         (SELECT json_agg(json_build_object('key', m.key, 'name', m.name, 'role', em.role,
                                            'direction', m.direction, 'margin', em.margin)
                          ORDER BY em.position)
            FROM experiment_metrics em JOIN metrics m ON m.key = em.metric_key
           WHERE em.experiment_id = e.id) AS metrics
    FROM experiments e JOIN layers l ON l.key = e.layer_key`;

export async function listExperiments(db: Queryable): Promise<Experiment[]> {
  const { rows } = await db.query<Experiment>(
    `${SELECT} ORDER BY array_position(ARRAY['running','draft','stopped'], e.status), e.created_at DESC, e.key`,
  );
  return rows;
}

export async function getExperiment(db: Queryable, key: string): Promise<Experiment> {
  const { rows } = await db.query<Experiment>(`${SELECT} WHERE e.key = $1`, [key]);
  if (!rows[0]) throw notFound(`Experiment "${key}"`);
  return rows[0];
}

export async function getConfig(
  db: Queryable,
): Promise<{ version: string; experiments: ExperimentConfig[] }> {
  // One statement, therefore one snapshot: the version always describes exactly these experiments.
  const { rows } = await db.query<{ version: string; experiments: Experiment[] | null }>(
    `SELECT (SELECT version FROM config_version) AS version,
            (SELECT json_agg(to_json(r) ORDER BY r.key) FROM (${SELECT} WHERE e.status = 'running') r)
              AS experiments`,
  );
  const row = rows[0]!;
  return {
    version: row.version,
    // Whitelist fields: names and hypotheses have no business in an SDK payload.
    experiments: (row.experiments ?? []).map((e) => ({
      key: e.key,
      salt: e.salt,
      layerSalt: e.layerSalt,
      slot: e.slot,
      rampPercent: e.rampPercent,
      targeting: e.targeting,
      overrides: e.overrides,
      variants: e.variants.map(({ key, weight, isControl }) => ({ key, weight, isControl })),
    })),
  };
}

export async function getConfigVersion(db: Queryable): Promise<string> {
  const { rows } = await db.query<{ version: string }>('SELECT version FROM config_version');
  return rows[0]!.version;
}

const newSalt = () => randomBytes(8).toString('hex');

async function audit(db: Queryable, id: string, action: string, detail: object): Promise<void> {
  await db.query('INSERT INTO audit_log (experiment_id, action, detail) VALUES ($1, $2, $3)', [
    id,
    action,
    JSON.stringify(detail),
  ]);
}

export async function getAuditLog(db: Queryable, key: string) {
  const { id } = await getExperiment(db, key);
  const { rows } = await db.query<{ action: string; detail: object; createdAt: string }>(
    `SELECT action, detail, created_at AS "createdAt" FROM audit_log
      WHERE experiment_id = $1 ORDER BY id DESC`,
    [id],
  );
  return rows;
}

const bumpConfig = (db: Queryable) => db.query('UPDATE config_version SET version = version + 1');

export async function createExperiment(pool: Pool, input: ExperimentInput): Promise<Experiment> {
  return transaction(pool, async (db) => {
    const layer = await db.query('SELECT 1 FROM layers WHERE key = $1', [input.layer]);
    if (layer.rowCount === 0) throw notFound(`Layer "${input.layer}"`);
    const known = await db.query<{ key: string }>('SELECT key FROM metrics WHERE key = ANY($1)', [
      input.metrics.map((m) => m.key),
    ]);
    const missing = input.metrics.filter((m) => !known.rows.some((r) => r.key === m.key));
    if (missing.length > 0) throw notFound(`Metric "${missing[0]!.key}"`);

    const { rows } = await db
      .query<{ id: string }>(
        `INSERT INTO experiments (key, name, hypothesis, layer_key, salt, slot_size, targeting,
                                  overrides, alpha, min_effect, covariate_days)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
        [
          input.key,
          input.name,
          input.hypothesis,
          input.layer,
          newSalt(),
          slotBuckets(input.slotPercent),
          JSON.stringify(input.targeting),
          JSON.stringify(input.overrides),
          input.alpha,
          input.minEffect,
          input.covariateDays,
        ],
      )
      .catch(duplicateKey('Experiment', input.key));
    const id = rows[0]!.id;
    for (const [position, v] of input.variants.entries()) {
      await db.query(
        `INSERT INTO variants (experiment_id, key, name, weight, is_control, position)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [id, v.key, v.name, v.weight, v.isControl, position],
      );
    }
    for (const [position, m] of input.metrics.entries()) {
      await db.query(
        `INSERT INTO experiment_metrics (experiment_id, metric_key, role, margin, position)
         VALUES ($1, $2, $3, $4, $5)`,
        [id, m.key, m.role, m.margin, position],
      );
    }
    await audit(db, id, 'created', {});
    return getExperiment(db, input.key);
  });
}

/**
 * Starts a draft: reserves the first gap in the layer that is wide enough. The layer row lock makes
 * concurrent starts queue up; the exclusion constraint is the backstop if this logic is ever wrong.
 */
export async function startExperiment(
  pool: Pool,
  key: string,
  rampPercent: number,
): Promise<Experiment> {
  return transaction(pool, async (db) => {
    const current = await lockExperiment(db, key);
    if (current.status !== 'draft') {
      throw conflict(
        'invalid_transition',
        `Only a draft can be started; this one is ${current.status}`,
      );
    }
    await db.query('SELECT 1 FROM layers WHERE key = $1 FOR NO KEY UPDATE', [current.layer]);
    const { rows: taken } = await db.query<{ start: number; end: number }>(
      `SELECT lower(slot) AS start, upper(slot) AS end FROM experiments
        WHERE layer_key = $1 AND status = 'running' ORDER BY lower(slot)`,
      [current.layer],
    );
    const start = firstGap(taken, current.slotSize);
    if (start === null) {
      throw conflict(
        'layer_full',
        `Layer "${current.layer}" has no contiguous room for ${current.slotSize / 100}% of traffic`,
      );
    }
    await db.query(
      `UPDATE experiments SET status = 'running', started_at = now(), ramp_percent = $2,
              slot = int4range($3, $4) WHERE id = $1`,
      [current.id, rampPercent, start, start + current.slotSize],
    );
    await bumpConfig(db);
    await audit(db, current.id, 'started', {
      rampPercent,
      slot: [start, start + current.slotSize],
    });
    return getExperiment(db, key);
  });
}

export function firstGap(taken: { start: number; end: number }[], size: number): number | null {
  let cursor = 0;
  for (const range of taken) {
    if (range.start - cursor >= size) return cursor;
    cursor = Math.max(cursor, range.end);
  }
  return BUCKETS - cursor >= size ? cursor : null;
}

/**
 * Ramp-ups only add users, so every existing assignment survives. Ramp-downs are refused: they
 * would silently switch already-exposed users back to the default and bias the comparison.
 */
export async function rampExperiment(
  pool: Pool,
  key: string,
  rampPercent: number,
): Promise<Experiment> {
  return transaction(pool, async (db) => {
    const current = await lockExperiment(db, key);
    if (current.status !== 'running') {
      throw conflict('invalid_transition', 'Only a running experiment can be ramped');
    }
    if (rampPercent < current.rampPercent) {
      throw conflict(
        'ramp_down',
        `Ramp is already ${current.rampPercent}%. Ramping down would bias results; stop the experiment instead`,
      );
    }
    await db.query('UPDATE experiments SET ramp_percent = $2 WHERE id = $1', [
      current.id,
      rampPercent,
    ]);
    await bumpConfig(db);
    await audit(db, current.id, 'ramped', { from: current.rampPercent, to: rampPercent });
    return getExperiment(db, key);
  });
}

export async function stopExperiment(pool: Pool, key: string, reason: string): Promise<Experiment> {
  return transaction(pool, async (db) => {
    const current = await lockExperiment(db, key);
    if (current.status !== 'running') {
      throw conflict('invalid_transition', 'Only a running experiment can be stopped');
    }
    await db.query(
      `UPDATE experiments SET status = 'stopped', stopped_at = now(), stop_reason = $2 WHERE id = $1`,
      [current.id, reason],
    );
    // Clients may run a few minutes fast, so events "after" the stop can already be counted.
    const { rows } = await db.query<{ unitId: string }>(
      `SELECT DISTINCT x.unit_id AS "unitId" FROM exposures x JOIN events ev ON ev.unit_id = x.unit_id
        WHERE x.experiment_id = $1 AND ev.occurred_at >= now()`,
      [current.id],
    );
    await markDirty(
      db,
      rows.map((r) => r.unitId),
    );
    await bumpConfig(db);
    await audit(db, current.id, 'stopped', { reason });
    return getExperiment(db, key);
  });
}

/** NO KEY UPDATE, so a lifecycle change does not block exposure inserts checking their foreign key. */
async function lockExperiment(db: Queryable, key: string): Promise<Experiment> {
  const { rowCount } = await db.query(
    'SELECT 1 FROM experiments WHERE key = $1 FOR NO KEY UPDATE',
    [key],
  );
  if (rowCount === 0) throw notFound(`Experiment "${key}"`);
  return getExperiment(db, key);
}

function duplicateKey(kind: string, key: string) {
  return (error: unknown): never => {
    if (isPgError(error, '23505'))
      throw conflict('already_exists', `${kind} "${key}" already exists`);
    throw error;
  };
}

export async function createLayer(db: Queryable, input: LayerInput) {
  await db
    .query('INSERT INTO layers (key, name, salt) VALUES ($1, $2, $3)', [
      input.key,
      input.name,
      newSalt(),
    ])
    .catch(duplicateKey('Layer', input.key));
  return (await listLayers(db)).find((l) => l.key === input.key)!;
}

export interface Layer {
  key: string;
  name: string;
  slots: { experiment: string; start: number; end: number; rampPercent: number }[];
}

export async function listLayers(db: Queryable): Promise<Layer[]> {
  const { rows } = await db.query<Layer>(
    `SELECT l.key, l.name,
            coalesce((SELECT json_agg(json_build_object('experiment', e.key, 'start', lower(e.slot),
                                        'end', upper(e.slot), 'rampPercent', e.ramp_percent)
                                      ORDER BY lower(e.slot))
                        FROM experiments e
                       WHERE e.layer_key = l.key AND e.status = 'running'), '[]') AS slots
       FROM layers l ORDER BY l.key`,
  );
  return rows;
}

export async function createMetric(db: Queryable, input: MetricInput): Promise<MetricInput> {
  if (input.cap !== null && input.aggregation === 'conversion') {
    throw new AppError(
      400,
      'invalid_request',
      'A conversion metric is already 0 or 1; remove the cap',
    );
  }
  await db
    .query(
      `INSERT INTO metrics (key, name, event_name, aggregation, direction, cap)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [input.key, input.name, input.eventName, input.aggregation, input.direction, input.cap],
    )
    .catch(duplicateKey('Metric', input.key));
  return input;
}

export async function listMetrics(db: Queryable): Promise<MetricInput[]> {
  const { rows } = await db.query<MetricInput>(
    `SELECT key, name, event_name AS "eventName", aggregation, direction, cap FROM metrics ORDER BY key`,
  );
  return rows;
}
