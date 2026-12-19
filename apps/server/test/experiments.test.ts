import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/db.js';
import { firstGap, type Experiment } from '../src/experiments.js';
import { createHarness, experiment, SDK_KEY, seedCatalog, type Harness } from './helpers.js';

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
  await seedCatalog(h);
});
afterAll(() => h.close());

const config = (etag?: string) =>
  h.app.inject({
    url: '/v1/config',
    headers: { authorization: `Bearer ${SDK_KEY}`, ...(etag ? { 'if-none-match': etag } : {}) },
  });

describe('authentication', () => {
  it('rejects missing and wrong keys, and keeps the SDK key out of the admin API', async () => {
    for (const authorization of [undefined, 'Bearer nope', `Bearer ${SDK_KEY}`]) {
      const response = await h.app.inject({
        url: '/api/experiments',
        headers: authorization ? { authorization } : {},
      });
      expect(response.statusCode).toBe(401);
    }
    expect((await config()).statusCode).toBe(200);
  });
});

describe('validation', () => {
  it.each([
    [
      'two controls',
      { variants: experiment('x').variants.map((v) => ({ ...v, isControl: true })) },
    ],
    ['no primary metric', { metrics: [{ key: 'purchase', role: 'secondary' }] }],
    [
      'guardrail without margin',
      {
        metrics: [
          { key: 'purchase', role: 'primary' },
          { key: 'views', role: 'guardrail' },
        ],
      },
    ],
    ['override to an unknown variant', { overrides: { qa: 'missing' } }],
    ['unknown field', { wieght: 1 }],
  ])('rejects %s', async (_name, extra) => {
    const { status, body } = await h.admin('POST', '/experiments', experiment('bad', extra));
    expect(status).toBe(400);
    expect(body).toMatchObject({ error: { code: 'invalid_request' } });
  });

  it('reports unknown references and duplicates', async () => {
    const orphan = experiment('orphan', { layer: 'nowhere' });
    expect((await h.admin('POST', '/experiments', orphan)).status).toBe(404);
    expect(
      (await h.admin('POST', '/experiments', experiment('twice', { slotPercent: 1 }))).status,
    ).toBe(201);
    expect((await h.admin('POST', '/experiments', experiment('twice'))).status).toBe(409);
    // The failed creates left nothing behind.
    const { body } = await h.admin<Experiment[]>('GET', '/experiments');
    expect(body.map((e) => e.key)).toEqual(['twice']);
  });
});

describe('lifecycle', () => {
  it('publishes config only while running, with a matching ETag', async () => {
    await h.admin('POST', '/layers', { key: 'life', name: 'Life' });
    await h.admin('POST', '/experiments', experiment('life', { layer: 'life' }));
    const before = await config();
    expect(before.json().experiments).toEqual([]);
    expect((await config(before.headers.etag)).statusCode).toBe(304);

    await h.admin('POST', '/experiments/life/start', { rampPercent: 10 });
    const running = await config(before.headers.etag);
    expect(running.statusCode).toBe(200);
    expect(running.json().experiments).toHaveLength(1);
    expect(running.json().experiments[0]).not.toHaveProperty('hypothesis');

    expect((await h.admin('POST', '/experiments/life/ramp', { rampPercent: 5 })).status).toBe(409);
    expect((await h.admin('POST', '/experiments/life/ramp', { rampPercent: 50 })).status).toBe(200);
    expect((await h.admin('POST', '/experiments/life/start', {})).status).toBe(409);
    await h.admin('POST', '/experiments/life/stop', { reason: 'Done' });
    expect((await config()).json().experiments).toEqual([]);
    expect((await h.admin('POST', '/experiments/life/stop', { reason: 'Again' })).status).toBe(409);

    const { body } = await h.admin<{ action: string }[]>('GET', '/experiments/life/audit');
    expect(body.map((a) => a.action)).toEqual(['stopped', 'ramped', 'started', 'created']);
  });
});

describe('layers', () => {
  it('finds the first gap that fits', () => {
    expect(firstGap([], 10_000)).toBe(0);
    expect(
      firstGap(
        [
          { start: 0, end: 4_000 },
          { start: 6_000, end: 9_000 },
        ],
        2_000,
      ),
    ).toBe(4_000);
    expect(
      firstGap(
        [
          { start: 0, end: 4_000 },
          { start: 6_000, end: 9_000 },
        ],
        2_001,
      ),
    ).toBeNull();
  });

  it('gives concurrent starts disjoint slots and refuses the one that does not fit', async () => {
    await h.admin('POST', '/layers', { key: 'race', name: 'Race' });
    const keys = ['r1', 'r2', 'r3', 'r4', 'r5'];
    for (const key of keys) {
      await h.admin('POST', '/experiments', experiment(key, { layer: 'race', slotPercent: 25 }));
    }
    const results = await Promise.all(
      keys.map((key) => h.admin<Experiment>('POST', `/experiments/${key}/start`, {})),
    );
    expect(results.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 200, 200, 200, 409]);
    const starts = results.filter((r) => r.status === 200).map((r) => r.body.slot.start);
    expect(starts.sort((a, b) => a - b)).toEqual([0, 2_500, 5_000, 7_500]);

    // Stopping one frees its slot for the one that was refused.
    const loser = keys[results.findIndex((r) => r.status === 409)]!;
    const winner = keys[results.findIndex((r) => r.status === 200)]!;
    await h.admin('POST', `/experiments/${winner}/stop`, { reason: 'Make room' });
    expect((await h.admin('POST', `/experiments/${loser}/start`, {})).status).toBe(200);
  });

  it('has the database refuse overlapping slots even if the application asks for them', async () => {
    await expect(
      h.pool.query(
        `UPDATE experiments SET slot = int4range(0, 10000) WHERE layer_key = 'race' AND status = 'running'`,
      ),
    ).rejects.toThrow(/experiments_slots_disjoint/);
  });
});

it('has nothing to migrate the second time', async () => {
  expect(await migrate(h.pool)).toEqual([]);
});

it('calculates sample sizes', async () => {
  const { body } = await h.admin('POST', '/power', {
    mean: 10,
    standardDeviation: 10,
    relativeEffect: 0.05,
  });
  expect(body).toEqual({ unitsPerArm: 6280 });
});
