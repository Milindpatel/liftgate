import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Random } from '@liftgate/engine';
import { LiftgateClient } from '@liftgate/sdk';
import { drain, processDirtyUnits } from '../src/attribution.js';
import type { Results } from '../src/results.js';
import {
  ago,
  createHarness,
  SDK_KEY,
  seedCatalog,
  startBackdated,
  type Harness,
} from './helpers.js';

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
  await seedCatalog(h);
});
afterAll(() => h.close());

let counter = 0;
const event = (unitId: string, name: string, hoursAgo: number, value = 1) => ({
  id: `e${counter++}`,
  unitId,
  name,
  value,
  occurredAt: ago(hoursAgo),
});
const exposure = (experiment: string, unitId: string, variant: string, hoursAgo: number) => ({
  experiment,
  unitId,
  variant,
  occurredAt: ago(hoursAgo),
});
const small = { slotPercent: 10 };

async function metricsOf(experiment: string, unitId: string) {
  const { rows } = await h.pool.query<{ metric_key: string; y: number; x: number }>(
    `SELECT metric_key, y, x FROM unit_metrics JOIN experiments e ON e.id = experiment_id
      WHERE e.key = $1 AND unit_id = $2`,
    [experiment, unitId],
  );
  return Object.fromEntries(rows.map((r) => [r.metric_key, [r.y, r.x]]));
}

describe('attribution', () => {
  it('splits events at first exposure, caps per unit, and respects the covariate window', async () => {
    await startBackdated(h, 'windows', 10, { ...small, covariateDays: 2 });
    await h.send({
      exposures: [
        exposure('windows', 'w1', 'control', 24),
        exposure('windows', 'w1', 'control', 30),
      ],
      events: [
        event('w1', 'purchase', 20, 80),
        event('w1', 'purchase', 10, 70), // 150 in total, capped at 100
        event('w1', 'view', 27), // after the earlier of the two exposures
        event('w1', 'view', 40), // before exposure: covariate
        event('w1', 'view', 24 * 5), // older than the covariate window
      ],
    });
    await drain(h.pool);
    expect(await metricsOf('windows', 'w1')).toEqual({
      purchase: [1, 0],
      revenue: [100, 0],
      views: [1, 1],
    });
  });

  it('ignores events after the experiment stopped', async () => {
    await startBackdated(h, 'stopped', 10, small);
    await h.send({ exposures: [exposure('stopped', 's1', 'control', 48)] });
    await h.admin('POST', '/experiments/stopped/stop', { reason: 'Done' });
    await h.pool.query(
      `UPDATE experiments SET stopped_at = now() - interval '1 day' WHERE key = 'stopped'`,
    );
    await h.send({ events: [event('s1', 'view', 30), event('s1', 'view', 1)] });
    await drain(h.pool);
    expect((await metricsOf('stopped', 's1')).views).toEqual([1, 0]);
  });

  it('is idempotent and rejects bad items without failing the batch', async () => {
    await startBackdated(h, 'replay', 10, small);
    const good = event('p1', 'view', 1);
    const batch = {
      exposures: [
        exposure('replay', 'p1', 'control', 5),
        exposure('replay', 'p1', 'nope', 5),
        exposure('ghost', 'p1', 'control', 5),
        exposure('replay', 'p1', 'treatment', 24 * 30),
      ],
      events: [good, good, { ...event('p1', 'view', 0), occurredAt: ago(-2) }],
    };
    const first = await h.send(batch);
    expect(first.status).toBe(202);
    expect(first.body).toMatchObject({ accepted: { exposures: 1, events: 1 }, duplicateEvents: 1 });
    expect((first.body.rejected as { reason: string }[]).map((r) => r.reason)).toEqual([
      'unknown variant',
      'unknown or never-started experiment',
      'outside the experiment window',
      'timestamp is in the future',
    ]);
    expect((await h.send(batch)).body).toMatchObject({
      accepted: { events: 0 },
      duplicateEvents: 2,
    });
    await drain(h.pool);
    expect((await metricsOf('replay', 'p1')).views).toEqual([1, 0]);
  });

  it('excludes units that saw two variants', async () => {
    await startBackdated(h, 'cross', 10, small);
    await h.send({
      exposures: [
        exposure('cross', 'c1', 'control', 5),
        exposure('cross', 'c1', 'treatment', 4),
        exposure('cross', 'c2', 'control', 5),
      ],
    });
    await drain(h.pool);
    const { body } = await h.admin<Results>('GET', '/experiments/cross/results');
    expect(body.crossovers).toBe(1);
    expect(body.sampleRatio.arms.map((a) => a.observed)).toEqual([1, 0]);
  });

  it('gives the same answer for any delivery order, with duplicates and concurrent workers', async () => {
    const random = new Random(5);
    const build = (prefix: string, experiment: string, items: typeof shape) =>
      items.map((i) =>
        i.kind === 'exposure'
          ? {
              kind: i.kind,
              payload: {
                experiment,
                unitId: prefix + i.unit,
                variant: i.variant,
                occurredAt: i.at,
              },
            }
          : {
              kind: i.kind,
              payload: {
                id: prefix + i.id,
                unitId: prefix + i.unit,
                name: 'view',
                value: 1,
                occurredAt: i.at,
              },
            },
      );
    const shape: {
      kind: 'exposure' | 'event';
      unit: number;
      id: number;
      variant: string;
      at: string;
    }[] = [];
    for (let unit = 0; unit < 200; unit++) {
      const variant = unit % 2 === 0 ? 'control' : 'treatment';
      shape.push({ kind: 'exposure', unit, id: 0, variant, at: ago(60) });
      for (let k = 0; k < random.next() * 8; k++) {
        shape.push({
          kind: 'event',
          unit,
          id: unit * 100 + k,
          variant,
          at: ago(random.next() * 120),
        });
      }
    }
    const deliver = async (items: ReturnType<typeof build>, concurrent: boolean) => {
      const batches: (typeof items)[] = [];
      for (let i = 0; i < items.length; i += 60) batches.push(items.slice(i, i + 60));
      const send = (batch: typeof items) =>
        h.send({
          exposures: batch.filter((i) => i.kind === 'exposure').map((i) => i.payload),
          events: batch.filter((i) => i.kind === 'event').map((i) => i.payload),
        });
      if (!concurrent) {
        for (const batch of batches) expect((await send(batch)).status).toBe(202);
        return;
      }
      // Ingest everything at once while three workers race for the same dirty units.
      let done = false;
      const workers = [1, 2, 3].map(async () => {
        while (!done) await processDirtyUnits(h.pool, 7);
      });
      const statuses = await Promise.all(batches.map(send));
      done = true;
      await Promise.all(workers);
      expect(statuses.every((s) => s.status === 202)).toBe(true);
    };

    await startBackdated(h, 'ordered', 10, small);
    await startBackdated(h, 'chaotic', 10, small);
    await deliver(build('o', 'ordered', shape), false);
    await drain(h.pool);
    await deliver(build('x', 'chaotic', random.shuffle([...shape, ...shape])), true);
    await drain(h.pool);

    const ordered = await h.admin<Results>('GET', '/experiments/ordered/results');
    const chaotic = await h.admin<Results>('GET', '/experiments/chaotic/results');
    expect(ordered.body.metrics.find((m) => m.key === 'views')!.arms[0]!.mean).toBeGreaterThan(0);
    expect(chaotic.body).toEqual(ordered.body);
  });

  it('never clears a dirty flag whose events are not committed yet', async () => {
    await startBackdated(h, 'lost', 10, small);
    await h.send({ exposures: [exposure('lost', 'l1', 'control', 5)] }); // l1 is now dirty

    const { markDirty } = await import('../src/ingest.js');
    const writer = await h.pool.connect();
    try {
      await writer.query('BEGIN');
      await writer.query(
        `INSERT INTO events (id, unit_id, name, value, occurred_at) VALUES ('late', 'l1', 'view', 1, now())`,
      );
      await markDirty(writer, ['l1']);
      // The worker runs while that transaction is open: it must leave l1 alone.
      expect(await processDirtyUnits(h.pool, 100)).toBe(0);
      await writer.query('COMMIT');
    } finally {
      writer.release();
    }
    expect(await processDirtyUnits(h.pool, 100)).toBe(1);
    expect((await metricsOf('lost', 'l1')).views).toEqual([1, 0]);
  });
});

