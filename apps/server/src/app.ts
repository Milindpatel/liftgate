import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { sampleSizePerArm } from '@liftgate/engine';
import type { Config } from './config.js';
import type { Pool } from './db.js';
import { AppError } from './errors.js';
import * as experiments from './experiments.js';
import { ingest } from './ingest.js';
import { getResults } from './results.js';
import * as schemas from './schemas.js';

type AppConfig = Pick<Config, 'ADMIN_KEY' | 'SDK_KEY' | 'LOG_LEVEL'>;

export async function buildApp(pool: Pool, config: AppConfig): Promise<FastifyInstance> {
  const app = Fastify({
    logger: config.LOG_LEVEL === 'silent' ? false : { level: config.LOG_LEVEL },
    bodyLimit: 2 * 1024 * 1024,
  });

  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    if (error instanceof AppError) {
      const { code, message, details } = error;
      return reply.status(error.statusCode).send({ error: { code, message, details } });
    }
    if (error.statusCode && error.statusCode < 500) {
      return reply
        .status(error.statusCode)
        .send({ error: { code: 'invalid_request', message: error.message } });
    }
    request.log.error(error);
    return reply
      .status(500)
      .send({ error: { code: 'internal', message: 'Something went wrong on our side' } });
  });
  app.setNotFoundHandler((_request, reply) =>
    reply.status(404).send({ error: { code: 'not_found', message: 'No such route' } }),
  );

  app.get('/healthz', () => ({ status: 'ok' }));
  app.get('/readyz', async () => {
    await pool.query('SELECT 1');
    return { status: 'ok' };
  });

  // Data plane: called by SDKs with the SDK key.
  await app.register(async (v1) => {
    v1.addHook('onRequest', requireKey(config.SDK_KEY));

    v1.get('/v1/config', async (request, reply) => {
      const etagOf = (version: string) => `"${version}"`;
      const known = request.headers['if-none-match'];
      if (known && known === etagOf(await experiments.getConfigVersion(pool))) {
        return reply.status(304).send();
      }
      const current = await experiments.getConfig(pool);
      return reply
        .header('etag', etagOf(current.version))
        .header('cache-control', 'private, no-cache')
        .send({ ...current, version: Number(current.version) });
    });

    v1.post('/v1/ingest', async (request, reply) =>
      reply.status(202).send(await ingest(pool, parse(schemas.ingestInput, request.body))),
    );
  });

  // Control plane: called by the dashboard and automation with the admin key.
  await app.register(
    async (api) => {
      api.addHook('onRequest', requireKey(config.ADMIN_KEY));
      const key = (request: FastifyRequest) => (request.params as { key: string }).key;

      api.get('/layers', () => experiments.listLayers(pool));
      api.post('/layers', async (request, reply) =>
        reply
          .status(201)
          .send(await experiments.createLayer(pool, parse(schemas.layerInput, request.body))),
      );
      api.get('/metrics', () => experiments.listMetrics(pool));
      api.post('/metrics', async (request, reply) =>
        reply
          .status(201)
          .send(await experiments.createMetric(pool, parse(schemas.metricInput, request.body))),
      );

      api.get('/experiments', () => experiments.listExperiments(pool));
      api.post('/experiments', async (request, reply) => {
        const input = parse(schemas.experimentInput, request.body);
        return reply.status(201).send(await experiments.createExperiment(pool, input));
      });
      api.get('/experiments/:key', (request) => experiments.getExperiment(pool, key(request)));
      api.get('/experiments/:key/results', (request) => getResults(pool, key(request)));
      api.get('/experiments/:key/audit', (request) => experiments.getAuditLog(pool, key(request)));
      api.post('/experiments/:key/start', (request) => {
        const { rampPercent } = parse(schemas.startInput, request.body ?? {});
        return experiments.startExperiment(pool, key(request), rampPercent);
      });
      api.post('/experiments/:key/ramp', (request) => {
        const { rampPercent } = parse(schemas.rampInput, request.body);
        return experiments.rampExperiment(pool, key(request), rampPercent);
      });
      api.post('/experiments/:key/stop', (request) => {
        const { reason } = parse(schemas.stopInput, request.body);
        return experiments.stopExperiment(pool, key(request), reason);
      });
      api.post('/power', (request) => ({
        unitsPerArm: sampleSizePerArm(parse(schemas.powerInput, request.body)),
      }));
    },
    { prefix: '/api' },
  );

  const web = fileURLToPath(new URL('../../web/dist/', import.meta.url));
  if (existsSync(web)) await app.register(fastifyStatic, { root: web });
  return app;
}

function parse<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issues = result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
  const first = issues[0]!;
  throw new AppError(
    400,
    'invalid_request',
    first.path ? `${first.path}: ${first.message}` : first.message,
    issues,
  );
}

function requireKey(expected: string) {
  // Hashing first gives timingSafeEqual the equal-length inputs it needs.
  const digest = (value: string) => createHash('sha256').update(value).digest();
  const wanted = digest(expected);
  return async (request: FastifyRequest) => {
    const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1];
    if (!token || !timingSafeEqual(digest(token), wanted)) {
      throw new AppError(401, 'unauthorized', 'Missing or wrong API key');
    }
  };
}
