import { Auth, type AuthLike, type Nip98Signer } from "./auth.ts";
import { ApiError, JsonError, NotSettled, QuoteAboveLimit, QuoteDeclined, TransportError } from "./errors.ts";
import { ErrorCode, PaymentOutcomeStatus, RedemptionStatus } from "./generated.ts";
import {
  isAwaitingQuote,
  isPaid,
  isQuoteDeclined,
  type Account,
  type BuyerRegistration,
  type CreateOrderResponse,
  type CreditLoad,
  type ZcashCreditLoad,
  type CreditPurchase,
  type CreditTransaction,
  type Listing,
  type MerchantCredit,
  type MerchantCreditBalance,
  type OAuthClient,
  type OAuthServerMetadata,
  type OAuthToken,
  type OAuthDeviceAuthorization,
  type Order,
  type Redemption,
  type Seller,
  type SpendAuthorization,
  type WebSession,
} from "./models.ts";
import { wholeCents } from "./money.ts";
import { encodeBody, IDEMPOTENCY_KEY_HEADER, isRead, isRetryable, queryString, Response, segment, type Page, type Request } from "./request.ts";
import { RetryPolicy } from "./retry.ts";
import { fetchDeliveredContent, resolveDelivered, type DeliveredContent } from "./flows/delivered.ts";
import { eachItem } from "./flows/pagination.ts";
import { PkceFlow } from "./flows/pkce.ts";
import { DEVICE_CODE_GRANT_TYPE, DeviceFlow } from "./flows/device.ts";
import { Waiter, type WaitEvent, type WaitOptions } from "./flows/waiter.ts";
import { SpendSession } from "./flows/spend-session.ts";
import { Wallet } from "./flows/wallet.ts";

export const VERSION = "0.0.2";
export const DEFAULT_USER_AGENT = `overpay-typescript/${VERSION}`;
const PAY_WITH_CREDITS = "merchant_credits";
/** The organization slug of Core credits, which redeem also answers to. */
export const CORE_CREDIT_SLUG = "core";
/** How often, and for how long, `waitForDelivery` reads an order that ships: a parcel moves over days, not seconds. */
export const DELIVERY_POLL_MS = 600_000;
export const DELIVERY_TIMEOUT_MS = 14 * 86_400_000;

export interface ClientOptions {
  /** The marketplace, e.g. `https://overpay.com`. */
  baseUrl: string;
  /** An API token (account page, `buyer.register`, or OAuth). */
  token?: string;
  /** A NIP-98 signer (`@overpay/sdk/nip98`). With a token too, requests are `bearer_signed`. */
  signer?: Nip98Signer;
  /** Overrides `token` and `signer`. */
  auth?: AuthLike;
  /** The URL browsers use, when it differs from the API base (Docker, proxies). */
  publicUrl?: string;
  /** Per request. Default 30000 ms. */
  timeoutMs?: number;
  retryPolicy?: RetryPolicy;
  /** Send an automatic `Idempotency-Key` on writes that take one. Default true. */
  idempotencyKeys?: boolean;
  /**
   * Also repeat a keyed write after a timeout, 502 or 504. Safe only against a
   * marketplace that honors `Idempotency-Key` (Overpay does).
   */
  retryAmbiguousWrites?: boolean;
  /** Sent where the runtime allows it (not in browsers). */
  userAgent?: string;
  /** A fetch implementation. Default: the global `fetch`. */
  fetch?: typeof fetch;
  /** How the client waits between retries and polls. */
  sleep?: (ms: number) => Promise<void>;
  /** A monotonic clock in milliseconds, for waits. */
  now?: () => number;
  logger?: (message: string) => void;
}

/** A paid order: its id, how paying went, and the order as created. */
export interface Settled {
  orderId: string;
  status: string;
  amountRedeemedCents: number | null;
  order: Order;
}

export interface CreateOrderOptions {
  listingId: string;
  /** Free text, or an object sent as its JSON text (per the listing's `buyer_note_schema`). */
  buyerNote?: string | object;
  variant?: string;
  quantity?: number;
  /** Settle with credits in the same request. */
  pay?: boolean;
  /** Metered listings: the most the seller may charge, whole cents. Implies `pay`. */
  authorizationCents?: number;
  /** Place the order under a spend authorization. Implies `pay`. */
  spendAuthorizationId?: string;
  /** Your own label for the session this order belongs to (never shown to the seller). */
  clientSessionId?: string;
  idempotencyKey?: string;
  auth?: AuthLike;
}

type WithAuth = { auth?: AuthLike };

