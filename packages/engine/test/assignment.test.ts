import { describe, expect, it } from 'vitest';
import { assign, bucketOf, murmur3, type ExperimentConfig } from '../src/index.js';

const experiment = (overrides: Partial<ExperimentConfig> = {}): ExperimentConfig => ({
  key: 'exp',
  salt: 'exp-salt',
  layerSalt: 'layer-salt',
  slot: { start: 0, end: 10_000 },
  rampPercent: 100,
  targeting: [],
  overrides: {},
  variants: [
    { key: 'control', weight: 1, isControl: true },
    { key: 'treatment', weight: 1, isControl: false },
  ],
  ...overrides,
});
const users = Array.from({ length: 50_000 }, (_, i) => `user-${i}`);

describe('murmur3', () => {
  it.each([
    ['', 0, 0],
    ['', 1, 0x514e28b7],
    ['hello', 0, 0x248bfa47],
    ['hello, world', 0, 0x149bbb7f],
    ['The quick brown fox jumps over the lazy dog', 0, 0x2e4ff723],
  ])('matches the reference vector for %j (seed %i)', (input, seed, expected) => {
    expect(murmur3(input, seed)).toBe(expected);
  });
});

describe('assign', () => {
  it('is deterministic', () => {
    expect(assign(experiment(), 'user-1')).toEqual(assign(experiment(), 'user-1'));
  });

  it('splits traffic by weight', () => {
    const weighted = experiment({
      variants: [
        { key: 'control', weight: 3, isControl: true },
        { key: 'treatment', weight: 1, isControl: false },
      ],
    });
    const treated = users.filter((u) => assign(weighted, u).variant === 'treatment').length;
    expect(treated / users.length).toBeCloseTo(0.25, 1.9);
  });

  it('keeps every existing assignment when ramping up', () => {
    const before = experiment({ rampPercent: 10 });
    const after = experiment({ rampPercent: 60 });
    const assigned = users.filter((u) => assign(before, u).variant !== null);
    expect(assigned.length / users.length).toBeCloseTo(0.1, 1.9);
    for (const u of assigned) expect(assign(after, u)).toEqual(assign(before, u));
  });

  it('never puts one user in two experiments of the same layer', () => {
    const a = experiment({ slot: { start: 0, end: 5_000 } });
    const b = experiment({ salt: 'other', slot: { start: 5_000, end: 10_000 } });
    for (const u of users) {
      const inBoth = assign(a, u).variant !== null && assign(b, u).variant !== null;
      expect(inBoth).toBe(false);
    }
  });

  it('chooses variants independently of the position in the layer', () => {
    const low = users.filter((u) => bucketOf('layer-salt', u) < 1_000);
    const treated = low.filter((u) => assign(experiment(), u).variant === 'treatment').length;
    expect(treated / low.length).toBeGreaterThan(0.46);
    expect(treated / low.length).toBeLessThan(0.54);
  });

  it('applies overrides before targeting and marks them as such', () => {
    const e = experiment({
      overrides: { qa: 'treatment' },
      targeting: [{ attribute: 'plan', op: 'in', values: ['pro'] }],
    });
    expect(assign(e, 'qa')).toEqual({ variant: 'treatment', reason: 'override' });
    expect(assign(e, 'user-1', { plan: 'free' })).toEqual({
      variant: null,
      reason: 'not_targeted',
    });
    // A unit id that happens to name an Object.prototype member is not an override.
    expect(assign(experiment(), 'constructor').reason).toBe('assigned');
  });

  it('fails closed when a targeted attribute is missing or has the wrong type', () => {
    const notIn = experiment({
      targeting: [{ attribute: 'country', op: 'not_in', values: ['US'] }],
    });
    expect(assign(notIn, 'u', {}).reason).toBe('not_targeted');
    expect(assign(notIn, 'u', { country: 'CA' }).reason).toBe('assigned');
    const adult = experiment({ targeting: [{ attribute: 'age', op: 'gte', value: 18 }] });
    expect(assign(adult, 'u', { age: '30' }).reason).toBe('not_targeted');
    expect(assign(adult, 'u', { age: 18 }).reason).toBe('assigned');
  });
});
