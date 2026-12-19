/**
 * Fills a running Liftgate with two weeks of simulated traffic, end to end: experiments are created
 * through the admin API and traffic goes through the real SDK. Because the effects are known, you
 * can check every decision the dashboard shows. Needs the API and the worker to be running.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { Random } from '@liftgate/engine';
import { LiftgateClient } from '@liftgate/sdk';
import { loadConfig } from './config.js';
import { createPool } from './db.js';
import type { Results } from './results.js';

const config = loadConfig();
const baseUrl = process.env.API_URL ?? `http://127.0.0.1:${config.PORT}`;
const USERS = Number(process.env.DEMO_USERS ?? 16_000);
const DAYS = 14;
const DAY_MS = 86_400_000;

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${baseUrl}/api${path}`, {
    method,
    headers: { authorization: `Bearer ${config.ADMIN_KEY}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = (await response.json()) as T & { error?: { message: string } };
  if (!response.ok) throw new Error(`${method} ${path}: ${payload.error?.message}`);
  return payload;
}

const variants = (...names: string[]) =>
  names.map((name, i) => ({
    key: i === 0 ? 'control' : name.toLowerCase().replaceAll(' ', '-'),
    name,
    weight: 1,
    isControl: i === 0,
  }));

const experiments = [
  {
    key: 'one-page-checkout',
    name: 'One-page checkout',
    hypothesis: 'Collapsing three checkout steps into one removes drop-off between steps.',
    layer: 'checkout',
    slotPercent: 50,
    minEffect: 0.1,
    variants: variants('Three steps', 'One page'),
    metrics: [
      { key: 'purchase', role: 'primary' },
      { key: 'support-tickets', role: 'guardrail', margin: 0.5 },
      { key: 'revenue', role: 'secondary' },
    ],
  },
  {
    key: 'free-shipping-bar',
    name: 'Free-shipping progress bar',
    hypothesis: 'Showing distance to free shipping raises purchases.',
    layer: 'checkout',
    slotPercent: 40,
    minEffect: 0.1,
    variants: variants('No bar', 'Progress bar'),
    metrics: [
      { key: 'purchase', role: 'primary' },
      { key: 'revenue', role: 'secondary' },
    ],
  },
  {
    key: 'semantic-ranking',
    name: 'Semantic search ranking',
    hypothesis: 'Embedding-based ranking surfaces more relevant results, so people click more.',
    layer: 'search',
    slotPercent: 100,
    minEffect: 0.05,
    variants: variants('Keyword', 'Hybrid', 'Full semantic'),
    metrics: [
      { key: 'result-clicks', role: 'primary' },
      { key: 'slow-searches', role: 'guardrail', margin: 0.1 },
    ],
  },
  {
    key: 'welcome-video',
    name: 'Welcome video',
    hypothesis: 'A 30-second video helps new users understand the product.',
    layer: 'onboarding',
    slotPercent: 100,
    minEffect: 0.1,
    targeting: [{ attribute: 'platform', op: 'in', values: ['web', 'ios'] }],
    variants: variants('No video', 'Video'),
    metrics: [{ key: 'purchase', role: 'primary' }],
  },
];

const draft = {
  key: 'pricing-page-copy',
  name: 'Pricing page copy',
  hypothesis: 'Leading with the annual price increases average order value.',
  layer: 'checkout',
  slotPercent: 10,
  variants: variants('Monthly first', 'Annual first'),
  metrics: [{ key: 'revenue', role: 'primary' }],
};

const existing = await api<{ key: string }[]>('GET', '/experiments');
if (existing.some((e) => e.key === experiments[0]!.key)) {
  console.log('Demo data is already present. Use an empty database to seed again.');
  process.exit(0);
}

for (const [key, name] of [
  ['checkout', 'Checkout'],
  ['search', 'Search'],
  ['onboarding', 'Onboarding'],
]) {
  await api('POST', '/layers', { key, name });
}
for (const metric of [
  {
    key: 'purchase',
    name: 'Purchase conversion',
    eventName: 'purchase',
    aggregation: 'conversion',
  },
  { key: 'revenue', name: 'Revenue per user', eventName: 'purchase', aggregation: 'sum', cap: 500 },
  {
    key: 'result-clicks',
    name: 'Result clicks per user',
    eventName: 'result_click',
    aggregation: 'count',
  },
  {
    key: 'slow-searches',
    name: 'Slow searches per user',
    eventName: 'slow_search',
    aggregation: 'count',
    direction: 'decrease',
  },
  {
    key: 'support-tickets',
    name: 'Support tickets per user',
    eventName: 'ticket',
    aggregation: 'count',
    direction: 'decrease',
  },
]) {
  await api('POST', '/metrics', metric);
}
for (const experiment of experiments) {
  await api('POST', '/experiments', experiment);
  await api('POST', `/experiments/${experiment.key}/start`, { rampPercent: 100 });
}
await api('POST', '/experiments', draft);

// The only step that bypasses the API: pretend everything started two weeks ago.
const start = Date.now() - DAYS * DAY_MS;
const pool = createPool(config.DATABASE_URL, 1);
await pool.query('UPDATE experiments SET started_at = $1 WHERE key = ANY($2)', [
  new Date(start),
  experiments.map((e) => e.key),
]);
await pool.end();

let clock = new Date(start);
const client = new LiftgateClient({
  baseUrl,
  sdkKey: config.SDK_KEY,
  refreshIntervalMs: 0,
  flushIntervalMs: 0,
  batchSize: 1000,
  now: () => clock,
});
await client.start();

const random = new Random(2026);
const platforms = ['web', 'ios', 'android'];

function times(expected: number, emit: (at: Date) => void, from: number, to: number): void {
  const count = Math.floor(expected) + Number(random.bernoulli(expected % 1));
  for (let i = 0; i < count; i++) emit(new Date(from + random.next() * (to - from)));
}

console.log(`Simulating ${USERS} users over ${DAYS} days...`);
for (let i = 0; i < USERS; i++) {
  const user = `user-${i}`;
  const platform = platforms[Math.floor(random.next() * platforms.length)]!;
  const visit = start + random.next() * (DAYS - 1) * DAY_MS;
  const engagement = random.logNormal(0, 0.6);
  clock = new Date(visit);

  // Pre-exposure history. CUPED uses it to explain away differences between users.
  const before = visit - 14 * DAY_MS;
  const track = (name: string) => (at: Date) => client.track(user, name, 1, { at });
  times(4 * engagement, track('result_click'), before, visit);
  times(1.5 * engagement, track('slow_search'), before, visit);

  const checkout = client.variant('one-page-checkout', user);
  client.variant('free-shipping-bar', user); // Truth: no effect at all.
  const search = client.variant('semantic-ranking', user);
  const video = client.peek('welcome-video', user, { platform }).variant;
  // Truth: a tracking bug loses 15% of exposures in the video arm, a classic mismatch.
  if (video === 'control' || (video === 'video' && !random.bernoulli(0.15))) {
    client.variant('welcome-video', user, { platform });
  }

  const until = Math.min(Date.now() - 1000, visit + 2 * DAY_MS);
  // Truth: 30% → 37% purchase rate on the one-page checkout.
  if (random.bernoulli(checkout === 'one-page' ? 0.37 : 0.3)) {
    const at = new Date(visit + random.next() * (until - visit));
    client.track(user, 'purchase', Math.round(random.logNormal(3.8, 0.7) * 100) / 100, { at });
  }
  if (random.bernoulli(0.06)) track('ticket')(new Date(visit + random.next() * (until - visit)));

  // Truth: both rankings earn more clicks, but the full model makes many more searches slow.
  const clickLift = search === 'hybrid' ? 1.1 : search === 'full-semantic' ? 1.12 : 1;
  const slowLift = search === 'full-semantic' ? 1.45 : 1;
  // People are not perfectly consistent, so history explains only part of the variance.
  const mood = random.logNormal(0, 0.5);
  times(4 * engagement * mood * clickLift, track('result_click'), visit, until);
  times(1.5 * engagement * mood * slowLift, track('slow_search'), visit, until);
  if (client.pending > 10_000) await client.flush();
}
await client.close();

console.log('Traffic sent. Waiting for the worker to finish attribution...');
for (let waited = 0; ; waited++) {
  const { backlog } = await api<Results>('GET', `/experiments/${experiments[0]!.key}/results`);
  if (backlog === 0) break;
  if (waited === 120) throw new Error('Backlog is not draining. Is the worker running?');
  await sleep(1000);
}
for (const { key } of experiments) {
  const { decision } = await api<Results>('GET', `/experiments/${key}/results`);
  console.log(`\n${key}: ${decision.status}${decision.variant ? ` ${decision.variant}` : ''}`);
  decision.reasons.forEach((reason) => console.log(`  - ${reason}`));
}
console.log(`\nOpen ${baseUrl} and sign in with ADMIN_KEY.`);
