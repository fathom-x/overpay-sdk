import { ApiError, DeviceSignInFailed } from "../errors.ts";
import type { OAuthDeviceAuthorization, OAuthToken } from "../models.ts";
import { Pkce } from "./pkce.ts";

export const DEVICE_CODE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
/** The `redirect_uri` of the code the approval page shows for pasting. */
export const OOB_REDIRECT_URI = "urn:ietf:wg:oauth:2.0:oob";

/** What a device flow needs of the client. */
export interface DeviceFlowClient {
  readonly oauth: {
    startDeviceAuthorization(options: { codeChallenge: string; clientId?: string; clientName?: string; scope?: string }): Promise<OAuthDeviceAuthorization>;
    exchangeDeviceCode(options: { deviceCode: string; codeVerifier: string; clientId?: string }): Promise<OAuthToken>;
    exchangeCode(options: { code: string; redirectUri: string; codeVerifier: string; clientId: string }): Promise<OAuthToken>;
  };
  readonly sleep: (ms: number) => Promise<void>;
}

/**
 * Signing in from another device (OAuth 2.0 Device Authorization Grant, RFC
 * 8628, with PKCE), for a client that can't receive a browser redirect (over
 * SSH, in a container, run by an agent). `start` asks for a code; show the
 * person `verificationUri` and `userCode` (any device will do), then `wait`
 * polls until they approve. After approving, the page also shows a code to
 * paste back: `finishWithPastedCode` trades it at once. Either way gives one
 * token.
 */
export class DeviceFlow {
  readonly clientId: string;
  readonly pkce: Pkce;
  readonly authorization: OAuthDeviceAuthorization;
  intervalSeconds: number;
  private readonly client: DeviceFlowClient;

  private constructor(client: DeviceFlowClient, clientId: string, pkce: Pkce, authorization: OAuthDeviceAuthorization) {
    this.client = client;
    this.clientId = clientId;
    this.pkce = pkce;
    this.authorization = authorization;
    this.intervalSeconds = Math.max(authorization.interval, 1);
  }

  static async start(client: DeviceFlowClient, options: { clientName: string; scope?: string; pkce?: Pkce }): Promise<DeviceFlow> {
    const pkce = options.pkce ?? (await Pkce.generate());
    const authorization = await client.oauth.startDeviceAuthorization({
      codeChallenge: pkce.challenge,
      clientId: options.clientName,
      clientName: options.clientName,
      scope: options.scope ?? "wallet",
    });
    return new DeviceFlow(client, options.clientName, pkce, authorization);
  }

  get verificationUri(): string {
    return this.authorization.verification_uri;
  }

  get verificationUriComplete(): string {
    return this.authorization.verification_uri_complete;
  }

  get userCode(): string {
    return this.authorization.user_code;
  }

  /**
   * Ask once. Resolves to the token, or "pending" / "slow_down" (the interval
   * is then 5 seconds longer). Throws `DeviceSignInFailed` when the person
   * said no or the code ran out.
   */
  async poll(): Promise<OAuthToken | "pending" | "slow_down"> {
    try {
      return await this.client.oauth.exchangeDeviceCode({ deviceCode: this.authorization.device_code, codeVerifier: this.pkce.verifier, clientId: this.clientId });
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 400) throw e;
      switch (e.apiMessage) {
        case "authorization_pending":
          return "pending";
        case "slow_down":
          this.intervalSeconds += 5;
          return "slow_down";
        case "access_denied":
          throw new DeviceSignInFailed("denied");
        case "expired_token":
          throw new DeviceSignInFailed("expired");
        default:
          throw e;
      }
    }
  }

  /** Poll every interval until the person decides or the code runs out. */
  async wait(): Promise<OAuthToken> {
    let waited = 0;
    for (;;) {
      if (waited >= this.authorization.expires_in) throw new DeviceSignInFailed("expired");
      await this.client.sleep(this.intervalSeconds * 1000);
      waited += this.intervalSeconds;
      const result = await this.poll();
      if (typeof result !== "string") return result;
    }
  }

  /** Trade the code the approval page shows for pasting. */
  finishWithPastedCode(code: string): Promise<OAuthToken> {
    return this.client.oauth.exchangeCode({ code: code.trim(), redirectUri: OOB_REDIRECT_URI, codeVerifier: this.pkce.verifier, clientId: this.clientId });
  }

  toJSON(): object {
    return { clientId: this.clientId, userCode: this.userCode, verificationUri: this.verificationUri, deviceCode: "[redacted]" };
  }
}
