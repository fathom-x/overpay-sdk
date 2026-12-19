import { TerminalFulfillmentStatuses } from "../generated.ts";
import type { Order } from "../models.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** The UTF-8 length of `text`. */
export function byteLength(text: string): number {
  return encoder.encode(text).length;
}

function isContinuation(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}

/**
 * Turns successive `partial_content` buffers into the new text in each.
 *
 * The buffer is an append-only prefix, so the new text is whatever sits past
 * the offset last handed out (counted in UTF-8 bytes, as the marketplace
 * counts it). Two cases break that and both resynchronize rather than
 * emitting garbage: the buffer shrinking (it is cleared on delivery) and the
 * offset landing mid-character (the buffer is capped on a character
 * boundary, which can move it).
 */
export class PartialTracker {
  /** Bytes handed out so far. */
  sent = 0;

  /** The part of `partial` not yet handed out, advancing past it. */
  advance(partial: string | null | undefined): string | null {
    if (partial === null || partial === undefined) return null;
    const bytes = encoder.encode(partial);
    if (bytes.length <= this.sent || isContinuation(bytes[this.sent])) {
      this.sent = bytes.length;
      return null;
    }
    const delta = decoder.decode(bytes.subarray(this.sent));
    this.sent = bytes.length;
    return delta;
  }
}

/** The part of a delivered text past the `streamed` bytes already handed out, or null. */
/** Whether a delivered_content_type names JSON (application/json, +json). */
export function isJsonType(contentType: string | null | undefined): boolean {
  return typeof contentType === "string" && (contentType.split(";")[0] ?? "").toLowerCase().includes("json");
}

export function catchUp(deliveredText: string | null | undefined, streamed: number): string | null {
  if (typeof deliveredText !== "string") return null;
  const bytes = encoder.encode(deliveredText);
  if (streamed >= bytes.length || isContinuation(bytes[streamed])) return null;
  return decoder.decode(bytes.subarray(streamed));
}

/**
 * The last streaming buffer the server sent, for the polls where it left the
 * buffer out as unchanged (`since_seq` matched its `partial_seq`).
 */
export class PartialBuffer {
  private held: [number, string] | null = null;

  /** Remember the buffer `order` carries, or fill in the one it omits. */
  fill(order: Order): Order {
    const seq = order.partial_seq;
    if (seq === null || seq === undefined) {
      this.held = null;
      return order;
    }
    if (order.partial_content !== null && order.partial_content !== undefined) {
      this.held = [seq, order.partial_content];
      return order;
    }
    if (this.held && this.held[0] === seq) return { ...order, partial_content: this.held[1] };
    return order;
  }

  get text(): string | null {
    return this.held ? this.held[1] : null;
  }
}

export type WaitState = "pending" | "done" | "timed_out";

/**
 * One poll of a wait. `state` is `pending` while the order is in flight, then
 * `done` (the goal was reached, which includes the order failing: read
 * `order.fulfillment_status`) or `timed_out` (the order may still finish).
 * `delta` is the streaming seller's output that is new since the previous
 * poll; `streamed` the bytes handed out so far.
 */
export interface WaitEvent {
  state: WaitState;
  order: Order;
  elapsedMs: number;
  delta: string | null;
  partialSeq: number | null;
  streamed: number;
}

export interface WaitOptions {
  /** Start-to-start interval between polls. Default 1000 ms. */
  pollMs?: number;
  /** Default 120000 ms. */
  timeoutMs?: number;
  /** `terminal` (default) or a fulfillment status; any terminal status ends the wait too. */
  until?: string;
  /** Inline an offloaded text deliverable (default true). */
  resolveDelivered?: boolean;
  /** Time out as soon as another poll wouldn't fit in the timeout. */
  stopBeforeOverrun?: boolean;
}

