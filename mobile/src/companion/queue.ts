import type { CaptureRecord } from './records';

/** Most records kept while the appliance cannot be reached. Oldest go first. */
export const QUEUE_LIMIT = 2000;

/** A pending capture belongs to one Portal issuer/subject and appliance origin. */
export interface QueueScope {
  portalIssuer: string;
  applianceUrl: string;
  subject: string;
}

export interface SavedQueue {
  scope: QueueScope;
  records: CaptureRecord[];
}

function scopeKey(scope: QueueScope): string {
  return JSON.stringify([scope.portalIssuer, scope.applianceUrl, scope.subject]);
}

export function isQueueScope(value: unknown): value is QueueScope {
  if (!value || typeof value !== 'object') return false;
  const scope = value as Partial<QueueScope>;
  return typeof scope.portalIssuer === 'string' && scope.portalIssuer.length > 0 &&
    typeof scope.applianceUrl === 'string' && scope.applianceUrl.length > 0 &&
    typeof scope.subject === 'string' && scope.subject.length > 0;
}

const BASE_BACKOFF_MS = 5_000;
const MAX_BACKOFF_MS = 5 * 60_000;

/**
 * Glasses records waiting to reach the appliance. A record leaves the queue only
 * once the appliance has saved it. A failed send waits before the next try, and
 * the wait doubles up to five minutes.
 */
export class CaptureQueue {
  private records: CaptureRecord[];
  private failures = 0;
  private retryAt = 0;

  constructor(initial: CaptureRecord[] = []) {
    this.records = initial.slice(-QUEUE_LIMIT);
  }

  get size(): number {
    return this.records.length;
  }

  snapshot(): CaptureRecord[] {
    return this.records.slice();
  }

  /** Adds records. Returns how many of the oldest were dropped to stay within the limit. */
  add(items: readonly CaptureRecord[]): number {
    this.records.push(...items);
    const overflow = Math.max(0, this.records.length - QUEUE_LIMIT);
    if (overflow > 0) {
      this.records.splice(0, overflow);
    }
    return overflow;
  }

  /** The next batch to send, oldest first. Nothing is removed. */
  peek(max: number): CaptureRecord[] {
    return this.records.slice(0, max);
  }

  /** Removes records the appliance has saved. */
  remove(ids: readonly string[]): void {
    if (ids.length === 0) {
      return;
    }
    const gone = new Set(ids);
    this.records = this.records.filter((record) => !gone.has(record.id));
  }

  clear(): void {
    this.records = [];
    this.failures = 0;
    this.retryAt = 0;
  }

  canAttempt(now: number): boolean {
    return now >= this.retryAt;
  }

  recordSuccess(): void {
    this.failures = 0;
    this.retryAt = 0;
  }

  /** Records a failed send and returns how long to wait before the next try. */
  recordFailure(now: number): number {
    this.failures += 1;
    const delay = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** (this.failures - 1));
    this.retryAt = now + delay;
    return delay;
  }
}

/** Keeps queues separate even when the phone changes account or appliance. */
export class ScopedCaptureQueues {
  private queues = new Map<string, { scope: QueueScope; queue: CaptureQueue }>();
  private activeKey: string | null = null;

  constructor(saved: readonly SavedQueue[] = []) {
    for (const entry of saved) {
      if (!isQueueScope(entry.scope)) continue;
      const key = scopeKey(entry.scope);
      const existing = this.queues.get(key);
      if (existing) existing.queue.add(entry.records);
      else this.queues.set(key, { scope: entry.scope, queue: new CaptureQueue(entry.records) });
    }
  }

  activate(scope: QueueScope): CaptureQueue {
    const key = scopeKey(scope);
    if (!this.queues.has(key)) this.queues.set(key, { scope, queue: new CaptureQueue() });
    this.activeKey = key;
    return this.queues.get(key)!.queue;
  }

  deactivate(): void {
    this.activeKey = null;
  }

  get activeQueue(): CaptureQueue | null {
    return this.activeKey ? this.queues.get(this.activeKey)?.queue ?? null : null;
  }

  get activeScope(): QueueScope | null {
    return this.activeKey ? this.queues.get(this.activeKey)?.scope ?? null : null;
  }

  snapshot(): SavedQueue[] {
    return [...this.queues.values()]
      .filter(({ queue }) => queue.size > 0)
      .map(({ scope, queue }) => ({ scope: { ...scope }, records: queue.snapshot() }));
  }
}
