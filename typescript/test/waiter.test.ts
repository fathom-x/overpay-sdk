import { test } from "node:test";
import assert from "node:assert/strict";
import { DeliveryError, PartialTracker, catchUp, isOffloaded, type WaitEvent } from "../src/index.ts";
import { fixture, orderBody, startFake, type Harness } from "./helper.ts";

async function withFake(fn: (h: Harness) => Promise<void>): Promise<void> {
  const h = await startFake();
  try {
    await fn(h);
  } finally {
    await h.fake.stop();
  }
}

async function collect(iterable: AsyncIterable<WaitEvent>): Promise<WaitEvent[]> {
  const out: WaitEvent[] = [];
  for await (const e of iterable) out.push(e);
  return out;
}

test("the tracker emits only new text, resyncs when the buffer shrinks or the offset lands mid-character", () => {
  const t = new PartialTracker();
  assert.equal(t.advance("Hel"), "Hel");
  assert.equal(t.advance("Hello"), "lo");
  assert.equal(t.advance("Hello"), null);
  assert.equal(t.advance(""), null);
  assert.equal(t.sent, 0);
  assert.equal(t.advance(null), null);

  const u = new PartialTracker();
  u.sent = 1; // one byte handed out: half of "é"
  assert.equal(u.advance("é and more"), null);
  assert.equal(u.sent, new TextEncoder().encode("é and more").length);
});

test("catchUp hands out the rest of a delivered text", () => {
  assert.equal(catchUp("hello world", 6), "world");
  assert.equal(catchUp("hello", 5), null);
  assert.equal(catchUp(null, 0), null);
  assert.equal(catchUp("é!", 1), null);
});

test("streams deltas, fills omitted buffers and ends on delivery", () => withFake(async (h) => {
  const polls = [
    orderBody("orders_show_partial", { partial_seq: 1, partial_content: "Hel" }),
    orderBody("orders_show_partial", { partial_seq: 1, partial_content: null }),
    orderBody("orders_show_partial", { partial_seq: 2, partial_content: "Hello, wor" }),
    orderBody("orders_show_partial", { fulfillment_status: "delivered", partial_seq: null, partial_content: null, delivered_content: "Hello, world!", delivered_at: "2026-10-02T21:00:40Z" }),
  ];
  h.fake.stub("GET", "/api/v1/orders/o1", () => ({ body: polls.shift() }), { times: 4 });
  const events = await collect(h.client.wait("o1", { pollMs: 500 }));
  assert.deepEqual(events.map((e) => e.state), ["pending", "pending", "pending", "done"]);
  assert.deepEqual(events.map((e) => e.delta), ["Hel", null, "lo, wor", null]);
  assert.equal(events[1].order.partial_content, "Hel", "the held buffer is put back");
  assert.deepEqual(h.fake.requests.map((r) => r.query.since_seq), [undefined, "1", "1", "2"]);
  assert.equal(events[3].order.delivered_content, "Hello, world!");
  assert.equal(events[3].streamed, 10);
  assert.deepEqual(h.sleeps, [500, 500, 500]);
}));

test("stream catches up the part the preview missed", () => withFake(async (h) => {
  const polls = [
    orderBody("orders_show_partial", { partial_seq: 1, partial_content: "Hello" }),
    orderBody("orders_show_partial", { fulfillment_status: "delivered", partial_seq: null, partial_content: null, delivered_content: "Hello, world!" }),
  ];
  h.fake.stub("GET", "/api/v1/orders/o1", () => ({ body: polls.shift() }), { times: 2 });
  const chunks: string[] = [];
  const final = await h.client.stream("o1", (d) => void chunks.push(d), { pollMs: 10 });
  assert.deepEqual(chunks, ["Hello", ", world!"]);
  assert.equal(final.state, "done");
}));

test("stream adds nothing of a JSON deliverable", () => withFake(async (h) => {
  const polls = [
    orderBody("orders_show_partial", { partial_seq: 1, partial_content: "Hello" }),
    orderBody("orders_show_partial", { fulfillment_status: "delivered", partial_seq: null, partial_content: null, delivered_content: '{"description": "Hello, world!"}', delivered_content_type: "application/json" }),
  ];
  h.fake.stub("GET", "/api/v1/orders/o1", () => ({ body: polls.shift() }), { times: 2 });
  const chunks: string[] = [];
  const final = await h.client.stream("o1", (d) => void chunks.push(d), { pollMs: 10 });
  assert.deepEqual(chunks, ["Hello"]);
  assert.equal(final.state, "done");
}));

