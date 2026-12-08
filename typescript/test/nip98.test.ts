import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { schnorr } from "@noble/curves/secp256k1.js";
import { InvalidKey, KIND, Nip98Signer } from "../src/nip98.ts";
import { fakeSchnorr } from "./helper.ts";

// x-coordinate of the secp256k1 generator G: the public key of secret key 1.
const GENERATOR_X = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";

test("event shape with a fake backend", async () => {
  const signer = new Nip98Signer(`0x${"ab".repeat(32)}`, fakeSchnorr);
  const event = await signer.event({ url: "https://overpay.example/api/v1/buyer/register", method: "post", body: '{"a":1}', createdAt: 1_700_000_000 });
  assert.equal(event.kind, KIND);
  assert.deepEqual(event.tags, [["u", "https://overpay.example/api/v1/buyer/register"], ["method", "POST"], ["payload", createHash("sha256").update('{"a":1}').digest("hex")]]);
  const expectedId = createHash("sha256").update(JSON.stringify([0, signer.pubkey, 1_700_000_000, KIND, event.tags, ""])).digest("hex");
  assert.equal(event.id, expectedId);
  assert.equal(event.sig.length, 128);
  const header = await signer.signNip98({ url: "https://x/y", method: "GET", body: null });
  assert.match(header, /^Nostr [A-Za-z0-9+/=]+$/);
  assert.ok(!JSON.stringify(signer).includes("ab".repeat(32)));
  assert.throws(() => new Nip98Signer("abc", fakeSchnorr), InvalidKey);
});

test("@noble/curves signs events that verify", async () => {
  const signer = new Nip98Signer(`${"00".repeat(31)}01`, schnorr);
  assert.equal(signer.pubkey, GENERATOR_X);
  const body = '{"listing_id":"L1"}';
  const event = await signer.event({ url: "https://overpay.example/api/v1/orders", method: "post", body });
  assert.equal(Object.fromEntries(event.tags).payload, createHash("sha256").update(body).digest("hex"));
  const hex = (s: string) => Uint8Array.from(Buffer.from(s, "hex"));
  assert.ok(schnorr.verify(hex(event.sig), hex(event.id), hex(event.pubkey)));
  const tampered = (event.id[0] === "0" ? "1" : "0") + event.id.slice(1);
  assert.ok(!schnorr.verify(hex(event.sig), hex(tampered), hex(event.pubkey)));
  assert.throws(() => new Nip98Signer("ff".repeat(32), schnorr).pubkey, InvalidKey);
});
