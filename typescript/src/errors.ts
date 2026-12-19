import { ErrorCode, ErrorCodeValues } from "./generated.ts";
import type { Order } from "./models.ts";
import { formatUsd } from "./money.ts";

/** Every error this SDK throws. */
export class OverpayError extends Error {
  override name = "OverpayError";
}

/**
 * The request never got an HTTP answer (DNS, TLS, connection, timeout).
 * `ambiguous` is true when the server may have acted before the answer was
 * lost (a timeout, a reset mid-response); a write is then only repeated
 * when the caller opted in (`retryAmbiguousWrites`).
 */
export class TransportError extends OverpayError {
  override name = "TransportError";
  readonly ambiguous: boolean;
  constructor(message: string, options: { cause?: unknown; ambiguous?: boolean } = {}) {
    super(message, { cause: options.cause });
    this.ambiguous = options.ambiguous ?? false;
  }
}

/** A success response that isn't the expected JSON. */
export class JsonError extends OverpayError {
  override name = "JsonError";
}

/** An auth header couldn't be built (a token with a line break, a bad key). */
export class SignError extends OverpayError {
  override name = "SignError";
}

/** A delivered file couldn't be retrieved or wasn't usable. */
export class DeliveryError extends OverpayError {
  override name = "DeliveryError";
}

/** Longest response body an error message carries verbatim. */
export const BODY_MAX = 2000;

/**
 * An error response from the API: `{"error": "...", "code": "...", ...}`.
 * Match on `code`, never on the message, and tolerate codes you don't know
 * (`knownCode`). `details` holds every other field of the body
 * (`remaining_cents`, `errors`, ...).
 */
export class ApiError extends OverpayError {
  override name = "ApiError";
  readonly status: number;
  readonly code: string | null;
  readonly apiMessage: string | null;
  readonly details: Record<string, unknown>;
  readonly body: string;

  constructor(init: { status: number; code?: string | null; apiMessage?: string | null; details?: Record<string, unknown>; body?: string }) {
    const body = init.body ?? "";
    super(`HTTP ${init.status}: ${describeBody(init.status, body)}`);
    this.status = init.status;
    this.code = init.code ?? null;
    this.apiMessage = init.apiMessage ?? null;
    this.details = init.details ?? {};
    this.body = body;
  }

  /**
   * Parse an error response. Never fails: a body that isn't the API's error
   * JSON leaves `code` and `apiMessage` null and keeps the raw text. Returns
   * the subclass for the code (InsufficientCredits, NotFound, ...).
   */
  static fromResponse(status: number, body: string): ApiError {
    let details: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(body);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) details = { ...(parsed as Record<string, unknown>) };
    } catch {
      // not JSON: keep the text
    }
    let apiMessage: string | null = null;
    if (typeof details.error === "string") {
      apiMessage = details.error;
      delete details.error;
    }
    let code: string | null = null;
    if (typeof details.code === "string") {
      code = details.code;
      delete details.code;
    }
    const Klass = classFor(code, status);
    return new Klass({ status, code, apiMessage, details, body });
  }

  /** Whether `code` is one this SDK's spec copy lists. */
  get knownCode(): boolean {
    return this.code !== null && isKnownErrorCode(this.code);
  }

  /** True when the buyer's credits don't cover the request. */
  get insufficientCredits(): boolean {
    if (this.code) return this.code === ErrorCode.INSUFFICIENT_CREDITS || this.code === ErrorCode.NO_CREDITS;
    return (this.status === 402 || this.status === 422) && this.body.toLowerCase().includes("credits");
  }

  /** True when the key's own spend limit (set on the account's Developer keys page) refused the order. */
  get spendLimitReached(): boolean {
    return this.code === "spend_limit_reached";
  }

  /** A detail field, e.g. `remaining_cents`. */
  detail<T = unknown>(key: string): T | undefined {
    return this.details[key] as T | undefined;
  }
}

export class InsufficientCredits extends ApiError { override name = "InsufficientCredits"; }
/**
 * The key's own spend limit doesn't cover the order. `detail("remaining_cents")`
 * is what it may still spend, `detail("resets_at")` when a daily limit starts again.
 */
export class SpendLimitReached extends ApiError { override name = "SpendLimitReached"; }
export class NotFound extends ApiError { override name = "NotFound"; }
export class Unauthorized extends ApiError { override name = "Unauthorized"; }
export class Forbidden extends ApiError { override name = "Forbidden"; }
export class UnknownVariant extends ApiError { override name = "UnknownVariant"; }
export class AuthorizationOutOfBounds extends ApiError { override name = "AuthorizationOutOfBounds"; }
export class SpendAuthorizationError extends ApiError { override name = "SpendAuthorizationError"; }
export class IdempotencyError extends ApiError { override name = "IdempotencyError"; }
export class CheckoutInvalid extends ApiError { override name = "CheckoutInvalid"; }
export class CheckoutIncomplete extends ApiError { override name = "CheckoutIncomplete"; }
export class QuoteError extends ApiError { override name = "QuoteError"; }
export class NotRenewable extends ApiError { override name = "NotRenewable"; }

type ApiErrorClass = new (init: ConstructorParameters<typeof ApiError>[0]) => ApiError;

