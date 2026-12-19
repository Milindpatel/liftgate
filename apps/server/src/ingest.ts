import { transaction, type Pool, type Queryable } from './db.js';
import type { IngestInput } from './schemas.js';

export interface IngestResult {
  accepted: { exposures: number; events: number };
  /** Events whose id was already stored. Expected whenever a client retries. */
  duplicateEvents: number;
  rejected: { kind: 'exposure' | 'event'; index: number; reason: string }[];
}

const MAX_CLOCK_SKEW_MS = 5 * 60_000;

/**
 * Stores a batch and marks every affected unit dirty, in one transaction. Bad items are rejected
 * individually so one misconfigured caller cannot wedge an SDK's whole queue.
 */
export async function ingest(pool: Pool, batch: IngestInput): Promise<IngestResult> {
  const latest = Date.now() + MAX_CLOCK_SKEW_MS;
  const rejected: IngestResult['rejected'] = [];

  return transaction(pool, async (db) => {
    const windows = await experimentWindows(
      db,
      batch.exposures.map((e) => e.experiment),
    );

    // Earliest exposure per (experiment, unit, variant): ON CONFLICT cannot touch a row twice.
    const exposures = new Map<string, { id: string; unit: string; variant: string; at: number }>();
    batch.exposures.forEach((e, index) => {
      const window = windows.get(e.experiment);
      const at = Date.parse(e.occurredAt);
      const reason = !window
        ? 'unknown or never-started experiment'
        : !window.variants.includes(e.variant)
          ? 'unknown variant'
          : at > latest
            ? 'timestamp is in the future'
            : at < window.startedAt - MAX_CLOCK_SKEW_MS || at > window.stoppedAt
              ? 'outside the experiment window'
              : null;
      if (reason || !window) {
        rejected.push({ kind: 'exposure', index, reason: reason! });
        return;
      }
      const id = JSON.stringify([window.id, e.unitId, e.variant]);
      const existing = exposures.get(id);
      if (!existing || at < existing.at) {
        exposures.set(id, { id: window.id, unit: e.unitId, variant: e.variant, at });
      }
    });

    const events = new Map<string, IngestInput['events'][number]>();
    let acceptedEvents = 0;
    batch.events.forEach((e, index) => {
      if (Date.parse(e.occurredAt) > latest) {
        rejected.push({ kind: 'event', index, reason: 'timestamp is in the future' });
        return;
      }
      acceptedEvents++;
      if (!events.has(e.id)) events.set(e.id, e);
    });

    // Rows are written in key order everywhere so that overlapping batches cannot deadlock.
    const exposureRows = sorted([...exposures.values()], (e) => `${e.id}\0${e.unit}\0${e.variant}`);
    if (exposureRows.length > 0) {
      await db.query(
        `INSERT INTO exposures (experiment_id, unit_id, variant_key, first_at)
         SELECT * FROM unnest($1::uuid[], $2::text[], $3::text[], $4::timestamptz[])
         ON CONFLICT (experiment_id, unit_id, variant_key)
         DO UPDATE SET first_at = excluded.first_at WHERE excluded.first_at < exposures.first_at`,
        [
          exposureRows.map((e) => e.id),
          exposureRows.map((e) => e.unit),
          exposureRows.map((e) => e.variant),
          exposureRows.map((e) => new Date(e.at)),
        ],
      );
    }

    const eventRows = sorted([...events.values()], (e) => e.id);
    let inserted = 0;
    if (eventRows.length > 0) {
      const result = await db.query(
        `INSERT INTO events (id, unit_id, name, value, occurred_at)
         SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::float8[], $5::timestamptz[])
         ON CONFLICT (id) DO NOTHING`,
        [
          eventRows.map((e) => e.id),
          eventRows.map((e) => e.unitId),
          eventRows.map((e) => e.name),
          eventRows.map((e) => e.value),
          eventRows.map((e) => e.occurredAt),
        ],
      );
      inserted = result.rowCount ?? 0;
    }

    await markDirty(db, [...exposureRows.map((e) => e.unit), ...eventRows.map((e) => e.unitId)]);
    return {
      accepted: {
        exposures: batch.exposures.length - rejectedOf(rejected, 'exposure'),
        events: inserted,
      },
      duplicateEvents: acceptedEvents - inserted,
      rejected,
    };
  });
}

/**
 * DO UPDATE rather than DO NOTHING is load-bearing. It takes a row lock that is held until this
 * transaction commits, so a worker (which uses SKIP LOCKED) cannot claim an already-dirty unit,
 * recompute it without seeing our uncommitted events, and clear the flag.
 */
export async function markDirty(db: Queryable, unitIds: string[]): Promise<void> {
  const units = [...new Set(unitIds)].sort();
  if (units.length === 0) return;
  await db.query(
    `INSERT INTO dirty_units (unit_id) SELECT * FROM unnest($1::text[])
     ON CONFLICT (unit_id) DO UPDATE SET marked_at = dirty_units.marked_at`,
    [units],
  );
}

async function experimentWindows(db: Queryable, keys: string[]) {
  const { rows } = await db.query<{
    key: string;
    id: string;
    startedAt: Date;
    stoppedAt: Date | null;
    variants: string[];
  }>(
    `SELECT e.key, e.id, e.started_at AS "startedAt", e.stopped_at AS "stoppedAt",
            array_agg(v.key) AS variants
       FROM experiments e JOIN variants v ON v.experiment_id = e.id
      WHERE e.key = ANY($1) AND e.started_at IS NOT NULL GROUP BY e.id`,
    [[...new Set(keys)]],
  );
  return new Map(
    rows.map((r) => [
      r.key,
      {
        id: r.id,
        startedAt: r.startedAt.getTime(),
        stoppedAt: r.stoppedAt?.getTime() ?? Infinity,
        variants: r.variants,
      },
    ]),
  );
}

const rejectedOf = (list: IngestResult['rejected'], kind: string) =>
  list.filter((r) => r.kind === kind).length;

function sorted<T>(items: T[], by: (item: T) => string): T[] {
  return items
    .map((item) => [by(item), item] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, item]) => item);
}
