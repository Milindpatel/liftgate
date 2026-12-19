import { bucketOf, unitInterval } from './hash.js';

export type AttributeValue = string | number | boolean;
export type Attributes = Record<string, AttributeValue | undefined>;

export type Condition =
  | { attribute: string; op: 'in' | 'not_in'; values: AttributeValue[] }
  | { attribute: string; op: 'gt' | 'gte' | 'lt' | 'lte'; value: number }
  | { attribute: string; op: 'exists' | 'not_exists' };

export interface VariantConfig {
  key: string;
  /** Relative weight. Weights need not sum to anything in particular. */
  weight: number;
  isControl: boolean;
}

/** The subset of an experiment an SDK needs to assign units locally. */
export interface ExperimentConfig {
  key: string;
  salt: string;
  layerSalt: string;
  /** Half-open bucket range [start, end) reserved for this experiment in its layer. */
  slot: { start: number; end: number };
  /** Share of the reserved slot that is live, 0–100. Only ever increases while running. */
  rampPercent: number;
  /** All conditions must match (AND). */
  targeting: Condition[];
  /** Unit id → variant key, for QA. Overridden units are never logged as exposures. */
  overrides: Record<string, string>;
  variants: VariantConfig[];
}

export type AssignmentReason = 'assigned' | 'override' | 'not_targeted' | 'not_in_slot';

export interface Assignment {
  variant: string | null;
  reason: AssignmentReason;
}

export function matches(condition: Condition, attributes: Attributes): boolean {
  const actual = attributes[condition.attribute];
  switch (condition.op) {
    case 'exists':
      return actual !== undefined;
    case 'not_exists':
      return actual === undefined;
    case 'in':
      return actual !== undefined && condition.values.includes(actual);
    case 'not_in':
      // A missing attribute is not evidence of "not in": fail closed.
      return actual !== undefined && !condition.values.includes(actual);
    default: {
      if (typeof actual !== 'number' || Number.isNaN(actual)) return false;
      if (condition.op === 'gt') return actual > condition.value;
      if (condition.op === 'gte') return actual >= condition.value;
      if (condition.op === 'lt') return actual < condition.value;
      return actual <= condition.value;
    }
  }
}

/** Picks a variant by walking cumulative weights. `point` must be in [0, 1). */
export function pickVariant(variants: readonly VariantConfig[], point: number): string {
  const total = variants.reduce((sum, v) => sum + v.weight, 0);
  let cumulative = 0;
  for (const variant of variants) {
    cumulative += variant.weight / total;
    if (point < cumulative) return variant.key;
  }
  // Floating-point slack can leave the cumulative sum a hair below 1.
  return variants[variants.length - 1]!.key;
}

/**
 * Pure, deterministic assignment. Two independent hashes are used: the layer hash decides *whether*
 * a unit is in this experiment, the experiment hash decides *which* variant it gets. Sharing one
 * hash would correlate variant choice with position in the layer.
 */
export function assign(
  experiment: ExperimentConfig,
  unitId: string,
  attributes: Attributes = {},
): Assignment {
  const forced = Object.hasOwn(experiment.overrides, unitId)
    ? experiment.overrides[unitId]
    : undefined;
  if (forced !== undefined) return { variant: forced, reason: 'override' };

  if (!experiment.targeting.every((c) => matches(c, attributes))) {
    return { variant: null, reason: 'not_targeted' };
  }

  const { start, end } = experiment.slot;
  const live = Math.floor(((end - start) * experiment.rampPercent) / 100);
  const bucket = bucketOf(experiment.layerSalt, unitId);
  if (bucket < start || bucket >= start + live) return { variant: null, reason: 'not_in_slot' };

  return {
    variant: pickVariant(experiment.variants, unitInterval(experiment.salt, unitId)),
    reason: 'assigned',
  };
}
