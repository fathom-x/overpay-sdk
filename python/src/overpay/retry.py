"""When to retry a request that failed in a way that may be transient."""

from __future__ import annotations

import random


class RetryPolicy:
    """Only requests that are safe to repeat are retried: GETs, and writes that
    carry an idempotency key (the API replays the first response to a repeat).

    GETs are retried on connection errors, timeouts, and 429, 502, 503 and 504
    responses. A keyed write is by default retried only when it certainly
    wasn't acted on (a connection that never opened, 429, 503); see
    ``Client(retry_ambiguous_writes=...)``. A keyed write told its first
    attempt is still running (409 ``idempotency_request_in_progress``) is
    asked again. Delays grow exponentially with full jitter; ``Retry-After``
    (seconds) is honored up to ``max_delay``.
    """

    def __init__(self, max_attempts: int = 3, base_delay: float = 0.25, max_delay: float = 5.0,
                 rng: random.Random | None = None) -> None:
        self.max_attempts = max(int(max_attempts), 1)
        self.base_delay = float(base_delay)
        self.max_delay = float(max_delay)
        self._rng = rng or random.Random()

    @classmethod
    def default(cls) -> RetryPolicy:
        """Three attempts, 250 ms base delay, at most 5 s between attempts."""
        return cls()

    @classmethod
    def none(cls) -> RetryPolicy:
        """One attempt; never retry."""
        return cls(max_attempts=1, base_delay=0, max_delay=0)

    def delay(self, attempt: int, retry_after: float | None = None) -> float:
        """Seconds to wait after ``attempt`` (1-based) failed."""
        if retry_after is not None:
            return min(float(retry_after), self.max_delay)
        exp = min(self.base_delay * (2 ** min(attempt - 1, 16)), self.max_delay)
        return self._rng.random() * exp if exp > 0 else 0.0
