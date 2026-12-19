from __future__ import annotations

import unittest

from overpay import DeliveryError, PartialTracker, is_offloaded
from overpay.flows.waiter import catch_up

from .helper import FakeTestCase, fixture, order_body


class TrackerTest(unittest.TestCase):
    def test_emits_only_new_text_and_resyncs(self) -> None:
        t = PartialTracker()
        self.assertEqual(t.advance("Hel"), "Hel")
        self.assertEqual(t.advance("Hello"), "lo")
        self.assertIsNone(t.advance("Hello"))
        self.assertIsNone(t.advance(""))
        self.assertEqual(t.sent, 0)
        self.assertIsNone(t.advance(None))

        u = PartialTracker()
        u.sent = 1  # one byte handed out: half of "é"
        self.assertIsNone(u.advance("é and more"))
        self.assertEqual(u.sent, len("é and more".encode()))

    def test_catch_up(self) -> None:
        self.assertEqual(catch_up("hello world", 6), "world")
        self.assertIsNone(catch_up("hello", 5))
        self.assertIsNone(catch_up(None, 0))
        self.assertIsNone(catch_up("é!", 1))


class WaiterTest(FakeTestCase):
    def test_streams_deltas_fills_omitted_buffers_and_ends_on_delivery(self) -> None:
        self.responses("GET", "/api/v1/orders/o1", [
            order_body(partial_seq=1, partial_content="Hel"),
            order_body(partial_seq=1, partial_content=None),
            order_body(partial_seq=2, partial_content="Hello, wor"),
            order_body(fulfillment_status="delivered", partial_seq=None, partial_content=None,
                       delivered_content="Hello, world!", delivered_at="2026-10-02T21:00:40Z"),
        ])
        events = list(self.client.wait("o1", poll=0.5))
        self.assertEqual([e.state for e in events], ["pending", "pending", "pending", "done"])
        self.assertEqual([e.delta for e in events], ["Hel", None, "lo, wor", None])
        self.assertEqual(events[1].order["partial_content"], "Hel", "the held buffer is put back")
        self.assertEqual([r.query.get("since_seq") for r in self.fake.requests], [None, "1", "1", "2"])
        self.assertEqual(events[3].order["delivered_content"], "Hello, world!")
        self.assertEqual(events[3].streamed, 10)
        self.assertEqual(self.sleeps, [0.5, 0.5, 0.5])

    def test_stream_catches_up_the_part_the_preview_missed(self) -> None:
        self.responses("GET", "/api/v1/orders/o1", [
            order_body(partial_seq=1, partial_content="Hello"),
            order_body(fulfillment_status="delivered", partial_seq=None, partial_content=None,
                       delivered_content="Hello, world!"),
        ])
        chunks: list[str] = []
        final = self.client.stream("o1", chunks.append, poll=0.01)
        self.assertEqual(chunks, ["Hello", ", world!"])
        self.assertTrue(final.done)

    def test_stream_adds_nothing_of_a_json_deliverable(self) -> None:
        self.responses("GET", "/api/v1/orders/o1", [
            order_body(partial_seq=1, partial_content="Hello"),
            order_body(fulfillment_status="delivered", partial_seq=None, partial_content=None,
                       delivered_content='{"description": "Hello, world!"}',
                       delivered_content_type="application/json"),
        ])
        chunks: list[str] = []
        final = self.client.stream("o1", chunks.append, poll=0.01)
        self.assertEqual(chunks, ["Hello"])
        self.assertTrue(final.done)

    def test_a_shrunken_buffer_resyncs(self) -> None:
        self.responses("GET", "/api/v1/orders/o1", [
            order_body(partial_seq=1, partial_content="long preview text"),
            order_body(partial_seq=2, partial_content="short"),
            order_body(fulfillment_status="failed", partial_seq=None, partial_content=None, fulfillment_error="boom"),
        ])
        events = list(self.client.wait("o1", poll=0.01))
        self.assertEqual([e.delta for e in events], ["long preview text", None, None])
        self.assertEqual(events[2].state, "done")
        self.assertEqual(events[2].order["fulfillment_status"], "failed")

    def test_rejected_is_terminal_and_a_target_status_ends_the_wait(self) -> None:
        self.fake.stub("GET", "/api/v1/orders/o1", body=fixture("orders_show_rejected"))
        final = self.client.wait("o1", poll=0.01).wait()
        self.assertEqual(final.state, "done")
        self.assertEqual(final.order["fulfillment_status"], "rejected")

        self.fake.stub("GET", "/api/v1/orders/o2", body=order_body(fulfillment_status="shipping"))
        self.assertEqual(self.client.wait("o2", poll=0.01, until="shipping").wait().state, "done")
        self.assertEqual(len([r for r in self.fake.requests if r.path.endswith("o2")]), 1)

    def test_times_out_once_its_time_has_passed_or_before_an_overrun(self) -> None:
        self.fake.stub("GET", "/api/v1/orders/o1", body=order_body(), times=20)
        events = list(self.client.wait("o1", poll=1, timeout=2.5))
        self.assertEqual([e.state for e in events], ["pending", "pending", "pending", "timed_out"])
        self.assertEqual(events[3].elapsed, 2.5)

        self.clock.t = 0
        early = list(self.client.wait("o1", poll=1, timeout=2.5, stop_before_overrun=True))
        self.assertEqual([e.state for e in early], ["pending", "pending", "timed_out"])

    def test_an_offloaded_deliverable_is_inlined_following_the_redirect_with_no_auth(self) -> None:
        blob = f"{self.fake.url}/rails/active_storage/blobs/redirect/abc/result.bin"
        self.fake.stub("GET", "/rails/active_storage/blobs/redirect/abc/result.bin", status=302, body="",
                       headers={"Location": "/storage/abc"})
        self.fake.stub("GET", "/storage/abc", body="the whole long reply",
                       headers={"Content-Type": "application/octet-stream"})
        self.fake.stub("GET", "/api/v1/orders/o1", body=order_body("orders_show_offloaded", delivered_content_url=blob))
        final = self.client.wait("o1", poll=0.01).wait()
        self.assertEqual(final.order["delivered_content"], "the whole long reply")
        self.assertFalse(is_offloaded(final.order))
        storage = next(r for r in self.fake.requests if r.path == "/storage/abc")
        self.assertNotIn("authorization", storage.headers)

    def test_a_binary_deliverable_stays_a_link_and_another_host_is_refused(self) -> None:
        self.fake.stub("GET", "/blob.png", body=b"\x89PNG", headers={"Content-Type": "image/png"})
        order = order_body("orders_show_offloaded", delivered_content_url=f"{self.fake.url}/blob.png")["data"]
        order.pop("delivered_content_type", None)
        resolved = self.client.resolve_delivered(order)
        self.assertIsNone(resolved.get("delivered_content"))
        self.assertEqual(resolved["delivered_content_type"], "image/png")
        self.assertEqual(resolved["delivered_content_bytes"], 4)

        elsewhere = order_body("orders_show_offloaded", delivered_content_url="http://elsewhere.example/x")["data"]
        with self.assertRaises(DeliveryError):
            self.client.resolve_delivered(elsewhere)


if __name__ == "__main__":
    unittest.main()
