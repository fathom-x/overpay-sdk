"""Waiting for an order, and streaming a seller's output as it arrives."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Callable, Iterator

from ..generated import FulfillmentStatus
from ..models import Order


def _is_continuation(data: bytes, index: int) -> bool:
    return index < len(data) and (data[index] & 0xC0) == 0x80


class PartialTracker:
    """Turns successive ``partial_content`` buffers into the new text in each.

    The buffer is an append-only prefix, so the new text is whatever sits past
    the offset last handed out (counted in UTF-8 bytes, as the marketplace
    counts it). Two cases break that and both resynchronize rather than
    emitting garbage: the buffer shrinking (it is cleared on delivery) and the
    offset landing mid-character (the buffer is capped on a character
    boundary, which can move it).
    """

    def __init__(self) -> None:
        #: Bytes handed out so far.
        self.sent = 0

    def advance(self, partial: str | None) -> str | None:
        """The part of ``partial`` not yet handed out, advancing past it."""
        if partial is None:
            return None
        data = partial.encode("utf-8")
        if len(data) <= self.sent or _is_continuation(data, self.sent):
            self.sent = len(data)
            return None
        delta = data[self.sent:].decode("utf-8")
        self.sent = len(data)
        return delta


def is_json_type(content_type: Any) -> bool:
    """Whether a delivered_content_type names JSON (application/json, +json)."""
    return isinstance(content_type, str) and "json" in content_type.split(";")[0].lower()


def catch_up(delivered_text: Any, streamed: int) -> str | None:
    """The part of a delivered text past the ``streamed`` bytes already handed out, or None."""
    if not isinstance(delivered_text, str):
        return None
    data = delivered_text.encode("utf-8")
    if streamed >= len(data) or _is_continuation(data, streamed):
        return None
    return data[streamed:].decode("utf-8")


class PartialBuffer:
    """The last streaming buffer the server sent, for the polls where it left
    the buffer out as unchanged (``since_seq`` matched its ``partial_seq``)."""

    def __init__(self) -> None:
        self._held: tuple[int, str] | None = None

    def fill(self, order: Order) -> Order:
        """Remember the buffer ``order`` carries, or fill in the one it omits."""
        seq = order.get("partial_seq")
        if seq is None:
            self._held = None
            return order
        if order.get("partial_content") is not None:
            self._held = (seq, order["partial_content"])
            return order
        if self._held and self._held[0] == seq:
            return {**order, "partial_content": self._held[1]}
        return order

    @property
    def text(self) -> str | None:
        return self._held[1] if self._held else None


PENDING = "pending"
DONE = "done"
TIMED_OUT = "timed_out"


@dataclass(frozen=True)
class WaitEvent:
    """One poll of a wait.

    ``state`` is ``pending`` while the order is in flight, then ``done`` (the
    goal was reached, which includes the order failing: read
    ``order["fulfillment_status"]``) or ``timed_out`` (the order may still
    finish). ``delta`` is the streaming seller's output that is new since the
    previous poll; ``streamed`` the bytes handed out so far.
    """

    state: str
    order: Order
    elapsed: float
    delta: str | None
    partial_seq: int | None
    streamed: int

    @property
    def done(self) -> bool:
        return self.state == DONE

    @property
    def timed_out(self) -> bool:
        return self.state == TIMED_OUT


class Waiter:
    """Polls an order until it finishes: one :class:`WaitEvent` per poll,
    ``pending`` while it is in flight, then one ``done`` or ``timed_out``.

    Every event carries the output a streaming seller added since the previous
    poll, the last one included, so a final flush is never lost. Each poll
    after the first asks only for a changed buffer (``since_seq``); the waiter
    puts the held buffer back, so every event's order carries the output so far::

        for event in client.wait(order_id):
            if event.delta:
                print(event.delta, end="", flush=True)
    """

    def __init__(self, *, get_order: Callable[[str, int | None], Order],
                 resolve_delivered: Callable[[Order], Order], sleep: Callable[[float], None],
                 now: Callable[[], float], order_id: str, poll: float = 1.0, timeout: float = 120.0,
                 until: str = "terminal", resolve: bool = True, stop_before_overrun: bool = False) -> None:
        self._get_order = get_order
        self._resolve_delivered = resolve_delivered
        self._sleep = sleep
        self._now = now
        self.order_id = order_id
        self.poll = poll
        self.timeout = timeout
        self.goal = until
        self._resolve = resolve
        self._before_overrun = stop_before_overrun

    def __iter__(self) -> Iterator[WaitEvent]:
        start = self._now()
        tracker = PartialTracker()
        buffer = PartialBuffer()
        seen_seq: int | None = None
        last_poll: float | None = None
        while True:
            if last_poll is not None:
                self._sleep(self._next_sleep(self._now() - last_poll, self._now() - start))
            last_poll = self._now()
            order = self._get_order(self.order_id, seen_seq)
            if self._resolve:
                order = self._resolve_delivered(order)
            order = buffer.fill(order)
            elapsed = self._now() - start
            if self._reached(order.get("fulfillment_status")):
                state = DONE
            elif self._out_of_time(elapsed):
                state = TIMED_OUT
            else:
                state = PENDING
            if order.get("partial_seq") is not None:
                seen_seq = order["partial_seq"]
            delta = tracker.advance(order.get("partial_content"))
            yield WaitEvent(state, order, elapsed, delta, order.get("partial_seq"), tracker.sent)
            if state != PENDING:
                return

    def wait(self, on_event: Callable[[WaitEvent], Any] | None = None) -> WaitEvent:
        """Wait to the end and return the final event (``done`` or ``timed_out``)."""
        last: WaitEvent | None = None
        for event in self:
            if on_event:
                on_event(event)
            last = event
        assert last is not None
        return last

    def stream(self, on_delta: Callable[[str], Any]) -> WaitEvent:
        """Stream the seller's output: call ``on_delta`` with each piece as it
        arrives, then, once delivered, with the part of ``delivered_content``
        the preview buffer didn't carry (it is capped at 32 KB and cleared on
        delivery). Returns the final event. A JSON deliverable (the AI
        inference listing's) is not the streamed text, so nothing of it is
        added: read the answer from the delivered JSON."""

        def forward(event: WaitEvent) -> None:
            if event.delta:
                on_delta(event.delta)

        final = self.wait(forward)
        if (final.state == DONE and final.order.get("fulfillment_status") == FulfillmentStatus.DELIVERED
                and not is_json_type(final.order.get("delivered_content_type"))):
            rest = catch_up(final.order.get("delivered_content"), final.streamed)
            if rest:
                on_delta(rest)
        return final

    def _reached(self, status: Any) -> bool:
        if not status:
            return False
        return status in FulfillmentStatus.TERMINAL or (self.goal != "terminal" and self.goal == status)

    def _out_of_time(self, elapsed: float) -> bool:
        if self._before_overrun:
            return elapsed + self.poll >= self.timeout
        return elapsed >= self.timeout

    def _next_sleep(self, since_last_poll: float, elapsed: float) -> float:
        rest = max(self.poll - since_last_poll, 0.0)
        return rest if self._before_overrun else min(rest, max(self.timeout - elapsed, 0.0))
