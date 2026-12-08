import { Client, RetryPolicy } from "../src/index.ts";
import { createHash } from "node:crypto";
import type { SchnorrBackend } from "../src/nip98.ts";
import { FakeOverpay, fixture } from "../src/testing.ts";

export interface Harness {
  fake: FakeOverpay;
  client: Client;
  sleeps: number[];
  clock: { t: number };
}

/** A client against a FakeOverpay over a real socket, on a fake clock: sleeps are recorded and advance it. */
export async function startFake(options: Partial<ConstructorParameters<typeof Client>[0]> = {}): Promise<Harness> {
  const fake = await FakeOverpay.start();
  const sleeps: number[] = [];
  const clock = { t: 0 };
  const client = new Client({
    baseUrl: fake.url,
    token: "test-token",
    retryPolicy: new RetryPolicy({ maxAttempts: 3, baseDelayMs: 10, maxDelayMs: 50 }),
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.t += ms;
    },
    now: () => clock.t,
    ...options,
  });
  return { fake, client, sleeps, clock };
}

/** An order snapshot body from a fixture with `data` overrides (`null` deletes). */
export function orderBody(stem = "orders_show_partial", overrides: Record<string, unknown> = {}): any {
  const body = fixture(stem);
  for (const [k, v] of Object.entries(overrides)) {
    if (v === null) delete body.data[k];
    else body.data[k] = v;
  }
  return body;
}

export { fixture };

/** Signs nothing real: deterministic, no secp256k1. */
export const fakeSchnorr: SchnorrBackend = {
  getPublicKey: (secret) => createHash("sha256").update(secret).digest(),
  sign: (message, secret) => {
    const d = createHash("sha256").update(message).update(secret).digest();
    return Buffer.concat([d, d]);
  },
};
