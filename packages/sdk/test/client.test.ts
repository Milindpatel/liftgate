import { describe, expect, it, vi } from 'vitest';
import { LiftgateClient, type LiftgateOptions } from '../src/index.js';

const config = {
  version: 1,
  experiments: [
    {
      key: 'exp',
      salt: 's',
      layerSalt: 'l',
      slot: { start: 0, end: 10_000 },
      rampPercent: 100,
      targeting: [],
      overrides: { qa: 'treatment' },
      variants: [
        { key: 'control', weight: 1, isControl: true },
        { key: 'treatment', weight: 1, isControl: false },
      ],
    },
  ],
};

type Body = { exposures: { unitId: string }[]; events: { id: string; name: string }[] };

async function setup(
  ingest: () => Response | Promise<Response>,
  options: Partial<LiftgateOptions> = {},
) {
  const bodies: Body[] = [];
  const configRequests: (string | null)[] = [];
  const fake = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith('/v1/config')) {
      const etag = new Headers(init?.headers).get('if-none-match');
      configRequests.push(etag);
      return etag === '"1"'
        ? new Response(null, { status: 304 })
        : new Response(JSON.stringify(config), { headers: { etag: '"1"' } });
    }
    bodies.push(JSON.parse(String(init?.body)) as Body);
    return ingest();
  });
  const client = new LiftgateClient({
    baseUrl: 'http://test',
    sdkKey: 'key',
    refreshIntervalMs: 0,
    flushIntervalMs: 0,
    fetch: fake as typeof fetch,
    ...options,
  });
  await client.start();
  return { client, bodies, configRequests };
}
const ok = () => new Response('{}', { status: 202 });

describe('LiftgateClient', () => {
  it('records one exposure per unit and none for overrides, peeks or unknown experiments', async () => {
    const { client, bodies } = await setup(ok);
    client.variant('exp', 'u1');
    client.variant('exp', 'u1');
    client.variant('exp', 'qa');
    client.peek('exp', 'u2');
    expect(client.variant('nope', 'u1')).toBeNull();
    await client.close();
    expect(bodies.flatMap((b) => b.exposures.map((e) => e.unitId))).toEqual(['u1']);
  });

  it('revalidates config with the ETag and keeps it on 304', async () => {
    const { client, configRequests } = await setup(ok);
    await client.refresh();
    expect(configRequests).toEqual([null, '"1"']);
    expect(client.variant('exp', 'u1')).not.toBeNull();
  });

  it('retries server errors with the same event ids', async () => {
    let calls = 0;
    const { client, bodies } = await setup(() =>
      ++calls < 3 ? new Response(null, { status: 503 }) : ok(),
    );
    client.track('u1', 'purchase', 20);
    await client.flush();
    expect(bodies).toHaveLength(3);
    expect(new Set(bodies.map((b) => b.events[0]!.id)).size).toBe(1);
    expect(client.pending).toBe(0);
  });

  it('keeps data through an outage and sends it afterwards', async () => {
    let down = true;
    const { client, bodies } = await setup(
      () => {
        if (down) throw new TypeError('network down');
        return ok();
      },
      { maxRetries: 0 },
    );
    client.track('u1', 'a');
    await expect(client.flush()).rejects.toThrow('network down');
    client.track('u1', 'b');
    expect(client.pending).toBe(2);
    down = false;
    await client.flush();
    expect(bodies.at(-1)!.events.map((e) => e.name)).toEqual(['a', 'b']);
  });

  it('drops a batch the server will never accept instead of retrying forever', async () => {
    const { client, bodies } = await setup(() => new Response(null, { status: 400 }));
    client.track('u1', 'a');
    await expect(client.flush()).rejects.toThrow('dropped 1 items');
    expect(bodies).toHaveLength(1);
    expect(client.pending).toBe(0);
  });

  it('bounds the queue by dropping the oldest items', async () => {
    const onError = vi.fn();
    const { client, bodies } = await setup(ok, { maxQueueSize: 2, onError });
    ['a', 'b', 'c'].forEach((name) => client.track('u1', name));
    await client.flush();
    expect(bodies[0]!.events.map((e) => e.name)).toEqual(['b', 'c']);
    expect(onError).toHaveBeenCalledOnce();
  });
});
