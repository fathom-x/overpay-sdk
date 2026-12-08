import type { AuthLike } from "../auth.ts";
import type { Client } from "../client.ts";
import { NotSettled } from "../errors.ts";
import { PaymentOutcomeStatus } from "../generated.ts";
import type { CreateOrderResponse, SpendAuthorization } from "../models.ts";
import type { WaitEvent, WaitOptions } from "./waiter.ts";

/**
 * A spend authorization in use: open it, place each turn's order under it,
 * close it when done. The marketplace sizes each turn's authorization to
 * what is left of the cap and the seller captures actual cost, so closing
 * never has money to return.
 *
 *     const session = await client.spendSession({ listingId, capCents: 500 });
 *     await session.turn({ buyerNote: { model: "default", messages } }, (d) => process.stdout.write(d));
 *     await session.close();
 */
export class SpendSession {
  authorization: SpendAuthorization;
  private readonly client: Client;
  private readonly auth: AuthLike;

  constructor(client: Client, authorization: SpendAuthorization, auth?: AuthLike) {
    this.client = client;
    this.authorization = authorization;
    this.auth = auth;
  }

  static async open(client: Client, options: { listingId: string; capCents: number; expiresInSeconds?: number; auth?: AuthLike }): Promise<SpendSession> {
    const authorization = await client.spendAuthorizations.create(options);
    return new SpendSession(client, authorization, options.auth);
  }

  get id(): string {
    return this.authorization.id;
  }

  get listingId(): string {
    return this.authorization.listing_id;
  }

  get remainingCents(): number {
    return this.authorization.remaining_cents;
  }

  /**
   * Place (and pay for) one order under the cap. An exhausted cap throws
   * SpendAuthorizationError (`authorization_exhausted`, with `remaining_cents`
   * in its details).
   */
  order(options: { buyerNote?: string | object; variant?: string; clientSessionId?: string; idempotencyKey?: string } = {}): Promise<CreateOrderResponse> {
    return this.client.orders.create({ ...options, listingId: this.listingId, spendAuthorizationId: this.id, auth: this.auth });
  }

  /** Place, pay and wait for one turn, streaming its output to `onDelta` when given. */
  async turn(
    options: { buyerNote?: string | object; variant?: string; clientSessionId?: string } & WaitOptions = {},
    onDelta?: (delta: string) => unknown,
  ): Promise<WaitEvent> {
    const { buyerNote, variant, clientSessionId, ...waitOptions } = options;
    const created = await this.order({ buyerNote, variant, clientSessionId });
    const status = created.payment?.status;
    if (status !== PaymentOutcomeStatus.FULLY_PAID && status !== PaymentOutcomeStatus.ALREADY_PAID) {
      throw new NotSettled({ orderId: created.data.id, paymentStatus: status ?? "unpaid", apiMessage: created.payment?.error ?? null, order: created.data });
    }
    const waiter = this.client.wait(created.data.id, { ...waitOptions, auth: this.auth });
    return onDelta ? waiter.stream(onDelta) : waiter.wait();
  }

  /** Re-read what is spent and what is left. */
  async refresh(): Promise<SpendAuthorization> {
    this.authorization = await this.client.spendAuthorizations.get(this.id, { auth: this.auth });
    return this.authorization;
  }

  async close(): Promise<SpendAuthorization> {
    this.authorization = await this.client.spendAuthorizations.close(this.id, { auth: this.auth });
    return this.authorization;
  }
}
