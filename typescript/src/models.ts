/**
 * The API's objects, typed from the spec (`schema.ts`, generated), and the
 * small questions a buyer asks of them. Objects are the JSON exactly as the
 * API sent it: fields this SDK doesn't know yet are still there.
 */
import type { components } from "./schema.ts";
import { FulfillmentStatus, PaymentStatus, PricingMode, ServiceLeaseStatus, TerminalFulfillmentStatuses } from "./generated.ts";

type S = components["schemas"];

export type Listing = S["Listing"];
export type ListingVariant = S["ListingVariant"];
export type Seller = S["Seller"];
export type Order = S["Order"];
export type Quote = S["Quote"];
export type Checkout = S["Checkout"];
export type ServiceLease = NonNullable<S["ServiceLease"]>;
export type Rejection = NonNullable<S["Rejection"]>;
export type PaymentOutcome = S["PaymentOutcome"];
export type CreateOrderResponse = S["CreateOrderResponse"];
export type SpendAuthorization = S["SpendAuthorization"];
export type MerchantCredit = S["MerchantCredit"];
export type MerchantCreditBalance = S["MerchantCreditBalance"];
export type CreditTransaction = S["MerchantCreditTransaction"];
export type CreditLoad = S["CreditLoad"];
export type ZcashCreditLoad = S["ZcashCreditLoad"];
export type CreditPurchase = S["CreditPurchase"];
export type Redemption = S["Redemption"];
export type Account = S["Account"];
export type BuyerRegistration = S["BuyerRegistration"];
export type WebSession = S["WebSession"];
export type OAuthServerMetadata = S["OAuthServerMetadata"];
export type OAuthClient = S["OAuthClient"];
export type OAuthToken = S["OAuthToken"];
export type OAuthDeviceAuthorization = S["OAuthDeviceAuthorization"];
export type ApiErrorBody = S["Error"];

// Orders ---------------------------------------------------------------

/** Delivered, failed, cancelled or rejected: nothing more will happen. */
export function isTerminal(order: Pick<Order, "fulfillment_status">): boolean {
  return (TerminalFulfillmentStatuses as readonly string[]).includes(order.fulfillment_status);
}

export function isDelivered(order: Pick<Order, "fulfillment_status">): boolean {
  return order.fulfillment_status === FulfillmentStatus.DELIVERED;
}

export function isPaid(order: Pick<Order, "payment_status">): boolean {
  return order.payment_status === PaymentStatus.PAID;
}

/** Pending: credits can still be applied. */
export function isPayable(order: Pick<Order, "payment_status">): boolean {
  return order.payment_status === PaymentStatus.PENDING;
}

export function isAwaitingQuote(order: Pick<Order, "payment_status">): boolean {
  return order.payment_status === PaymentStatus.AWAITING_QUOTE;
}

export function isQuoteDeclined(order: Pick<Order, "quote">): boolean {
  return order.quote?.declined === true;
}

export function isCheckoutComplete(order: Pick<Order, "checkout">): boolean {
  return order.checkout ? order.checkout.complete : true;
}

/** The deliverable is a file (`delivered_content_url`) rather than inline. */
export function isOffloaded(order: Pick<Order, "delivered_content" | "delivered_content_url">): boolean {
  return (order.delivered_content === null || order.delivered_content === undefined) && !!order.delivered_content_url;
}

/** `delivered_content` parsed as JSON when it is an object or array, else null. */
export function deliveredJson(order: Pick<Order, "delivered_content">): unknown {
  const text = order.delivered_content;
  if (typeof text !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

// Listings -------------------------------------------------------------

export function isMetered(listing: Pick<Listing, "pricing_mode">): boolean {
  return listing.pricing_mode === PricingMode.METERED;
}

/** The seller prices the order first: order, wait for the quote, accept it, pay. */
export function isRequestQuote(listing: Pick<Listing, "listing_type">): boolean {
  return listing.listing_type === "request_quote";
}

/** Whether the listing wants buyer input (a shipping address, say) before payment. */
export function isCheckoutRequired(listing: Listing): boolean {
  const raw = listing as Listing & { checkout_required?: boolean };
  if (raw.checkout_required !== undefined) return !!raw.checkout_required;
  const schema = listing.checkout_schema;
  return !!schema && typeof schema === "object" && Object.keys(schema).length > 0;
}

/** An active variant by key. */
export function variantOf(listing: Listing, key: string): ListingVariant | undefined {
  return (listing.variants ?? []).find((v) => v.key === key);
}

/**
 * [min, max] authorization in cents for a metered listing, a variant's own
 * bounds overriding the listing's per side.
 */
export function authorizationBounds(listing: Listing, variantKey?: string): [number | null, number | null] {
  const v = variantKey ? variantOf(listing, variantKey) : undefined;
  return [
    v?.min_authorization_cents ?? listing.min_authorization_cents ?? null,
    v?.max_authorization_cents ?? listing.max_authorization_cents ?? null,
  ];
}

// Service leases ---------------------------------------------------------

/** Running, and so extended in place by a renewal. */
export function isLeaseLive(lease: Pick<ServiceLease, "status">): boolean {
  return lease.status === ServiceLeaseStatus.ACTIVE || lease.status === ServiceLeaseStatus.EXPIRING;
}
