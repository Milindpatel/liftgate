import { randomUUID } from 'node:crypto';
import { assign, type Assignment, type Attributes, type ExperimentConfig } from '@liftgate/engine';

export type { Attributes, ExperimentConfig } from '@liftgate/engine';

export interface ConfigPayload {
  version: number;
  experiments: ExperimentConfig[];
}

export interface ExposurePayload {
  experiment: string;
  variant: string;
  unitId: string;
  occurredAt: string;
}

export interface EventPayload {
  id: string;
  unitId: string;
  name: string;
  value: number;
  occurredAt: string;
}

export interface LiftgateOptions {
  baseUrl: string;
  sdkKey: string;
  /** How often to poll for config changes. 0 disables polling. */
  refreshIntervalMs?: number;
  /** How often to send buffered data. 0 disables the timer; call `flush()` yourself. */
  flushIntervalMs?: number;
  /** Items per request. The server accepts at most 1000. */
  batchSize?: number;
  /** Buffered items beyond this are dropped, oldest first, so an outage cannot exhaust memory. */
  maxQueueSize?: number;
  /** How many (experiment, unit) pairs to remember when de-duplicating exposures. */
  exposureCacheSize?: number;
  maxRetries?: number;
  onError?: (error: Error) => void;
  fetch?: typeof fetch;
  now?: () => Date;
}

type Item =
  { kind: 'exposure'; payload: ExposurePayload } | { kind: 'event'; payload: EventPayload };

class PermanentError extends Error {}

/**
 * Server-side client. Assignment is local and synchronous: the network is only used to poll config
 * and to ship data, so an outage of the control plane never blocks or breaks a request.
 */
export class LiftgateClient {
  private readonly options: Required<LiftgateOptions>;
  private readonly seen = new Set<string>();
  private experiments = new Map<string, ExperimentConfig>();
  private queue: Item[] = [];
  private etag: string | null = null;
  private flushing: Promise<void> | null = null;
  private timers: NodeJS.Timeout[] = [];

  constructor(options: LiftgateOptions) {
    this.options = {
      refreshIntervalMs: 30_000,
      flushIntervalMs: 5_000,
      batchSize: 500,
      maxQueueSize: 50_000,
      exposureCacheSize: 100_000,
      maxRetries: 3,
      onError: () => {},
      fetch: globalThis.fetch,
      now: () => new Date(),
      ...options,
    };
  }

  /** Loads config and starts the background timers. Rejects if the first load fails. */
  async start(): Promise<void> {
    await this.refresh();
    this.every(this.options.refreshIntervalMs, () => this.refresh());
    this.every(this.options.flushIntervalMs, () => this.flush());
  }

  async refresh(): Promise<void> {
    const response = await this.options.fetch(`${this.options.baseUrl}/v1/config`, {
      headers: this.headers(this.etag ? { 'if-none-match': this.etag } : {}),
    });
    if (response.status === 304) return;
    if (!response.ok) throw new Error(`config request failed with ${response.status}`);
    const config = (await response.json()) as ConfigPayload;
    this.experiments = new Map(config.experiments.map((e) => [e.key, e]));
    this.etag = response.headers.get('etag');
  }

  /**
   * Returns the variant for this unit and records the exposure, or null when the unit is not in the
   * experiment. Call it where the experience actually differs: recording exposures for users who
   * never reach the change dilutes the measured effect.
   */
  variant(experimentKey: string, unitId: string, attributes?: Attributes): string | null {
    const { variant, reason } = this.peek(experimentKey, unitId, attributes);
    if (variant !== null && reason === 'assigned' && this.firstSighting(experimentKey, unitId)) {
      this.enqueue({
        kind: 'exposure',
        payload: {
          experiment: experimentKey,
          variant,
          unitId,
          occurredAt: this.options.now().toISOString(),
        },
      });
    }
    return variant;
  }

  /** Same as `variant` but without recording an exposure. */
  peek(experimentKey: string, unitId: string, attributes?: Attributes): Assignment {
    const experiment = this.experiments.get(experimentKey);
    if (!experiment) return { variant: null, reason: 'not_in_slot' };
    return assign(experiment, unitId, attributes);
  }

  track(unitId: string, name: string, value = 1, options: { id?: string; at?: Date } = {}): void {
    this.enqueue({
      kind: 'event',
      payload: {
        // Fixed at creation, so a retried batch is de-duplicated by the server.
        id: options.id ?? randomUUID(),
        unitId,
        name,
        value,
        occurredAt: (options.at ?? this.options.now()).toISOString(),
      },
    });
  }

  get pending(): number {
    return this.queue.length;
  }

  /** Sends everything buffered. Concurrent calls share one flush. */
  flush(): Promise<void> {
    this.flushing ??= this.drain().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  async close(): Promise<void> {
    this.timers.forEach(clearInterval);
    this.timers = [];
    await this.flush();
    // A flush already in flight may have started before the last items were queued.
    if (this.queue.length > 0) await this.flush();
  }

  private async drain(): Promise<void> {
    while (this.queue.length > 0) {
      const batch = this.queue.splice(0, this.options.batchSize);
      try {
        await this.send(batch);
      } catch (error) {
        if (!(error instanceof PermanentError)) {
          this.queue = [...batch, ...this.queue];
          this.trim();
        }
        throw error;
      }
    }
  }

  private async send(batch: Item[]): Promise<void> {
    const body = JSON.stringify({
      exposures: batch.flatMap((i) => (i.kind === 'exposure' ? [i.payload] : [])),
      events: batch.flatMap((i) => (i.kind === 'event' ? [i.payload] : [])),
    });
    for (let attempt = 0; ; attempt++) {
      let failure: Error;
      try {
        const response = await this.options.fetch(`${this.options.baseUrl}/v1/ingest`, {
          method: 'POST',
          headers: this.headers({ 'content-type': 'application/json' }),
          body,
        });
        if (response.ok) return;
        failure = new Error(`ingest failed with ${response.status}`);
        if (response.status < 500 && response.status !== 429) {
          throw new PermanentError(`${failure.message}; dropped ${batch.length} items`);
        }
      } catch (error) {
        if (error instanceof PermanentError) throw error;
        failure = error as Error;
      }
      if (attempt >= this.options.maxRetries) throw failure;
      // Exponential backoff with full jitter.
      await new Promise((r) => setTimeout(r, Math.random() * 100 * 2 ** attempt));
    }
  }

  private enqueue(item: Item): void {
    this.queue.push(item);
    this.trim();
  }

  private trim(): void {
    const excess = this.queue.length - this.options.maxQueueSize;
    if (excess <= 0) return;
    this.queue.splice(0, excess);
    this.options.onError(new Error(`queue full; dropped ${excess} oldest items`));
  }

  private firstSighting(experimentKey: string, unitId: string): boolean {
    const id = `${experimentKey}\u0000${unitId}`;
    if (this.seen.has(id)) return false;
    if (this.seen.size >= this.options.exposureCacheSize) {
      // Sets iterate in insertion order, so this evicts the oldest entry.
      this.seen.delete(this.seen.values().next().value!);
    }
    this.seen.add(id);
    return true;
  }

  private headers(extra: Record<string, string>): Record<string, string> {
    return { authorization: `Bearer ${this.options.sdkKey}`, ...extra };
  }

  private every(intervalMs: number, task: () => Promise<void>): void {
    if (intervalMs <= 0) return;
    const timer = setInterval(() => void task().catch(this.options.onError), intervalMs);
    timer.unref();
    this.timers.push(timer);
  }
}
