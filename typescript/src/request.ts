/** Header carrying a request's idempotency key. */
export const IDEMPOTENCY_KEY_HEADER = "Idempotency-Key";
/** Header the API sets on a replayed idempotent response. */
export const IDEMPOTENT_REPLAYED_HEADER = "idempotent-replayed";

export type QueryValue = string | number | boolean | null | undefined | readonly (string | number)[];

/** One API request, for `client.execute`: the escape hatch for calls the typed resources don't cover. */
export interface Request {
  method: string;
  /** Joined onto the base URL (`/api/v1/...`), or an absolute URL. */
  path: string;
  /** `null`/`undefined` values are skipped; arrays repeat the key with `[]`. */
  query?: Record<string, QueryValue>;
  /** A JSON body. */
  json?: unknown;
  /** Form fields (`application/x-www-form-urlencoded`). */
  form?: Record<string, string>;
  idempotencyKey?: string | null;
}

export function isRead(request: Request): boolean {
  const m = request.method.toUpperCase();
  return m === "GET" || m === "HEAD";
}

export function isRetryable(request: Request): boolean {
  return isRead(request) || !!request.idempotencyKey;
}

export function queryString(query: Record<string, QueryValue> | undefined): string | null {
  if (!query) return null;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === null || value === undefined) continue;
    if (Array.isArray(value)) {
      for (const v of value) params.append(`${key}[]`, String(v));
    } else {
      params.append(key, String(value));
    }
  }
  const s = params.toString();
  return s === "" ? null : s;
}

/**
 * The body as the bytes to send and their content type. Serialized once: a
 * signature's `payload` tag is the hash of these exact bytes, and these are
 * the bytes sent.
 */
export function encodeBody(request: Request): { bytes: Uint8Array; contentType: string } | null {
  if (request.json !== undefined) {
    return { bytes: new TextEncoder().encode(JSON.stringify(request.json)), contentType: "application/json" };
  }
  if (request.form) {
    return { bytes: new TextEncoder().encode(new URLSearchParams(request.form).toString()), contentType: "application/x-www-form-urlencoded" };
  }
  return null;
}

/** A path segment, percent-encoded. */
export function segment(value: string | number): string {
  return encodeURIComponent(String(value));
}

/** A 2xx response: status, headers and the JSON body exactly as sent. */
export class Response<T = unknown> {
  readonly status: number;
  readonly headers: Headers;
  readonly body: T;
  constructor(status: number, headers: Headers, body: T) {
    this.status = status;
    this.headers = headers;
    this.body = body;
  }

  /** The body's `data`, or the whole body when it has none. */
  get data(): unknown {
    const b = this.body as unknown;
    return b && typeof b === "object" && !Array.isArray(b) && "data" in b ? (b as { data: unknown }).data : b;
  }

  /** True when the API replayed an earlier response to the same idempotency key. */
  get replayed(): boolean {
    return this.headers.get(IDEMPOTENT_REPLAYED_HEADER) === "true";
  }
}

/** One page of a cursor-paginated list. */
export interface Page<T> {
  data: T[];
  nextCursor: string | null;
  response: Response;
}