test("a shrunken buffer resyncs instead of emitting garbage", () => withFake(async (h) => {
  const polls = [
    orderBody("orders_show_partial", { partial_seq: 1, partial_content: "long preview text" }),
    orderBody("orders_show_partial", { partial_seq: 2, partial_content: "short" }),
    orderBody("orders_show_partial", { fulfillment_status: "failed", partial_seq: null, partial_content: null, fulfillment_error: "boom" }),
  ];
  h.fake.stub("GET", "/api/v1/orders/o1", () => ({ body: polls.shift() }), { times: 3 });
  const events = await collect(h.client.wait("o1", { pollMs: 10 }));
  assert.deepEqual(events.map((e) => e.delta), ["long preview text", null, null]);
  assert.equal(events[2].state, "done");
  assert.equal(events[2].order.fulfillment_status, "failed");
}));

test("rejected is terminal, and a target status ends the wait", () => withFake(async (h) => {
  h.fake.stub("GET", "/api/v1/orders/o1", { body: fixture("orders_show_rejected") });
  const final = await h.client.wait("o1", { pollMs: 10 }).wait();
  assert.equal(final.state, "done");
  assert.equal(final.order.fulfillment_status, "rejected");

  h.fake.stub("GET", "/api/v1/orders/o2", { body: orderBody("orders_show_partial", { fulfillment_status: "shipping" }) });
  const event = await h.client.wait("o2", { pollMs: 10, until: "shipping" }).wait();
  assert.equal(event.state, "done");
  assert.equal(h.fake.requests.filter((r) => r.path.endsWith("o2")).length, 1);
}));

test("times out once its time has passed, or before an overrun when asked", () => withFake(async (h) => {
  h.fake.stub("GET", "/api/v1/orders/o1", { body: orderBody() }, { times: 20 });
  const events = await collect(h.client.wait("o1", { pollMs: 1000, timeoutMs: 2500 }));
  assert.deepEqual(events.map((e) => e.state), ["pending", "pending", "pending", "timed_out"]);
  assert.equal(events[3].elapsedMs, 2500);

  h.clock.t = 0;
  const early = await collect(h.client.wait("o1", { pollMs: 1000, timeoutMs: 2500, stopBeforeOverrun: true }));
  assert.deepEqual(early.map((e) => e.state), ["pending", "pending", "timed_out"]);
}));

test("an offloaded deliverable is inlined, following the redirect, with no auth header", () => withFake(async (h) => {
  const blob = `${h.fake.url}/rails/active_storage/blobs/redirect/abc/result.bin`;
  h.fake.stub("GET", "/rails/active_storage/blobs/redirect/abc/result.bin", { status: 302, body: "", headers: { Location: "/storage/abc" } });
  h.fake.stub("GET", "/storage/abc", { status: 200, body: "the whole long reply", headers: { "Content-Type": "application/octet-stream" } });
  h.fake.stub("GET", "/api/v1/orders/o1", { body: orderBody("orders_show_offloaded", { delivered_content_url: blob }) });
  const final = await h.client.wait("o1", { pollMs: 10 }).wait();
  assert.equal(final.order.delivered_content, "the whole long reply");
  assert.ok(!isOffloaded(final.order));
  assert.equal(h.fake.requests.find((r) => r.path === "/storage/abc")?.headers.authorization, undefined);
}));

test("a binary deliverable stays a link; one on another host is refused", () => withFake(async (h) => {
  h.fake.stub("GET", "/blob.png", { status: 200, body: "\x89PNG", headers: { "Content-Type": "image/png", "Content-Length": "4" } });
  const order = orderBody("orders_show_offloaded", { delivered_content_url: `${h.fake.url}/blob.png`, delivered_content_type: null }).data;
  const resolved: any = await h.client.resolveDelivered(order);
  assert.equal(resolved.delivered_content ?? null, null);
  assert.equal(resolved.delivered_content_type, "image/png");
  assert.equal(resolved.delivered_content_bytes, 4);

  const elsewhere = orderBody("orders_show_offloaded", { delivered_content_url: "http://elsewhere.example/x" }).data;
  await assert.rejects(h.client.resolveDelivered(elsewhere), DeliveryError);
}));
