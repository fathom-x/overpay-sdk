/**
 * When to retry a request that failed in a way that may be transient.
 *
 * Only requests that are safe to repeat are retried: GETs, and writes that
 * carry an idempotency key (the API replays the first response to a repeat).
 * GETs are retried on connection errors, timeouts, and 429, 502, 503 and 504
 * responses. A keyed write is by default retried only when it certainly
 * wasn't acted on (a connection that never opened, 429, 503); see the
 * client's `retryAmbiguousWrites`. A keyed write told its first attempt is
 * still running (409 `idempotency_request_in_progress`) is asked again.
 * Delays grow exponentially with full jitter; `Retry-After` (seconds) is
 * honored up to `maxDelayMs`.
 */
export class RetryPolicy {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  private readonly random: () => number;

  constructor(options: { maxAttempts?: number; baseDelayMs?: number; maxDelayMs?: number; random?: () => number } = {}) {
    this.maxAttempts = Math.max(Math.trunc(options.maxAttempts ?? 3), 1);
    this.baseDelayMs = options.baseDelayMs ?? 250;
    this.maxDelayMs = options.maxDelayMs ?? 5000;
    this.random = options.random ?? Math.random;
  }

  /** Three attempts, 250 ms base delay, at most 5 s between attempts. */
  static default(): RetryPolicy {
    return new RetryPolicy();
  }

  /** One attempt; never retry. */
  static none(): RetryPolicy {
    return new RetryPolicy({ maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 });
  }

  /** Milliseconds to wait after `attempt` (1-based) failed. */
  delayMs(attempt: number, retryAfterSeconds?: number | null): number {
    if (retryAfterSeconds !== null && retryAfterSeconds !== undefined) {
      return Math.min(retryAfterSeconds * 1000, this.maxDelayMs);
    }
    const exp = Math.min(this.baseDelayMs * 2 ** Math.min(attempt - 1, 16), this.maxDelayMs);
    return exp > 0 ? this.random() * exp : 0;
  }
}