function normalizeUrl(url: string): URL {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new TypeError(`baseUrl must be an http(s) URL: ${JSON.stringify(url)}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new TypeError(`baseUrl must be an http(s) URL: ${JSON.stringify(url)}`);
  u.pathname = u.pathname.replace(/\/+$/, "");
  u.search = "";
  u.hash = "";
  return u;
}

function urlString(u: URL): string {
  return u.toString().replace(/\/$/, "");
}

const NOT_AMBIGUOUS = new Set([
  "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT",
  "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

function transportError(error: unknown, method: string, url: string): TransportError {
  const cause = (error as { cause?: { code?: string; message?: string } })?.cause;
  const code = cause?.code;
  const name = (error as Error)?.name;
  const timedOut = name === "TimeoutError" || name === "AbortError";
  const ambiguous = timedOut || !(code && NOT_AMBIGUOUS.has(code));
  const detail = timedOut ? "timed out" : code ? `${code}${cause?.message ? `: ${cause.message}` : ""}` : (error as Error)?.message ?? String(error);
  return new TransportError(`${method} ${url}: ${detail}`, { cause: error, ambiguous });
}

/**
 * A client for one Overpay marketplace.
 *
 *     const client = new Client({ baseUrl: "https://overpay.com", token: process.env.OVERPAY_TOKEN });
 *     const paid = await client.placeAndPay({ listingId, buyerNote: { prompt: "hi" } });
 *     const final = await client.stream(paid.orderId, (delta) => process.stdout.write(delta));
 *
 * Resources: `listings`, `sellers`, `orders`, `credits`, `spendAuthorizations`,
 * `account`, `buyer`, `oauth`. Flows: `placeAndPay`, `createUnpaidOrder`,
 * `payWithCredits`, `wait`, `stream`, `resolveDelivered`, `wallet`,
 * `spendSession`, `requestQuote`, `waitForQuote`, `checkout`.
 */
export class Client {
  readonly baseUrl: string;
  readonly publicUrl: string;
  readonly auth: Auth;
  readonly retryPolicy: RetryPolicy;
  readonly timeoutMs: number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
  private readonly fetchFn: typeof fetch;
  private readonly idempotencyKeys: boolean;
  private readonly retryAmbiguousWrites: boolean;
  private readonly userAgent: string;
  private readonly logger?: (message: string) => void;
  private readonly base: URL;
  private readonly publicBase: URL;

  readonly listings: Listings;
  readonly sellers: Sellers;
  readonly orders: Orders;
  readonly credits: Credits;
  readonly spendAuthorizations: SpendAuthorizations;
  readonly account: AccountResource;
  readonly buyer: BuyerResource;
  readonly oauth: OAuth;

  constructor(options: ClientOptions) {
    this.base = normalizeUrl(options.baseUrl);
    this.publicBase = options.publicUrl ? normalizeUrl(options.publicUrl) : this.base;
    this.baseUrl = urlString(this.base);
    this.publicUrl = urlString(this.publicBase);
    if (options.auth !== undefined) this.auth = Auth.coerce(options.auth);
    else if (options.token && options.signer) this.auth = Auth.bearerSigned(options.token, options.signer);
    else if (options.token) this.auth = Auth.bearer(options.token);
    else if (options.signer) this.auth = Auth.nip98(options.signer);
    else this.auth = Auth.NONE;
    this.retryPolicy = options.retryPolicy ?? RetryPolicy.default();
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.idempotencyKeys = options.idempotencyKeys ?? true;
    this.retryAmbiguousWrites = options.retryAmbiguousWrites ?? false;
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
    const f = options.fetch ?? globalThis.fetch;
    if (typeof f !== "function") throw new TypeError("no fetch available: pass `fetch` in the options");
    this.fetchFn = f.bind(globalThis);
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, Math.max(ms, 0))));
    this.now = options.now ?? (() => performance.now());
    this.logger = options.logger;

    this.listings = new Listings(this);
    this.sellers = new Sellers(this);
    this.orders = new Orders(this);
    this.credits = new Credits(this);
    this.spendAuthorizations = new SpendAuthorizations(this);
    this.account = new AccountResource(this);
    this.buyer = new BuyerResource(this);
    this.oauth = new OAuth(this);
  }

  /** `path` joined onto the public URL. */
  publicJoin(path: string): string {
    return `${this.publicUrl}/${path.replace(/^\//, "")}`;
  }

  /** A URL the API returned on the API host, rewritten to the public host. Other URLs pass through. */
  toPublicUrl(raw: string): string {
    try {
      const u = new URL(raw);
      if (this.publicUrl === this.baseUrl || u.host !== this.base.host) return raw;
      return `${this.publicUrl}${u.pathname}${u.search}`;
    } catch {
      return raw;
    }
  }

  /** A fresh idempotency key when automatic keys are on. */
  autoIdempotencyKey(): string | null {
    return this.idempotencyKeys ? Client.newIdempotencyKey() : null;
  }

  /** A random 128-bit key, hex. */
  static newIdempotencyKey(): string {
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
  }

  /**
   * Send `request`, retrying per the RetryPolicy when it is safe to, and return
   * the Response of a 2xx answer. A non-2xx answer throws ApiError (or the
   * subclass for its code); a failed connection, TransportError.
   */
  async execute<T = unknown>(request: Request, auth?: AuthLike): Promise<Response<T>> {
    const credentials = auth === undefined ? this.auth : Auth.coerce(auth);
    const url = this.urlFor(request);
    const policy = isRetryable(request) ? this.retryPolicy : RetryPolicy.none();
    const ambiguousOk = isRead(request) || this.retryAmbiguousWrites;
    const encoded = encodeBody(request);
    const method = request.method.toUpperCase();
    for (let attempt = 1; ; attempt += 1) {
      const more = attempt < policy.maxAttempts;
      let response: globalThis.Response;
      try {
        const headers: Record<string, string> = await credentials.headers(method, url, encoded?.bytes ?? null);
        headers.Accept = "application/json";
        if (encoded) headers["Content-Type"] = encoded.contentType;
        if (request.idempotencyKey) headers[IDEMPOTENCY_KEY_HEADER] = request.idempotencyKey;
        if (this.userAgent && typeof window === "undefined") headers["User-Agent"] = this.userAgent;
        response = await this.fetchFn(url, {
          method,
          headers,
          body: encoded ? (encoded.bytes as Uint8Array<ArrayBuffer>) : undefined,
          redirect: "manual",
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (error) {
        if (!(error instanceof Error) || error.name === "SignError") throw error;
        const failure = transportError(error, method, url);
        if (!more || (failure.ambiguous && !ambiguousOk)) throw failure;
        this.log(`${method} ${url} attempt ${attempt} failed: ${failure.message}; retrying`);
        await this.sleep(policy.delayMs(attempt));
        continue;
      }
      const status = response.status;
      if (more && (status === 429 || status === 503 || ((status === 502 || status === 504) && ambiguousOk))) {
        await response.body?.cancel();
        await this.sleep(policy.delayMs(attempt, retryAfter(response.headers)));
        continue;
      }
      const text = await response.text();
      if (more && status === 409 && request.idempotencyKey) {
        const error = ApiError.fromResponse(status, text);
        if (error.code !== ErrorCode.IDEMPOTENCY_REQUEST_IN_PROGRESS) throw error;
        await this.sleep(policy.delayMs(attempt, retryAfter(response.headers)));
        continue;
      }
      if (status < 200 || status > 299) throw ApiError.fromResponse(status, text);
      let body: unknown = null;
      if (text.trim() !== "") {
        try {
          body = JSON.parse(text);
        } catch (e) {
          throw new JsonError(`response is not valid JSON: ${(e as Error).message}`);
        }
      }
      return new Response<T>(status, response.headers, body as T);
    }
  }

  // Flows: paying ------------------------------------------------------

  /**
   * Create and pay an order in one call with credits. With
   * `authorizationCents` (metered listings) it is all or nothing: if credits
   * don't cover it the API cancels the order and this throws
   * InsufficientCredits. Without one, an order whose payment fails is left
   * pending and this throws NotSettled.
   */
  async placeAndPay(options: Omit<CreateOrderOptions, "pay">): Promise<Settled> {
    const created = await this.orders.create({ ...options, pay: true });
    const order = created.data;
    const payment = created.payment;
    if (!payment) {
      if (!isPaid(order)) throw new NotSettled({ orderId: order.id, paymentStatus: "unpaid", order });
      return { orderId: order.id, status: PaymentOutcomeStatus.ALREADY_PAID, amountRedeemedCents: null, order };
    }
    if (payment.status !== PaymentOutcomeStatus.FULLY_PAID && payment.status !== PaymentOutcomeStatus.ALREADY_PAID) {
      throw new NotSettled({ orderId: order.id, paymentStatus: payment.status, apiMessage: payment.error ?? null, order });
    }
    return { orderId: order.id, status: payment.status, amountRedeemedCents: payment.amount_redeemed_cents ?? null, order };
  }

  /** Create an unpaid order, to look at its price before `payWithCredits`. */
  createUnpaidOrder(options: Omit<CreateOrderOptions, "pay" | "authorizationCents" | "spendAuthorizationId">): Promise<CreateOrderResponse> {
    return this.orders.create(options);
  }

  /** Pay a pending order with credits held at `sellerSlug` (or its organization). Throws NotSettled unless it ends up paid. */
  async payWithCredits(sellerSlug: string, orderId: string, options: WithAuth = {}): Promise<Redemption> {
    const redemption = await this.credits.redeem(sellerSlug, { orderId, auth: options.auth });
    if (redemption.status !== RedemptionStatus.FULLY_PAID && redemption.status !== RedemptionStatus.ALREADY_PAID) {
      throw new NotSettled({ orderId, paymentStatus: redemption.status, apiMessage: redemption.message ?? null });
    }
    return redemption;
  }

  // Flows: waiting ------------------------------------------------------

  /** A Waiter for an order: iterate it, `wait()` to the end, or `stream()`. */
  wait(orderId: string, options: WaitOptions & WithAuth = {}): Waiter {
    return new Waiter(
      {
        getOrder: (id, sinceSeq) => this.orders.get(id, { sinceSeq, auth: options.auth }),
        resolveDelivered: (order) => this.resolveDelivered(order),
        sleep: this.sleep,
        now: this.now,
      },
      orderId,
      options,
    );
  }

  /** Stream an order's output to `onDelta` as it arrives; returns the final WaitEvent. */
  stream(orderId: string, onDelta: (delta: string) => unknown, options: WaitOptions & WithAuth = {}): Promise<WaitEvent> {
    return this.wait(orderId, options).stream(onDelta);
  }

  /** Inline an offloaded text deliverable (`delivered_content_url`) into the order. */
  resolveDelivered(order: Order): Promise<Order> {
    return resolveDelivered(order, (url) => this.fetchDeliveredContent(url));
  }

  /** Fetch a delivered file from this marketplace's own origin. */
  fetchDeliveredContent(url: string): Promise<DeliveredContent> {
    return fetchDeliveredContent(this.fetchFn, url, [this.base, this.publicBase], this.timeoutMs);
  }

  // Flows: quotes and checkout -------------------------------------------

  /** Ask a request_quote listing's seller for a price: an `awaiting_quote` order. */
  async requestQuote(options: Pick<CreateOrderOptions, "listingId" | "buyerNote" | "quantity" | "clientSessionId" | "auth">): Promise<Order> {
    return (await this.orders.create(options)).data;
  }

  /**
   * Poll a quote request until the seller answers. Returns the quoted order;
   * throws QuoteDeclined when the seller declined; returns the still-waiting
   * order on timeout.
   */
  async waitForQuote(orderId: string, options: { pollMs?: number; timeoutMs?: number } & WithAuth = {}): Promise<Order> {
    const pollMs = options.pollMs ?? 5000;
    const timeoutMs = options.timeoutMs ?? 600_000;
    const start = this.now();
    for (;;) {
      const order = await this.orders.get(orderId, { auth: options.auth });
      if (isQuoteDeclined(order)) throw new QuoteDeclined(order);
      if (!isAwaitingQuote(order)) return order;
      const elapsed = this.now() - start;
      if (elapsed >= timeoutMs) return order;
      await this.sleep(Math.min(pollMs, timeoutMs - elapsed));
    }
  }

  /**
   * Supply checkout data before paying. `shippingAddress` is the common case
   * (per the listing's `checkout_schema`); other fields go in `checkoutData`.
   * Accepts an active quote on the way.
   */
  checkout(orderId: string, options: { shippingAddress?: object; checkoutData?: Record<string, unknown> } & WithAuth): Promise<Order> {
    const data: Record<string, unknown> = { ...(options.checkoutData ?? {}) };
    if (options.shippingAddress !== undefined) data.shipping_address = options.shippingAddress;
    return this.orders.updateCheckout(orderId, { checkoutData: data, auth: options.auth });
  }

  // Flows: Amazon and shipped orders --------------------------------------

  /**
   * Buy an item Amazon sells and ship it to a US address, paid from Core
   * credits: ask for a price (on `listings.amazon()`), wait for the quote,
   * give the address (which accepts it), pay. Returns the paid order; follow
   * it with `waitForDelivery`.
   *
   * `productUrl` is an amazon.com product page (`/dp/...`) or an ASIN.
   * `maxTotalCents` is the most the delivered price may be: above it the
   * quote is declined and QuoteAboveLimit thrown, with nothing paid. A
   * declined quote throws QuoteDeclined; one still unpriced after
   * `quoteTimeoutMs` throws NotSettled (`awaiting_quote`), and the request
   * stays open to pay later.
   */
  async amazonOrder(options: {
    productUrl: string;
    shippingAddress: object;
    quantity?: number;
    maxTotalCents?: number;
    clientSessionId?: string;
    pollMs?: number;
    quoteTimeoutMs?: number;
  } & WithAuth): Promise<Order> {
    const { auth } = options;
    const quoteTimeoutMs = options.quoteTimeoutMs ?? 600_000;
    const listing = await this.listings.amazon({ auth: auth ?? Auth.NONE });
    const requested = await this.requestQuote({
      listingId: listing.id, buyerNote: String(options.productUrl), quantity: options.quantity ?? 1, clientSessionId: options.clientSessionId, auth,
    });
    const quoted = await this.waitForQuote(requested.id, { pollMs: options.pollMs, timeoutMs: quoteTimeoutMs, auth });
    if (isAwaitingQuote(quoted)) {
      throw new NotSettled({
        orderId: quoted.id, paymentStatus: quoted.payment_status, order: quoted,
        apiMessage: `no price yet after ${Math.floor(quoteTimeoutMs / 1000)}s; the request is still open`,
      });
    }
    if (options.maxTotalCents !== undefined && quoted.total_usd_cents > options.maxTotalCents) {
      await this.orders.declineQuote(quoted.id, { auth });
      throw new QuoteAboveLimit(quoted, options.maxTotalCents);
    }
    await this.checkout(quoted.id, { shippingAddress: options.shippingAddress, auth });
    // The seller's slug finds the credits it takes (Core credits for ours).
    await this.payWithCredits(listing.seller.slug ?? CORE_CREDIT_SLUG, quoted.id, { auth });
    return this.orders.get(quoted.id, { auth });
  }

  /**
   * Follow an order that ships until it is delivered (or failed or
   * cancelled), reading it every 10 minutes for up to 14 days. Returns the
   * final WaitEvent; `onEvent` sees every poll.
   */
  waitForDelivery(orderId: string, options: { pollMs?: number; timeoutMs?: number; onEvent?: (event: WaitEvent) => unknown } & WithAuth = {}): Promise<WaitEvent> {
    const waiter = this.wait(orderId, {
      pollMs: options.pollMs ?? DELIVERY_POLL_MS, timeoutMs: options.timeoutMs ?? DELIVERY_TIMEOUT_MS, resolveDelivered: false, auth: options.auth,
    });
    return waiter.wait(options.onEvent);
  }

  // Flows: credits ------------------------------------------------------

  /** The buyer's credit balances and top-ups. */
  wallet(options: WithAuth = {}): Wallet {
    return new Wallet(this, options.auth);
  }

  /** Open a spending cap on a metered listing and place turns under it. */
  spendSession(options: { listingId: string; capCents: number; expiresInSeconds?: number } & WithAuth): Promise<SpendSession> {
    return SpendSession.open(this, options);
  }

  /** Start an OAuth authorization-code + PKCE login. */
  pkceFlow(options: { clientName: string; redirectUri: string; scope?: string }): Promise<PkceFlow> {
    return PkceFlow.start(this.oauth, options);
  }

  /** Start a sign-in the person approves from another device. */
  deviceFlow(options: { clientName: string; scope?: string }): Promise<DeviceFlow> {
    return DeviceFlow.start(this, options);
  }

  // Plumbing ------------------------------------------------------------

  private urlFor(request: Request): string {
    const url = /^https?:\/\//.test(request.path) ? new URL(request.path) : new URL(`${this.baseUrl}/${request.path.replace(/^\//, "")}`);
    const q = queryString(request.query);
    if (q) url.search = url.search ? `${url.search.slice(1)}&${q}` : q;
    return url.toString();
  }

  private log(message: string): void {
    this.logger?.(`[overpay] ${message}`);
  }
}

function retryAfter(headers: Headers): number | null {
  const value = (headers.get("retry-after") ?? "").trim();
  return /^\d+$/.test(value) ? Number(value) : null;
}

function dataOf<T>(response: Response): T {
  return response.data as T;
}

function page<T>(response: Response): Page<T> {
  const body = (response.body ?? {}) as { data?: T[]; next_cursor?: string | null };
  return { data: body.data ?? [], nextCursor: body.next_cursor ?? null, response };
}

abstract class Resource {
  protected readonly client: Client;
  constructor(client: Client) {
    this.client = client;
  }
}

/** Browse the marketplace (no auth needed). */
export class Listings extends Resource {
  /** One page of listings (summaries: no schemas, truncated description). */
  async list(options: { category?: string; seller?: string; cursor?: string | null; limit?: number } & WithAuth = {}): Promise<Page<Listing>> {
    const { auth = Auth.NONE, ...query } = options;
    return page<Listing>(await this.client.execute({ method: "GET", path: "/api/v1/listings", query }, auth));
  }

  /** Every listing, page by page. */
  listAll(options: { category?: string; seller?: string; limit?: number } & WithAuth = {}): AsyncGenerator<Listing> {
    return eachItem((cursor) => this.list({ ...options, cursor }));
  }

  /** One listing in detail: full description, schemas, pricing, variants. */
  async get(id: string, options: WithAuth = {}): Promise<Listing> {
    return dataOf(await this.client.execute({ method: "GET", path: `/api/v1/listings/${segment(id)}` }, options.auth ?? Auth.NONE));
  }

  /**
   * The listing an Amazon order is placed on (`GET /api/v1/listings/amazon`):
   * a request_quote listing whose buyer note is the product link. Its id
   * differs per marketplace, so ask for it rather than keeping it.
   */
  amazon(options: WithAuth = {}): Promise<Listing> {
    return this.get("amazon", options);
  }
}

export class Sellers extends Resource {
  /** A seller's public profile and payout wallets. */
  async get(slug: string, options: WithAuth = {}): Promise<Seller> {
    return dataOf(await this.client.execute({ method: "GET", path: `/api/v1/sellers/${segment(slug)}` }, options.auth ?? Auth.NONE));
  }
}

export type OrderListQuery = {
  paymentStatus?: string;
  fulfillmentStatus?: string;
  clientSessionId?: string;
  ids?: string[];
  limit?: number;
  payerAddress?: string;
};

/** Orders: list, read, place, the quote and checkout steps, and renewing a service lease. */
export class Orders extends Resource {
  /** One page of the buyer's orders, newest first. `ids` returns exactly those orders in detail. */
  async list(options: OrderListQuery & { cursor?: string | null } & WithAuth = {}): Promise<Page<Order>> {
    const query = {
      payment_status: options.paymentStatus,
      fulfillment_status: options.fulfillmentStatus,
      client_session_id: options.clientSessionId,
      ids: options.ids,
      cursor: options.cursor,
      limit: options.limit,
      payer_address: options.payerAddress,
    };
    return page<Order>(await this.client.execute({ method: "GET", path: "/api/v1/orders", query }, options.auth));
  }

  listAll(options: OrderListQuery & WithAuth = {}): AsyncGenerator<Order> {
    return eachItem((cursor) => this.list({ ...options, cursor }));
  }

  /**
   * One order in detail. `sinceSeq` is the `partial_seq` you already hold: an
   * unchanged streaming buffer is then left out of the response.
   */
  async get(id: string, options: { sinceSeq?: number | null; payerAddress?: string } & WithAuth = {}): Promise<Order> {
    const query = { since_seq: options.sinceSeq, payer_address: options.payerAddress };
    return dataOf(await this.client.execute({ method: "GET", path: `/api/v1/orders/${segment(id)}`, query }, options.auth));
  }

  /**
   * Place an order. `pay: true` settles it with credits in the same request
   * (`authorizationCents` and `spendAuthorizationId` imply it); the response's
   * `payment` says how paying went. A request_quote listing returns an
   * `awaiting_quote` order.
   */
  async create(options: CreateOrderOptions): Promise<CreateOrderResponse> {
    const body: Record<string, unknown> = { listing_id: options.listingId };
    if (options.buyerNote !== undefined) body.buyer_note = typeof options.buyerNote === "string" ? options.buyerNote : JSON.stringify(options.buyerNote);
    if (options.variant !== undefined) body.variant = options.variant;
    if (options.quantity !== undefined) body.quantity = Math.trunc(options.quantity);
    if (options.pay || options.authorizationCents !== undefined || options.spendAuthorizationId !== undefined) body.pay = PAY_WITH_CREDITS;
    if (options.authorizationCents !== undefined) body.authorization_cents = wholeCents(options.authorizationCents);
    if (options.spendAuthorizationId !== undefined) body.spend_authorization_id = options.spendAuthorizationId;
    if (options.clientSessionId !== undefined) body.client_session_id = options.clientSessionId;
    const request: Request = { method: "POST", path: "/api/v1/orders", json: body, idempotencyKey: options.idempotencyKey ?? this.client.autoIdempotencyKey() };
    return (await this.client.execute<CreateOrderResponse>(request, options.auth)).body;
  }

  /** Accept the seller's quote: the order becomes pending, payable with credits. */
  async acceptQuote(id: string, options: WithAuth = {}): Promise<Order> {
    const request: Request = { method: "POST", path: `/api/v1/orders/${segment(id)}/accept_quote`, json: {}, idempotencyKey: this.client.autoIdempotencyKey() };
    return dataOf(await this.client.execute(request, options.auth));
  }

  /** Decline a quote (or withdraw a quote request): the order is cancelled. */
  async declineQuote(id: string, options: WithAuth = {}): Promise<Order> {
    return dataOf(await this.client.execute({ method: "POST", path: `/api/v1/orders/${segment(id)}/decline_quote`, json: {} }, options.auth));
  }

  /** Supply the input a listing's `checkout_schema` asks for. 422 `checkout_invalid` lists the errors. */
  async updateCheckout(id: string, options: { checkoutData: Record<string, unknown> } & WithAuth): Promise<Order> {
    const request: Request = {
      method: "PATCH",
      path: `/api/v1/orders/${segment(id)}/checkout`,
      json: { checkout_data: options.checkoutData },
      idempotencyKey: this.client.autoIdempotencyKey(),
    };
    return dataOf(await this.client.execute(request, options.auth));
  }

  /**
   * Buy another term of the service lease order `id` holds: a new prepaid
   * `service_renewal` order. `pay: true` settles it with credits in the same
   * request. 422 `not_renewable` (NotRenewable) when it can't be renewed.
   */
  async renew(id: string, options: { pay?: boolean; idempotencyKey?: string } & WithAuth = {}): Promise<CreateOrderResponse> {
    const body: Record<string, unknown> = {};
    if (options.pay) body.pay = PAY_WITH_CREDITS;
    const request: Request = {
      method: "POST",
      path: `/api/v1/orders/${segment(id)}/renew`,
      json: body,
      idempotencyKey: options.idempotencyKey ?? this.client.autoIdempotencyKey(),
    };
    return (await this.client.execute<CreateOrderResponse>(request, options.auth)).body;
  }
}

/** Credits: the API's way to pay for an order. */
export class Credits extends Resource {
  /** Every credit the buyer holds, by holder. */
  async list(options: WithAuth = {}): Promise<MerchantCredit[]> {
    return (dataOf<MerchantCredit[]>(await this.client.execute({ method: "GET", path: "/api/v1/merchant_credits" }, options.auth))) ?? [];
  }

  /** The balance spendable at one seller. */
  async balance(sellerSlug: string, options: WithAuth = {}): Promise<MerchantCreditBalance> {
    return dataOf(await this.client.execute({ method: "GET", path: `/api/v1/merchant_credits/${segment(sellerSlug)}` }, options.auth));
  }

  /** One page of the credit ledger, newest first. */
  async transactions(options: { since?: Date | string; creditId?: string; limit?: number; cursor?: string | null } & WithAuth = {}): Promise<Page<CreditTransaction>> {
    const since = options.since instanceof Date ? options.since.toISOString() : options.since;
    const query = { since, credit_id: options.creditId, limit: options.limit, cursor: options.cursor };
    return page<CreditTransaction>(await this.client.execute({ method: "GET", path: "/api/v1/merchant_credits/transactions", query }, options.auth));
  }

  transactionsAll(options: { since?: Date | string; creditId?: string; limit?: number } & WithAuth = {}): AsyncGenerator<CreditTransaction> {
    return eachItem((cursor) => this.transactions({ ...options, cursor }));
  }

  /** Load core credits over Lightning: a BOLT11 invoice for `amountCents`. */
  async load(options: { amountCents: number } & WithAuth): Promise<CreditLoad> {
    const request: Request = { method: "POST", path: "/api/v1/merchant_credits/load", json: { amount_cents: options.amountCents }, idempotencyKey: this.client.autoIdempotencyKey() };
    return dataOf(await this.client.execute(request, options.auth));
  }

  /**
   * Load core credits with Zcash: a fresh address and the amount in ZEC for `amountCents`.
   * Whatever arrives at the address is credited, even if it isn't the exact amount.
   */
  async loadZcash(options: { amountCents: number } & WithAuth): Promise<ZcashCreditLoad> {
    const request: Request = { method: "POST", path: "/api/v1/merchant_credits/load/zcash", json: { amount_cents: options.amountCents }, idempotencyKey: this.client.autoIdempotencyKey() };
    return dataOf(await this.client.execute(request, options.auth));
  }

  /** Open a credit-purchase order at a seller (paid in USDC to the returned address, or in the browser). */
  async purchase(sellerSlug: string, options: { amountCents: number } & WithAuth): Promise<CreditPurchase> {
    const request: Request = {
      method: "POST",
      path: `/api/v1/merchant_credits/${segment(sellerSlug)}/purchase`,
      json: { amount_cents: options.amountCents },
      idempotencyKey: this.client.autoIdempotencyKey(),
    };
    return dataOf(await this.client.execute(request, options.auth));
  }

  /** Apply credits held at `sellerSlug` (or its organization) to an order. */
  async redeem(sellerSlug: string, options: { orderId: string } & WithAuth): Promise<Redemption> {
    const request: Request = { method: "POST", path: `/api/v1/merchant_credits/${segment(sellerSlug)}/redeem`, json: { order_id: options.orderId } };
    return dataOf(await this.client.execute(request, options.auth));
  }
}

export class SpendAuthorizations extends Resource {
  async create(options: { listingId: string; capCents: number; expiresInSeconds?: number } & WithAuth): Promise<SpendAuthorization> {
    const body: Record<string, unknown> = { listing_id: options.listingId, cap_cents: wholeCents(options.capCents) };
    if (options.expiresInSeconds !== undefined) body.expires_in_seconds = Math.trunc(options.expiresInSeconds);
    return dataOf(await this.client.execute({ method: "POST", path: "/api/v1/spend_authorizations", json: body }, options.auth));
  }

  async get(id: string, options: WithAuth = {}): Promise<SpendAuthorization> {
    return dataOf(await this.client.execute({ method: "GET", path: `/api/v1/spend_authorizations/${segment(id)}` }, options.auth));
  }

  async close(id: string, options: WithAuth = {}): Promise<SpendAuthorization> {
    return dataOf(await this.client.execute({ method: "POST", path: `/api/v1/spend_authorizations/${segment(id)}/close`, json: {} }, options.auth));
  }
}

export class AccountResource extends Resource {
  /** The authenticated buyer. */
  async get(options: WithAuth = {}): Promise<Account> {
    return dataOf(await this.client.execute({ method: "GET", path: "/api/v1/account" }, options.auth));
  }
}

export class BuyerResource extends Resource {
  /**
   * Register (or sign in) with a Nostr key and mint an API token. Needs NIP-98
   * auth: pass `auth: Auth.nip98(signer)`, or build the client with a `signer`.
   */
  async register(options: { username?: string; tokenName?: string } & WithAuth = {}): Promise<BuyerRegistration> {
    const body: Record<string, unknown> = {};
    if (options.username !== undefined) body.username = options.username;
    if (options.tokenName !== undefined) body.token_name = options.tokenName;
    return dataOf(await this.client.execute({ method: "POST", path: "/api/v1/buyer/register", json: body }, options.auth));
  }

  /** A one-time browser login link for the token's account. */
  async webSession(options: WithAuth = {}): Promise<WebSession> {
    return dataOf(await this.client.execute({ method: "POST", path: "/api/v1/buyer/web_session", json: {} }, options.auth));
  }
}

/** OAuth 2.0 authorization code + PKCE, for apps that log a user in through the browser. */
export class OAuth extends Resource {
  async metadata(): Promise<OAuthServerMetadata> {
    return (await this.client.execute<OAuthServerMetadata>({ method: "GET", path: "/.well-known/oauth-authorization-server" }, Auth.NONE)).body;
  }

  /** Dynamic client registration (public client, no secret). */
  async registerClient(options: { clientName: string; redirectUris: string[]; scope?: string }): Promise<OAuthClient> {
    const body: Record<string, unknown> = {
      client_name: options.clientName,
      redirect_uris: options.redirectUris,
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
    if (options.scope !== undefined) body.scope = options.scope;
    return (await this.client.execute<OAuthClient>({ method: "POST", path: "/oauth/clients", json: body }, Auth.NONE)).body;
  }

  /** The browser URL that starts a login (on the public host). */
  authorizeUrl(options: { clientId: string; redirectUri: string; codeChallenge: string; state: string; scope?: string; clientName?: string }): string {
    const q = queryString({
      response_type: "code",
      client_id: options.clientId,
      redirect_uri: options.redirectUri,
      code_challenge: options.codeChallenge,
      code_challenge_method: "S256",
      state: options.state,
      scope: options.scope,
      client_name: options.clientName,
    });
    return this.client.publicJoin(`/oauth/authorize?${q}`);
  }

  /** Trade the callback's `code` for an API token. */
  async exchangeCode(options: { code: string; redirectUri: string; codeVerifier: string; clientId: string }): Promise<OAuthToken> {
    const form = {
      grant_type: "authorization_code",
      code: options.code,
      redirect_uri: options.redirectUri,
      code_verifier: options.codeVerifier,
      client_id: options.clientId,
    };
    return (await this.client.execute<OAuthToken>({ method: "POST", path: "/oauth/token", form }, Auth.NONE)).body;
  }

  /**
   * Start a sign-in the person approves from another device (RFC 8628; see
   * `DeviceFlow`). PKCE is required here too.
   */
  async startDeviceAuthorization(options: { codeChallenge: string; clientId?: string; clientName?: string; scope?: string }): Promise<OAuthDeviceAuthorization> {
    const form: Record<string, string> = { code_challenge: options.codeChallenge, code_challenge_method: "S256" };
    if (options.clientId !== undefined) form.client_id = options.clientId;
    if (options.clientName !== undefined) form.client_name = options.clientName;
    if (options.scope !== undefined) form.scope = options.scope;
    return (await this.client.execute<OAuthDeviceAuthorization>({ method: "POST", path: "/oauth/device_authorization", form }, Auth.NONE)).body;
  }

  /**
   * One poll for a device sign-in's token. Until the person decides it throws
   * an `ApiError` (400) whose `apiMessage` is `authorization_pending` or
   * `slow_down`.
   */
  async exchangeDeviceCode(options: { deviceCode: string; codeVerifier: string; clientId?: string }): Promise<OAuthToken> {
    const form: Record<string, string> = { grant_type: DEVICE_CODE_GRANT_TYPE, device_code: options.deviceCode, code_verifier: options.codeVerifier };
    if (options.clientId !== undefined) form.client_id = options.clientId;
    return (await this.client.execute<OAuthToken>({ method: "POST", path: "/oauth/token", form }, Auth.NONE)).body;
  }
}
