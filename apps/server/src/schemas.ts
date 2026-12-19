import { z } from 'zod';
import { BUCKETS } from '@liftgate/engine';

const key = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,62}$/, 'use lowercase letters, digits, "-" and "_"');
const name = z.string().trim().min(1).max(200);
const scalar = z.union([z.string().max(500), z.number(), z.boolean()]);
const attribute = z.string().min(1).max(100);

const condition = z.discriminatedUnion('op', [
  z.strictObject({
    attribute,
    op: z.enum(['in', 'not_in']),
    values: z.array(scalar).min(1).max(1000),
  }),
  z.strictObject({ attribute, op: z.enum(['gt', 'gte', 'lt', 'lte']), value: z.number() }),
  z.strictObject({ attribute, op: z.enum(['exists', 'not_exists']) }),
]);

export const layerInput = z.strictObject({ key, name });

export const metricInput = z.strictObject({
  key,
  name,
  eventName: z.string().min(1).max(100),
  aggregation: z.enum(['conversion', 'count', 'sum']),
  direction: z.enum(['increase', 'decrease']).default('increase'),
  cap: z.number().positive().nullable().default(null),
});

function unique<T>(items: T[], by: (item: T) => string): boolean {
  return new Set(items.map(by)).size === items.length;
}

export const experimentInput = z
  .strictObject({
    key,
    name,
    hypothesis: z.string().trim().min(1).max(2000),
    layer: key.default('default'),
    /** Share of the layer reserved for this experiment, in percent. */
    slotPercent: z.number().min(0.01).max(100).default(100),
    targeting: z.array(condition).max(20).default([]),
    overrides: z.record(z.string().min(1).max(200), key).default({}),
    alpha: z.number().gt(0).max(0.2).default(0.05),
    minEffect: z.number().gt(0).max(1).default(0.05),
    covariateDays: z.number().int().min(0).max(90).default(14),
    variants: z
      .array(
        z.strictObject({
          key,
          name,
          weight: z.number().positive().max(1000),
          isControl: z.boolean(),
        }),
      )
      .min(2)
      .max(10),
    metrics: z
      .array(
        z.strictObject({
          key,
          role: z.enum(['primary', 'guardrail', 'secondary']),
          margin: z.number().min(0).max(1).default(0),
        }),
      )
      .min(1)
      .max(20),
  })
  .superRefine((value, ctx) => {
    const problem = (path: string, message: string) =>
      ctx.addIssue({ code: 'custom', path: [path], message });
    if (!unique(value.variants, (v) => v.key)) problem('variants', 'variant keys must be unique');
    if (value.variants.filter((v) => v.isControl).length !== 1) {
      problem('variants', 'exactly one variant must be the control');
    }
    if (!unique(value.metrics, (m) => m.key)) problem('metrics', 'metric keys must be unique');
    if (value.metrics.filter((m) => m.role === 'primary').length !== 1) {
      problem('metrics', 'exactly one metric must be primary');
    }
    if (value.metrics.some((m) => m.role === 'guardrail' && m.margin === 0)) {
      problem('metrics', 'a guardrail needs a margin above 0, or it can never be cleared');
    }
    const keys = new Set(value.variants.map((v) => v.key));
    if (Object.values(value.overrides).some((v) => !keys.has(v))) {
      problem('overrides', 'overrides must point at an existing variant');
    }
  });

export const startInput = z.strictObject({ rampPercent: z.number().gt(0).max(100).default(100) });
export const rampInput = z.strictObject({ rampPercent: z.number().gt(0).max(100) });
export const stopInput = z.strictObject({ reason: z.string().trim().min(1).max(2000) });

export const powerInput = z.strictObject({
  mean: z.number().refine((v) => v !== 0, 'must not be 0'),
  standardDeviation: z.number().positive(),
  relativeEffect: z.number().gt(0).max(10),
  alpha: z.number().gt(0).lt(1).default(0.05),
  power: z.number().gt(0).lt(1).default(0.8),
  covariateCorrelation: z.number().min(0).lt(1).default(0),
});

const unitId = z.string().min(1).max(200);
const occurredAt = z.iso.datetime({ offset: true });

export const ingestInput = z
  .strictObject({
    exposures: z
      .array(z.strictObject({ experiment: key, variant: key, unitId, occurredAt }))
      .default([]),
    events: z
      .array(
        z.strictObject({
          id: z.string().min(1).max(100),
          unitId,
          name: z.string().min(1).max(100),
          value: z.number().default(1),
          occurredAt,
        }),
      )
      .default([]),
  })
  .refine((b) => b.exposures.length + b.events.length <= 1000, 'at most 1000 items per batch');

export type LayerInput = z.infer<typeof layerInput>;
export type MetricInput = z.infer<typeof metricInput>;
export type ExperimentInput = z.infer<typeof experimentInput>;
export type IngestInput = z.infer<typeof ingestInput>;

export const slotBuckets = (percent: number) => Math.max(1, Math.round((percent / 100) * BUCKETS));
