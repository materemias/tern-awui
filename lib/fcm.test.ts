import { expect, test } from "bun:test";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { fcmSender, parseServiceAccount, type ServiceAccount } from "./fcm";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const account: ServiceAccount = parseServiceAccount({
  type: "service_account",
  project_id: "tern-calls",
  client_email: "sender@tern-calls.iam.gserviceaccount.com",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
})!;

type Request = { url: string; body: string; auth: string };
function fakeGoogle(answer: (r: Request) => Response) {
  const requests: Request[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    const r = { url, body: String(init.body), auth: new Headers(init.headers).get("authorization") ?? "" };
    requests.push(r);
    return answer(r);
  }) as unknown as typeof fetch;
  return { requests, fetchFn };
}
const tokenReply = () => Response.json({ access_token: "ya29.test", expires_in: 3600 });
const fcmError = (status: number, errorCode: string, message: string) =>
  Response.json({ error: { code: status, message, status: errorCode, details: [{ "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode }] } }, { status });

test("a service-account file without its key or email is not one", () => {
  expect(account.tokenUri).toBe("https://oauth2.googleapis.com/token");
  expect(parseServiceAccount({ project_id: "x", client_email: "e" })).toBeNull();
});

test("sends a high-priority data message with a signed token exchange, reusing the token until a minute before expiry", async () => {
  let clock = 1_800_000_000_000;
  const google = fakeGoogle((r) => (r.url.includes("oauth2") ? tokenReply() : Response.json({ name: "projects/tern-calls/messages/1" })));
  const send = fcmSender(() => account, google.fetchFn, () => clock);
  expect(await send({ token: "phone-1", data: { type: "call", id: "c1" }, ttlSeconds: 45 })).toEqual({ ok: true });
  const [exchange, message] = google.requests;
  const assertion = new URLSearchParams(exchange.body).get("assertion")!;
  const [header, claims, signature] = assertion.split(".");
  expect(createVerify("RSA-SHA256").update(`${header}.${claims}`).verify(publicKey, Buffer.from(signature, "base64url"))).toBe(true);
  expect(JSON.parse(Buffer.from(claims, "base64url").toString())).toMatchObject({ iss: account.clientEmail, scope: "https://www.googleapis.com/auth/firebase.messaging", aud: account.tokenUri });
  expect(message.url).toBe("https://fcm.googleapis.com/v1/projects/tern-calls/messages:send");
  expect(message.auth).toBe("Bearer ya29.test");
  expect(JSON.parse(message.body)).toEqual({ message: { token: "phone-1", data: { type: "call", id: "c1" }, android: { priority: "high", ttl: "45s" } } });

  await send({ token: "phone-2", data: { type: "call-end", id: "c1", state: "answered" } });
  expect(google.requests.filter((r) => r.url.includes("oauth2"))).toHaveLength(1);
  expect(JSON.parse(google.requests.at(-1)!.body).message.android).toEqual({ priority: "high" });
  // A dry run carries validate_only beside the message: FCM checks the token without delivering anything.
  await send({ token: "phone-3", data: { type: "ping" }, validateOnly: true });
  expect(JSON.parse(google.requests.at(-1)!.body)).toEqual({ validate_only: true, message: { token: "phone-3", data: { type: "ping" }, android: { priority: "high" } } });
  clock += 3600_000 - 59_000;
  await send({ token: "phone-1", data: {} });
  expect(google.requests.filter((r) => r.url.includes("oauth2"))).toHaveLength(2);
});

test("an uninstalled app's token, or one FCM calls invalid, is gone; other failures are not", async () => {
  const replies = [fcmError(404, "UNREGISTERED", "Requested entity was not found."), fcmError(400, "INVALID_ARGUMENT", "The registration token is not a valid FCM registration token"), fcmError(400, "INVALID_ARGUMENT", "Invalid value at 'message.data'"), fcmError(400, "INVALID_ARGUMENT", "Invalid value at 'message.token' (TYPE_STRING)"), fcmError(503, "UNAVAILABLE", "try later")];
  const google = fakeGoogle((r) => (r.url.includes("oauth2") ? tokenReply() : replies.shift()!));
  const send = fcmSender(() => account, google.fetchFn);
  const results = [];
  for (let i = 0; i < 5; i++) results.push(await send({ token: "t", data: {} }));
  expect(results.map((r) => !r.ok && r.gone)).toEqual([true, true, false, false, false]);
  expect(results[4]).toEqual({ ok: false, gone: false, error: "UNAVAILABLE: try later" });
});

test("a refused token exchange fails the send and is tried again next time; no account sends nothing", async () => {
  let refuse = true;
  const google = fakeGoogle((r) => (r.url.includes("oauth2") ? (refuse ? Response.json({ error: "invalid_grant", error_description: "Invalid JWT Signature." }, { status: 400 }) : tokenReply()) : Response.json({})));
  const send = fcmSender(() => account, google.fetchFn);
  expect(await send({ token: "t", data: {} })).toEqual({ ok: false, gone: false, error: "Google refused the service account (HTTP 400: Invalid JWT Signature.)" });
  refuse = false;
  expect(await send({ token: "t", data: {} })).toEqual({ ok: true });
  expect(await fcmSender(() => null, google.fetchFn)({ token: "t", data: {} })).toEqual({ ok: false, gone: false, error: "no Firebase service account" });
});