export interface WaiterDeps {
  getOrder(id: string, sinceSeq: number | null): Promise<Order>;
  resolveDelivered(order: Order): Promise<Order>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

/**
 * Polls an order until it finishes: one WaitEvent per poll, `pending` while it
 * is in flight, then one `done` or `timed_out`. Every event carries the output
 * a streaming seller added since the previous poll, the last one included, so
 * a final flush is never lost. Each poll after the first asks only for a
 * changed buffer (`since_seq`); the waiter puts the held buffer back, so
 * every event's order carries the output so far.
 *
 *     for await (const event of client.wait(orderId)) {
 *       if (event.delta) process.stdout.write(event.delta);
 *     }
 */
export class Waiter implements AsyncIterable<WaitEvent> {
  readonly orderId: string;
  readonly pollMs: number;
  readonly timeoutMs: number;
  readonly goal: string;
  private readonly deps: WaiterDeps;
  private readonly resolve: boolean;
  private readonly beforeOverrun: boolean;

  constructor(deps: WaiterDeps, orderId: string, options: WaitOptions = {}) {
    this.deps = deps;
    this.orderId = orderId;
    this.pollMs = options.pollMs ?? 1000;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.goal = options.until ?? "terminal";
    this.resolve = options.resolveDelivered ?? true;
    this.beforeOverrun = options.stopBeforeOverrun ?? false;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<WaitEvent> {
    const { deps } = this;
    const start = deps.now();
    const tracker = new PartialTracker();
    const buffer = new PartialBuffer();
    let seenSeq: number | null = null;
    let lastPoll: number | null = null;
    for (;;) {
      if (lastPoll !== null) await deps.sleep(this.nextSleep(deps.now() - lastPoll, deps.now() - start));
      lastPoll = deps.now();
      let order = await deps.getOrder(this.orderId, seenSeq);
      if (this.resolve) order = await deps.resolveDelivered(order);
      order = buffer.fill(order);
      const elapsedMs = deps.now() - start;
      const state: WaitState = this.reached(order.fulfillment_status) ? "done" : this.outOfTime(elapsedMs) ? "timed_out" : "pending";
      if (order.partial_seq !== null && order.partial_seq !== undefined) seenSeq = order.partial_seq;
      const delta = tracker.advance(order.partial_content);
      yield { state, order, elapsedMs, delta, partialSeq: order.partial_seq ?? null, streamed: tracker.sent };
      if (state !== "pending") return;
    }
  }

  /** Wait to the end and return the final event (`done` or `timed_out`). */
  async wait(onEvent?: (event: WaitEvent) => unknown): Promise<WaitEvent> {
    let last: WaitEvent | undefined;
    for await (const event of this) {
      if (onEvent) await onEvent(event);
      last = event;
    }
    return last!;
  }

  /**
   * Stream the seller's output: call `onDelta` with each piece as it arrives,
   * then, once delivered, with the part of `delivered_content` the preview
   * buffer didn't carry (it is capped at 32 KB and cleared on delivery).
   * Returns the final event. A JSON deliverable (the AI inference listing's)
   * is not the streamed text, so nothing of it is added: read the answer from
   * the delivered JSON.
   */
  async stream(onDelta: (delta: string) => unknown): Promise<WaitEvent> {
    const final = await this.wait(async (event) => {
      if (event.delta) await onDelta(event.delta);
    });
    if (final.state === "done" && final.order.fulfillment_status === "delivered" && !isJsonType(final.order.delivered_content_type)) {
      const rest = catchUp(final.order.delivered_content, final.streamed);
      if (rest) await onDelta(rest);
    }
    return final;
  }

  private reached(status: string | null | undefined): boolean {
    if (!status) return false;
    return (TerminalFulfillmentStatuses as readonly string[]).includes(status) || (this.goal !== "terminal" && this.goal === status);
  }

  private outOfTime(elapsedMs: number): boolean {
    return this.beforeOverrun ? elapsedMs + this.pollMs >= this.timeoutMs : elapsedMs >= this.timeoutMs;
  }

  private nextSleep(sinceLastPoll: number, elapsed: number): number {
    const rest = Math.max(this.pollMs - sinceLastPoll, 0);
    return this.beforeOverrun ? rest : Math.min(rest, Math.max(this.timeoutMs - elapsed, 0));
  }
}