function classFor(code: string | null, status: number): ApiErrorClass {
  switch (code) {
    case "insufficient_credits":
    case "no_credits":
      return InsufficientCredits;
    case "spend_limit_reached":
      return SpendLimitReached;
    case "not_found":
      return NotFound;
    case "unauthorized":
    case "token_required":
    case "nip98_invalid":
    case "nip98_address_mismatch":
      return Unauthorized;
    case "forbidden":
      return Forbidden;
    case "unknown_variant":
      return UnknownVariant;
    case "authorization_out_of_bounds":
      return AuthorizationOutOfBounds;
    case "authorization_exhausted":
    case "authorization_closed":
    case "authorization_listing_mismatch":
      return SpendAuthorizationError;
    case "checkout_invalid":
      return CheckoutInvalid;
    case "checkout_incomplete":
      return CheckoutIncomplete;
    case "quote_required":
    case "quote_not_active":
      return QuoteError;
    case "not_renewable":
      return NotRenewable;
    case null:
      if (status === 401) return Unauthorized;
      if (status === 403) return Forbidden;
      if (status === 404) return NotFound;
      return ApiError;
    default:
      return code.startsWith("idempotency_") ? IdempotencyError : ApiError;
  }
}

export function isKnownErrorCode(code: string): boolean {
  return (ErrorCodeValues as readonly string[]).includes(code);
}

/**
 * A response body as an error message should show it. A firewall or proxy in
 * front of the marketplace may answer with a whole web page; that becomes one
 * sentence naming the page's heading. Anything else is cut at BODY_MAX bytes.
 */
export function describeBody(status: number, body: string): string {
  const lower = body.toLowerCase();
  if (lower.includes("<!doctype html") || lower.includes("<html")) {
    const heading = tagText(body, lower, "h1") ?? tagText(body, lower, "title");
    let message = "the server answered with a web page instead of a reply";
    if (heading) message += ` ("${heading}")`;
    message += ".";
    if (status === 403) {
      message += " The request was blocked before it reached Overpay. Sending the same request again is likely to be blocked again.";
    }
    return message;
  }
  const bytes = new TextEncoder().encode(body);
  if (bytes.length <= BODY_MAX) return body;
  let end = BODY_MAX;
  // Back off to a character boundary (no continuation byte at the cut).
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  const cut = new TextDecoder().decode(bytes.subarray(0, end));
  return `${cut}... (${bytes.length - end} more bytes)`;
}

function tagText(body: string, lower: string, tag: string): string | null {
  const open = lower.indexOf(`<${tag}`);
  if (open < 0) return null;
  const close = lower.indexOf(">", open);
  if (close < 0) return null;
  const stop = lower.indexOf(`</${tag}`, close + 1);
  if (stop < 0) return null;
  const text = body.slice(close + 1, stop).split(/\s+/).filter(Boolean).join(" ");
  return text && text.length <= 120 && !text.includes("<") ? text : null;
}

/** An order exists but isn't paid (credits ran short, say). It lapses on its own. */
export class NotSettled extends OverpayError {
  override name = "NotSettled";
  readonly orderId: string;
  readonly paymentStatus: string;
  readonly apiMessage: string | null;
  readonly order: Order | null;
  constructor(init: { orderId: string; paymentStatus: string; apiMessage?: string | null; order?: Order | null }) {
    super(`order ${init.orderId} was not paid (${init.paymentStatus}): ${init.apiMessage ?? "no reason given"}`);
    this.orderId = init.orderId;
    this.paymentStatus = init.paymentStatus;
    this.apiMessage = init.apiMessage ?? null;
    this.order = init.order ?? null;
  }
}

/** A quote request the seller declined (or the buyer withdrew). */
export class QuoteDeclined extends OverpayError {
  override name = "QuoteDeclined";
  readonly order: Order;
  constructor(order: Order) {
    const reason = order.quote?.decline_reason;
    super(`quote for order ${order.id} was declined${reason ? `: ${reason}` : ""}`);
    this.order = order;
  }
}

/**
 * A quote above the most the caller would pay (`amazonOrder`'s
 * `maxTotalCents`). The quote was declined and nothing was paid.
 */
export class QuoteAboveLimit extends OverpayError {
  override name = "QuoteAboveLimit";
  readonly order: Order;
  readonly maxTotalCents: number;
  constructor(order: Order, maxTotalCents: number) {
    super(`quote for order ${order.id} is ${formatUsd(order.total_usd_cents)}, above the ${formatUsd(maxTotalCents)} limit; it was declined`);
    this.order = order;
    this.maxTotalCents = maxTotalCents;
  }
}

/** The browser came back from an OAuth login with another flow's `state`. */
export class OAuthStateMismatch extends OverpayError {
  override name = "OAuthStateMismatch";
}

/**
 * A device sign-in ended without a token: the person chose Don't allow
 * (`reason` "denied") or the code ran out ("expired").
 */
export class DeviceSignInFailed extends OverpayError {
  override name = "DeviceSignInFailed";
  readonly reason: "denied" | "expired";

  constructor(reason: "denied" | "expired") {
    super(reason === "denied" ? "the sign-in was not allowed" : "the sign-in code expired before it was approved");
    this.reason = reason;
  }
}
