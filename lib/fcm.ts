// Firebase Cloud Messaging (HTTP v1) for phone calls: data-only, high-priority messages to the
// tern-awui+ app, signed in with the user's Firebase service-account key. No SDK: the OAuth
// token is a self-signed RS256 JWT exchanged at Google's token endpoint.
import { createSign } from "node:crypto";
import { arr, obj, str } from "./json";

export type ServiceAccount = { projectId: string; clientEmail: string; privateKey: string; tokenUri: string };
/** One message to one device; `ttlSeconds` is how long FCM may hold it for an offline phone. `validateOnly`: FCM checks it (and the token) without delivering it. */
export type FcmMessage = { token: string; data: Record<string, string>; ttlSeconds?: number; validateOnly?: boolean };
/** `gone`: FCM says the token no longer names an installed app; it should be forgotten. */
export type FcmResult = { ok: true } | { ok: false; gone: boolean; error: string };
export type FcmSend = (message: FcmMessage) => Promise<FcmResult>;

const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const TOKEN_URI = "https://oauth2.googleapis.com/token";
const TIMEOUT_MS = 10_000;
/** A cached access token is renewed this long before Google's expiry. */
const RENEW_MS = 60_000;

/** firebase-service-account.json as the Firebase console hands it out; null when it isn't one. */
export function parseServiceAccount(raw: unknown): ServiceAccount | null {
  const v = obj(raw);
  const account = { projectId: str(v.project_id), clientEmail: str(v.client_email), privateKey: str(v.private_key), tokenUri: str(v.token_uri) || TOKEN_URI };
  return account.projectId && account.clientEmail && account.privateKey ? account : null;
}

const base64url = (data: string | Buffer) => Buffer.from(data).toString("base64url");

/** The signed assertion Google exchanges for an access token (OAuth 2.0 for service accounts). */
export function serviceJwt(account: ServiceAccount, now: number): string {
  const iat = Math.floor(now / 1000);
  const unsigned = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64url(JSON.stringify({ iss: account.clientEmail, scope: SCOPE, aud: account.tokenUri, iat, exp: iat + 3600 }))}`;
  return `${unsigned}.${base64url(createSign("RSA-SHA256").update(unsigned).sign(account.privateKey))}`;
}

/** FCM's verdict on a failed send: UNREGISTERED, or INVALID_ARGUMENT saying the token isn't a valid registration token, means the token is dead. */
function failure(status: number, body: unknown): FcmResult {
  const error = obj(obj(body).error);
  const code = arr(error.details).map(obj).map((d) => str(d.errorCode)).find(Boolean) ?? str(error.status);
  const message = str(error.message) || `HTTP ${status}`;
  const gone = code === "UNREGISTERED" || (code === "INVALID_ARGUMENT" && /not a valid FCM registration token/i.test(message));
  return { ok: false, gone, error: `${code || `HTTP ${status}`}: ${message}` };
}

/**
 * Sends through FCM v1 with the account `account()` returns at each send (the user may replace the
 * key file while the server runs). Access tokens are cached per account until a minute before expiry.
 */
export function fcmSender(account: () => ServiceAccount | null, fetchFn: typeof fetch = fetch, now: () => number = Date.now): FcmSend {
  let cached: { key: string; token: Promise<string>; until: number } | null = null;
  const accessToken = (a: ServiceAccount): Promise<string> => {
    const key = `${a.clientEmail}\n${a.privateKey}`;
    if (cached && cached.key === key && now() < cached.until) return cached.token;
    const entry = { key, until: Number.POSITIVE_INFINITY, token: Promise.resolve("") };
    entry.token = (async () => {
      const r = await fetchFn(a.tokenUri, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: serviceJwt(a, now()) }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const body = obj(await r.json().catch(() => null));
      const token = str(body.access_token);
      if (!r.ok || !token) throw new Error(`Google refused the service account (HTTP ${r.status}${str(body.error_description) ? `: ${str(body.error_description)}` : ""})`);
      entry.until = now() + (typeof body.expires_in === "number" ? body.expires_in * 1000 : 3600_000) - RENEW_MS;
      return token;
    })();
    // A failed exchange isn't cached: the next send tries again.
    entry.token.catch(() => {
      if (cached === entry) cached = null;
    });
    cached = entry;
    return entry.token;
  };
  return async ({ token, data, ttlSeconds, validateOnly }) => {
    const a = account();
    if (!a) return { ok: false, gone: false, error: "no Firebase service account" };
    try {
      const android = { priority: "high", ...(ttlSeconds !== undefined && { ttl: `${ttlSeconds}s` }) };
      const r = await fetchFn(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(a.projectId)}/messages:send`, {
        method: "POST",
        headers: { authorization: `Bearer ${await accessToken(a)}`, "content-type": "application/json" },
        body: JSON.stringify({ ...(validateOnly && { validate_only: true }), message: { token, data, android } }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (r.ok) return { ok: true };
      return failure(r.status, await r.json().catch(() => null));
    } catch (err) {
      return { ok: false, gone: false, error: err instanceof Error ? err.message : String(err) };
    }
  };
}
