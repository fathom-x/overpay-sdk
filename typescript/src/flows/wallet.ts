import type { AuthLike } from "../auth.ts";
import type { Client } from "../client.ts";
import type { CreditLoad, CreditPurchase, CreditTransaction, MerchantCredit, MerchantCreditBalance, Order } from "../models.ts";

/** The marketplace checks pending payments about once a minute. */
export const LOAD_POLL_MS = 5000;
export const LOAD_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * The buyer's credit balances as a wallet: what is held, what moved, and how
 * to top up. Crypto never passes through this SDK: a load returns an invoice
 * or an address for the app to pay from its own wallet, and `waitForLoad`
 * watches the marketplace notice it.
 */
export class Wallet {
  private readonly client: Client;
  private readonly auth: AuthLike;

  constructor(client: Client, auth?: AuthLike) {
    this.client = client;
    this.auth = auth;
  }

  /** Every credit held, by holder. */
  balances(): Promise<MerchantCredit[]> {
    return this.client.credits.list({ auth: this.auth });
  }

  /** The core marketplace credit (organization-held, `core: true`), or null. */
  async core(): Promise<MerchantCredit | null> {
    return (await this.balances()).find((c) => (c as { core?: boolean }).core === true) ?? null;
  }

  /** Core credits in cents (0 when none are held). */
  async coreBalanceCents(): Promise<number> {
    return (await this.core())?.balance_cents ?? 0;
  }

  /** What can be spent at one seller (its organization's balance when it is in one). */
  balanceAt(sellerSlug: string): Promise<MerchantCreditBalance> {
    return this.client.credits.balance(sellerSlug, { auth: this.auth });
  }

  /** The ledger, newest first. */
  ledger(options: { since?: Date | string; creditId?: string } = {}): AsyncGenerator<CreditTransaction> {
    return this.client.credits.transactionsAll({ ...options, auth: this.auth });
  }

  /** A Lightning invoice (`bolt11`) for `amountCents` of core credits; then `waitForLoad(load.order_id)`. */
  loadCore(amountCents: number): Promise<CreditLoad> {
    return this.client.credits.load({ amountCents, auth: this.auth });
  }

  /** A credit-purchase order at a seller; pay it, then `waitForLoad(purchase.order_id)`. */
  buySellerCredits(sellerSlug: string, amountCents: number): Promise<CreditPurchase> {
    return this.client.credits.purchase(sellerSlug, { amountCents, auth: this.auth });
  }

  /** Poll a load or purchase order until it is paid, expired or cancelled; the last snapshot on timeout. */
  async waitForLoad(orderId: string, options: { pollMs?: number; timeoutMs?: number } = {}): Promise<Order> {
    const pollMs = options.pollMs ?? LOAD_POLL_MS;
    const timeoutMs = options.timeoutMs ?? LOAD_TIMEOUT_MS;
    const start = this.client.now();
    for (;;) {
      const order = await this.client.orders.get(orderId, { auth: this.auth });
      if (["paid", "expired", "cancelled"].includes(order.payment_status)) return order;
      const elapsed = this.client.now() - start;
      if (elapsed >= timeoutMs) return order;
      await this.client.sleep(Math.min(pollMs, timeoutMs - elapsed));
    }
  }
}
