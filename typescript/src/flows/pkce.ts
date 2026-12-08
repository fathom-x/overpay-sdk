import { OAuthStateMismatch } from "../errors.ts";
import type { OAuthToken } from "../models.ts";

/** base64url without padding (RFC 4648 section 5), as PKCE wants it. */
export function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * One PKCE session (RFC 7636, `S256` only): the verifier (kept secret), the
 * challenge (sent to the authorization server) and an opaque state.
 */
export class Pkce {
  readonly verifier: string;
  readonly challenge: string;
  readonly state: string;
  readonly method = "S256";

  private constructor(verifier: string, challenge: string, state: string) {
    this.verifier = verifier;
    this.challenge = challenge;
    this.state = state;
  }

  static async generate(): Promise<Pkce> {
    const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
    return Pkce.from(base64Url(random(32)), base64Url(random(16)));
  }

  static async from(verifier: string, state: string): Promise<Pkce> {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    return new Pkce(verifier, base64Url(digest), state);
  }

  toJSON(): object {
    return { challenge: this.challenge, state: this.state, verifier: "[redacted]" };
  }
}

/** What a PKCE flow needs of the client. */
export interface PkceOAuth {
  registerClient(options: { clientName: string; redirectUris: string[]; scope?: string }): Promise<{ client_id: string }>;
  authorizeUrl(options: { clientId: string; redirectUri: string; codeChallenge: string; state: string; scope?: string }): string;
  exchangeCode(options: { code: string; redirectUri: string; codeVerifier: string; clientId: string }): Promise<OAuthToken>;
}

/**
 * The OAuth authorization-code + PKCE flow, minus the browser: register a
 * client, send the user to `authorizeUrl`, and once the browser comes back to
 * `redirectUri` with `code` and `state`, `finish` trades them for an API
 * token. Listening on the redirect URI is the caller's job.
 */
export class PkceFlow {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly scope: string;
  readonly pkce: Pkce;
  readonly authorizeUrl: string;
  private readonly oauth: PkceOAuth;

  private constructor(oauth: PkceOAuth, clientId: string, redirectUri: string, scope: string, pkce: Pkce) {
    this.oauth = oauth;
    this.clientId = clientId;
    this.redirectUri = redirectUri;
    this.scope = scope;
    this.pkce = pkce;
    this.authorizeUrl = oauth.authorizeUrl({ clientId, redirectUri, codeChallenge: pkce.challenge, state: pkce.state, scope });
  }

  static async start(oauth: PkceOAuth, options: { clientName: string; redirectUri: string; scope?: string }): Promise<PkceFlow> {
    const scope = options.scope ?? "wallet";
    const registration = await oauth.registerClient({ clientName: options.clientName, redirectUris: [options.redirectUri], scope });
    return PkceFlow.resume(oauth, { clientId: registration.client_id, redirectUri: options.redirectUri, scope });
  }

  /** A flow for an already-registered client. */
  static async resume(oauth: PkceOAuth, options: { clientId: string; redirectUri: string; scope?: string; pkce?: Pkce }): Promise<PkceFlow> {
    return new PkceFlow(oauth, options.clientId, options.redirectUri, options.scope ?? "wallet", options.pkce ?? (await Pkce.generate()));
  }

  /** Trade the callback's `code` for an API token; `state` must be this flow's. */
  async finish(options: { code: string; state: string }): Promise<OAuthToken> {
    if (options.state !== this.pkce.state) throw new OAuthStateMismatch("OAuth state mismatch");
    return this.oauth.exchangeCode({ code: options.code, redirectUri: this.redirectUri, codeVerifier: this.pkce.verifier, clientId: this.clientId });
  }
}
