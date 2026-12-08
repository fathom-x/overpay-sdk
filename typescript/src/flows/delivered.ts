import { ApiError, DeliveryError } from "../errors.ts";
import { FulfillmentStatus } from "../generated.ts";
import type { Order } from "../models.ts";

/** Largest delivered file `fetchDeliveredContent` reads. */
export const MAX_DELIVERED_CONTENT_BYTES = 16 * 1024 * 1024;

/** What a delivered file's link held: `text` for text, else a binary file to hand on as a link. */
export interface DeliveredContent {
  text: string | null;
  contentType: string | null;
  bytes: number | null;
}

const BINARY_PREFIXES = ["image/", "audio/", "video/", "font/"];
const BINARY_TYPES = ["application/pdf", "application/zip", "application/gzip", "application/x-tar", "application/wasm"];

/**
 * Media types that are never text, so there is no point downloading them to
 * find out. Unknown types and `application/octet-stream` are still read and
 * tested for UTF-8: seller bots upload text as either.
 */
export function isBinaryMediaType(mediaType: string): boolean {
  return BINARY_PREFIXES.some((p) => mediaType.startsWith(p)) || BINARY_TYPES.includes(mediaType);
}

function sameOrigin(a: URL, b: URL): boolean {
  return a.protocol === b.protocol && a.host === b.host;
}

/**
 * Fetch an order's result when the marketplace delivered it as a file. The
 * link is signed, so no auth header is sent; it must point at this
 * marketplace's own origin (`origins`), and the redirect it answers with, to
 * blob storage, is followed.
 */
export async function fetchDeliveredContent(fetchFn: typeof fetch, url: string, origins: URL[], timeoutMs: number): Promise<DeliveredContent> {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    throw new DeliveryError("refusing to fetch from an unknown host, which is not this marketplace");
  }
  if (!origins.some((o) => sameOrigin(target, o))) {
    throw new DeliveryError(`refusing to fetch from ${target.hostname || "an unknown host"}, which is not this marketplace`);
  }
  const response = await fetchFn(target, { method: "GET", headers: { Accept: "*/*" }, redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw ApiError.fromResponse(response.status, await response.text());

  const rawType = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  const contentType = rawType === "" ? null : rawType;
  if (contentType && isBinaryMediaType(contentType)) {
    const length = response.headers.get("content-length");
    await response.body?.cancel();
    return { text: null, contentType, bytes: length ? Number(length) : null };
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > MAX_DELIVERED_CONTENT_BYTES) {
    throw new DeliveryError(`file is ${bytes.length} bytes, over the ${MAX_DELIVERED_CONTENT_BYTES}-byte limit`);
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { text, contentType, bytes: bytes.length };
  } catch {
    return { text: null, contentType, bytes: bytes.length };
  }
}

/**
 * Inline an offloaded deliverable into an order. Text behind
 * `delivered_content_url` goes into `delivered_content`; a binary file stays a
 * link, with `delivered_content_type` filled in when missing and its size in
 * `delivered_content_bytes`. Undelivered and already-inline orders come back
 * unchanged.
 */
export async function resolveDelivered(order: Order, fetchContent: (url: string) => Promise<DeliveredContent>): Promise<Order> {
  if (order.fulfillment_status !== FulfillmentStatus.DELIVERED) return order;
  if (order.delivered_content !== null && order.delivered_content !== undefined) return order;
  const url = order.delivered_content_url;
  if (!url) return order;
  const content = await fetchContent(url);
  const out: Order & { delivered_content_bytes?: number } = { ...order };
  if (content.text !== null) {
    out.delivered_content = content.text;
  } else {
    if (!out.delivered_content_type && content.contentType) out.delivered_content_type = content.contentType;
    const size = content.bytes ?? order.delivered_content_byte_size;
    if (size !== null && size !== undefined) out.delivered_content_bytes = size;
  }
  return out;
}
