/**
 * NIP-98 HTTP auth (kind 27235) signing, for `Auth.nip98` and
 * `Auth.bearerSigned`. Bring your own BIP-340 Schnorr implementation; the one
 * in `@noble/curves` fits as it is:
 *
 *     import { schnorr } from "@noble/curves/secp256k1.js";
 *     import { Nip98Signer } from "@overpay/sdk/nip98";
 *     const signer = new Nip98Signer(process.env.NOSTR_SECRET_HEX!, schnorr);
 *     const client = new Client({ baseUrl, signer });
 */
import type { Nip98Signer as Signer } from "./auth.ts";
import { SignError } from "./errors.ts";

export const KIND = 27235;

/** A BIP-340 Schnorr backend: 32-byte x-only public keys and 64-byte signatures. */
export interface SchnorrBackend {
  getPublicKey(secretKey: Uint8Array): Uint8Array;
  sign(message: Uint8Array, secretKey: Uint8Array): Uint8Array;
}

export class InvalidKey extends SignError {
  override name = "InvalidKey";
}

export interface Nip98Event {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const fromHex = (s: string) => Uint8Array.from(s.match(/../g)!, (b) => parseInt(b, 16));

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
}

/** Signs NIP-98 events for one secp256k1 secret key (64 hex characters, `0x` optional). */
export class Nip98Signer implements Signer {
  readonly backend: SchnorrBackend;
  readonly #secret: Uint8Array;
  #pubkey: string | null = null;

  constructor(secretKeyHex: string, backend: SchnorrBackend) {
    const h = String(secretKeyHex).trim().replace(/^0x/, "");
    if (!/^[0-9a-fA-F]{64}$/.test(h)) throw new InvalidKey("secret key must be 32 bytes of hex");
    this.#secret = fromHex(h);
    this.backend = backend;
  }

  /** The x-only public key, hex. */
  get pubkey(): string {
    if (this.#pubkey === null) {
      try {
        this.#pubkey = hex(this.backend.getPublicKey(this.#secret));
      } catch (e) {
        throw new InvalidKey(`not a valid secp256k1 secret key: ${(e as Error).message}`);
      }
    }
    return this.#pubkey;
  }

  /** The signed event. `body` is the exact request bytes (its sha256 rides as the `payload` tag). */
  async event(request: { url: string; method: string; body?: Uint8Array | string | null; createdAt?: number }): Promise<Nip98Event> {
    const createdAt = request.createdAt ?? Math.floor(Date.now() / 1000);
    const tags: string[][] = [["u", String(request.url)], ["method", request.method.toUpperCase()]];
    const body = typeof request.body === "string" ? new TextEncoder().encode(request.body) : request.body;
    if (body) tags.push(["payload", hex(await sha256(body))]);
    const pubkey = this.pubkey;
    const serialized = JSON.stringify([0, pubkey, createdAt, KIND, tags, ""]);
    const id = await sha256(new TextEncoder().encode(serialized));
    const sig = hex(this.backend.sign(id, this.#secret));
    return { id: hex(id), pubkey, created_at: createdAt, kind: KIND, tags, content: "", sig };
  }

  /** An `Authorization` header value: `Nostr <base64 event>`. */
  async signNip98(request: { url: string; method: string; body: Uint8Array | null }): Promise<string> {
    const json = JSON.stringify(await this.event(request));
    let binary = "";
    for (const b of new TextEncoder().encode(json)) binary += String.fromCharCode(b);
    return `Nostr ${btoa(binary)}`;
  }

  toJSON(): object {
    return { pubkey: this.#pubkey ? `${this.#pubkey.slice(0, 8)}...` : "?" };
  }
}
