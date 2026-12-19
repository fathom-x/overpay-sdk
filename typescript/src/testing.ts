/**
 * Test support for code built on this SDK (Node only): a fake marketplace that
 * answers every buyer operation from the contract fixtures the real
 * marketplace's tests pin, over a real socket.
 *
 *     import { FakeOverpay } from "@overpay/sdk/testing";
 *     const fake = await FakeOverpay.start();
 *     const client = new Client({ baseUrl: fake.url, token: "t" });
 *     fake.stub("GET", "/api/v1/orders/abc", { status: 200, body: { data: { ... } } });
 *     ...
 *     await fake.stop();
 */
import { readFileSync, existsSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { OPERATIONS } from "./generated.ts";

export const FIXTURE_DIR = fileURLToPath(new URL("../spec/fixtures/", import.meta.url));

/** A contract fixture by stem (`orders_show_partial`), parsed. */
export function fixture<T = any>(stem: string): T {
  return JSON.parse(readFileSync(`${FIXTURE_DIR}${stem}.json`, "utf8")) as T;
}

/** `{ "orders_show_partial.json": { operation: "getOrder", status: 200 }, ... }` */
export function fixtureIndex(): Record<string, { operation: string; status: number }> {
  return fixture("index");
}

/** The fixture each buyer operation answers with when nothing is stubbed. */
export const DEFAULT_FIXTURES: Readonly<Record<string, string>> = {
  listListings: "listings_index", getListing: "listings_show_variants", getSeller: "sellers_show",
  listOrders: "orders_index", createOrder: "orders_create_paid", getOrder: "orders_show_delivered",
  createSpendAuthorization: "spend_authorization_create", getSpendAuthorization: "spend_authorization_show",
  closeSpendAuthorization: "spend_authorization_close", listMerchantCredits: "merchant_credits_index",
  listMerchantCreditTransactions: "merchant_credit_transactions", loadCoreCredits: "merchant_credits_load",
  loadCoreCreditsZcash: "merchant_credits_load_zcash",
  getMerchantCreditBalance: "merchant_credits_show", purchaseMerchantCredits: "merchant_credit_purchase",
  redeemMerchantCredits: "merchant_credits_redeem", getAccount: "account_show",
  registerBuyer: "buyer_register", createWebSession: "web_session", getOAuthMetadata: "oauth_metadata",
  registerOAuthClient: "oauth_client", exchangeOAuthToken: "oauth_token",
  startDeviceAuthorization: "oauth_device_authorization",
  acceptQuote: "orders_accept_quote", declineQuote: "orders_show_quote_declined",
  updateCheckout: "orders_checkout", renewServiceLease: "orders_renew_extended",
};

/** One request the fake received. */
export interface Received {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: string;
  json(): any;
}

export interface Answer {
  status?: number;
  /** An object (sent as JSON) or a string (sent as is). */
  body?: unknown;
  headers?: Record<string, string>;
}

type Responder = (received: Received) => Answer | Promise<Answer>;

/**
 * A fake marketplace. Unstubbed buyer operations answer with the canonical
 * fixture for their success status; `stub` overrides a method and path.
 * Several stubs for one route answer in order, each once, the newest staying
 * for every request after it.
 */
export class FakeOverpay {
  readonly requests: Received[] = [];
  private readonly stubs = new Map<string, { responder: Responder; used: boolean }[]>();
  private server: Server | null = null;
  url = "";

  static async start(): Promise<FakeOverpay> {
    const fake = new FakeOverpay();
    await fake.listen();
    return fake;
  }

  async listen(host = "127.0.0.1"): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, host, resolve));
    const { port } = this.server.address() as AddressInfo;
    this.url = `http://${host}:${port}`;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }

  stub(method: string, path: string, answer: Answer | Responder, options: { times?: number } = {}): this {
    const responder: Responder = typeof answer === "function" ? answer : () => answer;
    const key = `${method.toUpperCase()} ${path}`;
    const list = this.stubs.get(key) ?? [];
    for (let i = 0; i < (options.times ?? 1); i += 1) list.push({ responder, used: false });
    this.stubs.set(key, list);
    return this;
  }

  clear(): void {
    this.requests.length = 0;
    this.stubs.clear();
  }

  get lastRequest(): Received | undefined {
    return this.requests[this.requests.length - 1];
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const url = new URL(req.url ?? "/", "http://fake");
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v ?? "");
    const body = Buffer.concat(chunks).toString("utf8");
    const received: Received = {
      method: req.method ?? "GET",
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers,
      body,
      json: () => (body === "" ? null : JSON.parse(body)),
    };
    this.requests.push(received);
    const answer = await this.answer(received);
    const payload = typeof answer.body === "string" ? answer.body : answer.body === undefined ? "" : JSON.stringify(answer.body);
    res.writeHead(answer.status ?? 200, { "content-type": "application/json", ...lower(answer.headers ?? {}) });
    res.end(payload);
  }

  private answer(received: Received): Answer | Promise<Answer> {
    const list = this.stubs.get(`${received.method} ${received.path}`);
    if (list && list.length) {
      while (list.length > 1 && list[0].used) list.shift();
      list[0].used = true;
      return list[0].responder(received);
    }
    const op = Object.values(OPERATIONS).find((o) => o.method === received.method && pathMatches(o.path, received.path));
    if (!op) return { status: 404, body: { error: `no route for ${received.method} ${received.path}`, code: "not_found" } };
    const stem = DEFAULT_FIXTURES[op.id];
    if (!stem || !existsSync(`${FIXTURE_DIR}${stem}.json`)) {
      return { status: 500, body: { error: `no default fixture for ${op.id}`, code: "upstream_error" } };
    }
    return { status: fixtureIndex()[`${stem}.json`]?.status ?? 200, body: fixture(stem) };
  }
}

function lower(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
}

function pathMatches(template: string, path: string): boolean {
  const pattern = new RegExp(`^${template.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\\?\{[^}]+\\?\}/g, "[^/]+")}$`);
  return pattern.test(path);
}