it('detects a real effect end to end through the SDK over HTTP', async () => {
  await h.admin('POST', '/layers', { key: 'e2e', name: 'E2E' });
  await startBackdated(h, 'e2e', 10, { layer: 'e2e', minEffect: 0.2 });
  const address = await h.app.listen({ port: 0, host: '127.0.0.1' });
  let clock = Date.now();
  const client = new LiftgateClient({
    baseUrl: address,
    sdkKey: SDK_KEY,
    refreshIntervalMs: 0,
    flushIntervalMs: 0,
    now: () => new Date(clock),
  });
  await client.start();
  const random = new Random(9);
  for (let i = 0; i < 3_000; i++) {
    clock = Date.now() - (1 + random.next() * 8) * 86_400_000;
    const variant = client.variant('e2e', `e2e-${i}`);
    clock += 60_000;
    if (random.bernoulli(variant === 'treatment' ? 0.45 : 0.3))
      client.track(`e2e-${i}`, 'purchase', 10);
  }
  await client.close();
  await drain(h.pool);

  const { body } = await h.admin<Results>('GET', '/experiments/e2e/results');
  expect(body.backlog).toBe(0);
  expect(body.sampleRatio.arms.reduce((s, a) => s + a.observed, 0)).toBe(3_000);
  expect(body.decision).toMatchObject({ status: 'ship', variant: 'treatment' });
  const { lower, upper } = body.metrics[0]!.comparisons[0]!.sequential.interval!;
  expect(lower).toBeLessThan(0.15);
  expect(upper).toBeGreaterThan(0.15);
});
