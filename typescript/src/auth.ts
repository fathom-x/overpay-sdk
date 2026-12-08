import { SignError } from "./errors.ts";

/**
 * Anything that can sign a NIP-98 event: given the final URL, the method and
 * the exact body bytes, it returns an `Authorization` header value
 * (`Nostr <base64 event>`). See `Nip98Signer` in `@overpay/sdk/nip98`.
 */
export interface Nip98Signer {
  signNip98(request: { url: string; method: string; body: Uint8Array | null }): string | Promise<string>;
}

export type AuthKind = "none" | "bearer" | "nip98" | "bearer_signed";

/** The header carrying a NIP-98 signature next to a bearer token. */
export const SIGNATURE_HEADER = "X-Nostr-Signature";

/**
 * The credentials for one request. Signatures are made per request and per
 * retry over the final URL and method, and for a request with a body they
 * carry NIP-98's `payload` tag: the sha256 of the exact bytes sent.
 */
export class Auth {
  readonly kind: AuthKind;
  readonly token: string | null;
  readonly signer: Nip98Signer | null;

  private constructor(kind: AuthKind, token: string | null = null, signer: Nip98Signer | null = null) {
    this.kind = kind;
    this.token = token;
    this.signer = signer;
  }

  /** No `Authorization` header (public endpoints: listings, sellers). */
  static readonly NONE = new Auth("none");

  /** An API token: `Authorization: Bearer <token>`. */
  static bearer(token: string): Auth {
    return new Auth("bearer", String(token));
  }

  /** A NIP-98 signature by a Nostr key in `Authorization: Nostr <event>`. */
  static nip98(signer: Nip98Signer): Auth {
    return new Auth("nip98", null, signer);
  }

  /**
   * An API token, plus a NIP-98 signature by the buyer's key in
   * `X-Nostr-Signature`: the keyholder's signed authorization of each request.
   */
  static bearerSigned(token: string, signer: Nip98Signer): Auth {
    return new Auth("bearer_signed", String(token), signer);
  }

  /** Whatever `value` is: an Auth, a token string, a signer, or null. */
  static coerce(value: AuthLike): Auth {
    if (value instanceof Auth) return value;
    if (value === null || value === undefined) return Auth.NONE;
    if (typeof value === "string") return Auth.bearer(value);
    if (typeof value === "object" && typeof (value as Nip98Signer).signNip98 === "function") return Auth.nip98(value);
    throw new TypeError("not an auth: expected an Auth, a token string or a NIP-98 signer");
  }

  /** The headers for `method url` with `body` (the exact bytes sent). */
  async headers(method: string, url: string, body: Uint8Array | null): Promise<Record<string, string>> {
    switch (this.kind) {
      case "none":
        return {};
      case "bearer":
        return { Authorization: this.bearerValue() };
      case "nip98":
        return { Authorization: await this.sign(method, url, body) };
      case "bearer_signed":
        return { Authorization: this.bearerValue(), [SIGNATURE_HEADER]: await this.sign(method, url, body) };
    }
  }

  toString(): string {
    return `Auth(${this.kind})`;
  }

  toJSON(): string {
    return this.toString();
  }

  private bearerValue(): string {
    if (/[\r\n]/.test(this.token ?? "")) throw new SignError("API token must not contain line breaks");
    return `Bearer ${this.token}`;
  }

  private async sign(method: string, url: string, body: Uint8Array | null): Promise<string> {
    try {
      return await this.signer!.signNip98({ url, method, body });
    } catch (e) {
      if (e instanceof SignError) throw e;
      throw new SignError(`nip98 sign: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
  }
}

export type AuthLike = Auth | string | Nip98Signer | null | undefined;
