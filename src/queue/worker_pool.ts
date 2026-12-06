import { stableStringify } from '../domain/canonical.ts';
import { AppError, ConflictError, QueueSaturatedError } from '../domain/errors.ts';

export interface WorkerPoolOptions {
  concurrency: number;
  maxQueueDepth: number;
  maxRetries: number;
  baseBackoffMs: number;
  onPermanentFailure?: (callId: string, payload: unknown, error: Error, attempts: number) => void;
}

interface QueueItem<T> {
  callId: string;
  payload: unknown;
  task: (attempt: number) => Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

/**
 * Bounded async evaluation queue featuring:
 *  - single-flight deduplication by callId (prevents concurrent duplicate evaluation)
 *  - backpressure via maxQueueDepth
 *  - bounded exponential-backoff retries for transient errors
 *  - dead-letter callback on exhausted retries
 */
export class BoundedWorkerPool<T> {
  private readonly options: WorkerPoolOptions;
  private readonly queue: Array<QueueItem<T>> = [];
  private readonly singleFlight = new Map<string, { promise: Promise<T>; payloadKey: string }>();
  private activeCount = 0;

  constructor(options: Partial<WorkerPoolOptions> = {}) {
    this.options = {
      concurrency: options.concurrency ?? 8,
      maxQueueDepth: options.maxQueueDepth ?? 2000,
      maxRetries: options.maxRetries ?? 2,
      baseBackoffMs: options.baseBackoffMs ?? 15,
      onPermanentFailure: options.onPermanentFailure,
    };
  }

  get queueDepth(): number {
    return this.queue.length;
  }

  get inFlightWorkers(): number {
    return this.activeCount;
  }

  get concurrency(): number {
    return this.options.concurrency;
  }

  get maxQueueDepth(): number {
    return this.options.maxQueueDepth;
  }

  hasInFlight(callId: string): boolean {
    return this.singleFlight.has(callId);
  }

  hasInFlightConflict(callId: string, payloadKey: string): boolean {
    const existing = this.singleFlight.get(callId);
    return existing !== undefined && existing.payloadKey !== payloadKey;
  }

  enqueue(
    callId: string,
    payload: unknown,
    task: (attempt: number) => Promise<T>,
    payloadKey?: string
  ): Promise<T> {
    const key = payloadKey ?? stableStringify(payload);
    const existing = this.singleFlight.get(callId);
    if (existing) {
      if (existing.payloadKey !== key) {
        return Promise.reject(
          new ConflictError(`Conflicting payload already in flight for call_id=${callId}`)
        );
      }
      return existing.promise;
    }

    if (this.queue.length >= this.options.maxQueueDepth) {
      return Promise.reject(new QueueSaturatedError());
    }

    const promise = new Promise<T>((resolve, reject) => {
      this.queue.push({ callId, payload, task, resolve, reject });
      this.pump();
    }).finally(() => {
      this.singleFlight.delete(callId);
    });

    this.singleFlight.set(callId, { promise, payloadKey: key });
    return promise;
  }

  private pump(): void {
    while (this.activeCount < this.options.concurrency && this.queue.length > 0) {
      const item = this.queue.shift()!;
      this.activeCount++;
      this.executeWithRetry(item)
        .then(item.resolve, item.reject)
        .finally(() => {
          this.activeCount--;
          this.pump();
        });
    }
  }

  private async executeWithRetry(item: QueueItem<T>): Promise<T> {
    let attempt = 0;
    while (true) {
      try {
        return await item.task(attempt);
      } catch (err) {
        const isTransient = err instanceof AppError ? err.transient : false;
        if (!isTransient || attempt >= this.options.maxRetries) {
          const errorObj = err instanceof Error ? err : new Error(String(err));
          const isDeterministicClientError =
            err instanceof AppError && !err.transient && err.statusCode < 500;
          if (this.options.onPermanentFailure && !isDeterministicClientError) {
            this.options.onPermanentFailure(item.callId, item.payload, errorObj, attempt + 1);
          }
          throw errorObj;
        }
        attempt++;
        const delayMs = this.options.baseBackoffMs * 2 ** (attempt - 1);
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }
}
