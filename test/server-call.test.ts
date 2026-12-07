import { afterAll, beforeAll, expect, jest, test } from "bun:test";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { Extension, Sandbox, item, until } from "./server-harness";
import { arr, obj } from "../lib/json";
import type { FcmMessage, FcmResult } from "../lib/fcm";

const s = new Sandbox();
const config = `${s.home}/.config/tern-awui`;
const sent: FcmMessage[] = [];
let fcm: (message: FcmMessage) => FcmResult | Promise<FcmResult> = () => ({ ok: true });
s.sendFcm = async (message) => {
  sent.push(message);
  return fcm(message);
};
const extension = new Extension(s);
const caps = { models: true, tiers: true, jobs: true, queue: true, rewind: true, btw: true, complete: true, levels: true, voice: true };
const reason = "Prod is down after the deploy. I need your OK to roll back.";
beforeAll(async () => {
  await s.start();
  extension.snapshot.caps = caps;
  await extension.connect();
  await until(async () => item(await s.state(), 1).agent, "bridged session");
}, 6000);
afterAll(() => s.close());

/** Asks for a call as the extension's `call_user` does; returns its id. */
function place(from = extension) {
  const id = crypto.randomUUID();
  from.send({ t: "call", id, reason });
  return id;
}
/** The outcome the server sent the extension for `id`, taken from its inbox (a second one would stay). */
const outcome = (id: string, from = extension) =>
  until(() => {
    const i = from.inbox.findIndex((m) => m.t === "call" && m.id === id);
    return i < 0 ? null : from.inbox.splice(i, 1)[0];
  }, `outcome of ${id}`);
const fcmFor = (type: string, id: string) => until(() => sent.find((m) => m.data.type === type && m.data.id === id), `FCM ${type} for ${id}`);
const rules = (over: object = {}) => writeFileSync(`${config}/call.json`, JSON.stringify({ minMinutesBetween: 0, maxPerDay: 50, ...over }));
const history = (): number[] => JSON.parse(readFileSync(`${config}/call-history.json`, "utf8"));
/** `until` under fake timers (Bun.sleep and Date are fake then): yields to I/O between checks. */
async function soon<T>(fn: () => T | undefined, description: string): Promise<T> {
  for (let i = 0; i < 200_000; i++) {
    const value = fn();
    if (value) return value;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`Never happened: ${description}`);
}

test("calls are refused until set up, and by the user's limits; a refused call never rings and isn't counted", async () => {
  // A fresh bridge hears that no phone can ring: omp keeps `call_user` off.
  expect(await extension.take("calls")).toEqual({ t: "calls", on: false });
  expect(await outcome(place())).toMatchObject({ outcome: "refused", detail: "phone calls are not set up on the server (no call.json)" });
  // The Call app registers: its token is kept, and the first phone writes the default rules.
  expect((await s.post("/api/call/devices", { token: "" })).status).toBe(400);
  expect(await (await s.post("/api/call/devices", { token: "tok-1", name: "Pixel" })).json()).toEqual({ ok: true });
  expect(JSON.parse(readFileSync(`${config}/call.json`, "utf8"))).toMatchObject({ ringSeconds: 45, minMinutesBetween: 10, maxPerDay: 8 });
  expect(statSync(`${config}/call-devices.json`).mode & 0o777).toBe(0o600);
  expect(await outcome(place())).toMatchObject({ outcome: "refused", detail: "the server has no Firebase service account (firebase-service-account.json)" });
  writeFileSync(`${config}/firebase-service-account.json`, JSON.stringify({ type: "service_account", project_id: "p", client_email: "e@p", private_key: "key" }));
  writeFileSync(`${config}/call-history.json`, JSON.stringify([Date.now() - 5 * 60_000 - 5000]));
  const refused = place();
  const listedNote = "; it is on the user's missed calls, from where they can call you back";
  expect(await outcome(refused)).toMatchObject({ outcome: "refused", detail: expect.stringMatching(/^the last call was 5 minutes ago; calls need 10 minutes between them, so the next can ring from (tomorrow )?\d\d:\d\d; it is on the user's missed calls/) });
  rules({ maxPerDay: 1 });
  expect(await outcome(place())).toMatchObject({ outcome: "refused", detail: expect.stringMatching(/^1 call in the last 24 hours already; the limit is 1 a day, so the next can ring from tomorrow \d\d:\d\d/) });
  expect(String((await outcome(place())).detail)).toEndWith(listedNote);
  expect(sent.filter((m) => m.data.type === "call")).toEqual([]);
  expect(history()).toHaveLength(1);
  // Refused by the limits, it waits on the missed-call list: it never rang, so there is no call to answer.
  expect(obj(await (await s.get(`/api/call/${refused}`)).json())).toMatchObject({ id: refused, block: "1", reason, state: "refused", missed: { outcome: "refused" } });
  expect((await s.post(`/api/call/${refused}/answer`)).status).toBe(404);
  writeFileSync(`${config}/call-history.json`, "[]");
  // The service account set up beside a registered phone turned `call_user` on in every connected omp,
  // with the ring time its own deadline waits on; editing call.json by hand reaches omp at once too.
  expect(await extension.take("calls")).toEqual({ t: "calls", on: true, ringSeconds: 45 });
  rules({ ringSeconds: 60 });
  expect(await until(() => extension.inbox.find((m) => m.t === "calls" && m.ringSeconds === 60), "new ring time")).toEqual({ t: "calls", on: true, ringSeconds: 60 });
  rules();
  expect(await until(() => extension.inbox.find((m) => m.t === "calls" && m.ringSeconds === 45), "ring time back")).toBeTruthy();
  extension.inbox.splice(0);
  // A bad id the extension can match is answered at once, never silence; one it can't is dropped.
  extension.send({ t: "call", id: `bad id ${"x".repeat(80)}`, reason });
  extension.send({ t: "call", id: "bad id", reason });
  expect(await until(() => extension.inbox.find((m) => m.t === "call"), "bad id reply")).toEqual({ t: "call", id: "bad id", outcome: "failed", detail: "the call's id is malformed" });
  expect(extension.inbox.filter((m) => m.t === "call")).toHaveLength(1);
  extension.inbox.splice(0);
});

test("a call rings every phone; answering opens its session, the agent hears once, and the voice call learns why", async () => {
  const id = place();
  const ring = obj(await fcmFor("call", id));
  expect(ring).toMatchObject({ token: "tok-1", data: { type: "call", id, block: "1", ringSeconds: "45" }, ttlSeconds: 45 });
  expect(ring.validateOnly).toBeUndefined();
  const ringing = obj(await (await s.get(`/api/call/${id}`)).json());
  expect(ringing).toMatchObject({ id, block: "1", reason, state: "ringing" });
  expect(ringing.title).toContain("Build phone UI");
  expect(Number(ringing.ringUntil)).toBeGreaterThan(Date.now() + 40_000);
  expect(obj(ring.data).ringUntil).toBe(String(ringing.ringUntil));
  // Another call can't ring meanwhile; it waits on the missed-call list.
  expect(await outcome(place())).toMatchObject({ outcome: "refused", detail: "another call is ringing; only one call rings at a time; it is on the user's missed calls, from where they can call you back" });
  // A second frame with its id is ignored: an answer under that id would settle the ringing call in omp.
  extension.send({ t: "call", id, reason });

  expect(await (await s.post(`/api/call/${id}/answer`)).json()).toEqual({ block: "1" });
  expect(await outcome(id)).toEqual({ t: "call", id, outcome: "answered", detail: "the user picked up" });
  expect(await fcmFor("call-end", id)).toMatchObject({ token: "tok-1", data: { type: "call-end", id, state: "answered" } });
  expect((await s.post(`/api/call/${id}/answer`)).status).toBe(409);
  expect((await s.post(`/api/call/${id}/decline`)).status).toBe(409);
  expect(obj(await (await s.get(`/api/call/${id}`)).json()).state).toBe("answered");
  expect(history()).toHaveLength(1);

  // The page starts the voice call naming the call: omp's voice model gets the reason beside the session's context.
  expect(await (await s.action(1, "voice", { sdp: "v=0 offer", attempt: "a", call: id })).json()).toMatchObject({ context: "User: Fix the build\nAssistant: Fixed\nUser: Which route?", reason });
  expect(await extension.take("voice")).toMatchObject({ sdp: "v=0 offer", context: "User: Fix the build\nAssistant: Fixed\nUser: Which route?", call: { reason } });
  await s.action(1, "hangup", { attempt: "a" });
  // A plain start, or one naming a call that isn't this session's answered one, has no reason.
  const plain = obj(await (await s.action(1, "voice", { sdp: "v=0 offer", attempt: "b", call: "unknown" })).json());
  expect(plain.reason).toBeUndefined();
  expect((await extension.take("voice")).call).toBeUndefined();
  await s.action(1, "hangup", { attempt: "b" });
  expect(extension.inbox.filter((m) => m.t === "call" && m.id === id)).toEqual([]);
});

test("declining, the agent cancelling, and nobody answering each end the ringing on every phone", async () => {
  const declined = place();
  await fcmFor("call", declined);
  expect(await (await s.post(`/api/call/${declined}/decline`)).json()).toEqual({ ok: true });
  expect(await outcome(declined)).toMatchObject({ outcome: "declined" });
  expect((await fcmFor("call-end", declined)).data.state).toBe("declined");

  const cancelled = place();
  await fcmFor("call", cancelled);
  extension.send({ t: "call-cancel", id: cancelled });
  expect(await outcome(cancelled)).toMatchObject({ outcome: "cancelled" });
  expect((await fcmFor("call-end", cancelled)).data.state).toBe("cancelled");
  expect(obj(await (await s.get(`/api/call/${cancelled}`)).json()).state).toBe("cancelled");

  jest.useFakeTimers();
  try {
    const missed = place();
    await soon(() => sent.find((m) => m.data.type === "call" && m.data.id === missed), "the ring");
    jest.advanceTimersByTime(45_000);
    expect(await soon(() => extension.inbox.find((m) => m.t === "call" && m.id === missed), "the outcome")).toMatchObject({ outcome: "missed", detail: "nobody answered within 45 seconds; it is on the user's missed calls, from where they can call you back" });
    expect((await soon(() => sent.find((m) => m.data.type === "call-end" && m.data.id === missed), "the stop")).data.state).toBe("missed");
  } finally {
    jest.useRealTimers();
  }
});

test("at the desk: the ringing stops on every phone, Tern brings the session to the front, and the agent hears once", async () => {
  const id = place();
  await fcmFor("call", id);
  s.clearCalls();
  expect(await (await s.post(`/api/call/${id}/desk`)).json()).toEqual({ ok: true });
  expect(await outcome(id)).toEqual({ t: "call", id, outcome: "at_desk", detail: "the user is at the desk; the session is in front of them in Tern" });
  expect(s.calls()).toEqual([["focus", "1"]]);
  expect((await fcmFor("call-end", id)).data.state).toBe("desk");
  expect(obj(await (await s.get(`/api/call/${id}`)).json()).state).toBe("desk");
  // Over: no second tap, answer or decline changes it, and the agent hears nothing more.
  for (const action of ["desk", "answer", "decline"]) expect((await s.post(`/api/call/${id}/${action}`)).status).toBe(409);
  expect(s.calls()).toEqual([["focus", "1"]]);
  expect(extension.inbox.filter((m) => m.t === "call" && m.id === id)).toEqual([]);

  // Tern can't bring the session forward: the phone still hears ok, the agent hears why.
  const unseen = place();
  await fcmFor("call", unseen);
  writeFileSync(`${s.home}/fail`, "tern: daemon not running\n");
  try {
    expect(await (await s.post(`/api/call/${unseen}/desk`)).json()).toEqual({ ok: true });
    expect(await outcome(unseen)).toEqual({ t: "call", id: unseen, outcome: "at_desk", detail: "the user is at the desk, but Tern could not bring this session to the front" });
  } finally {
    rmSync(`${s.home}/fail`);
  }
  expect(extension.inbox.filter((m) => m.t === "call" && m.id === unseen)).toEqual([]);
});

test("a token FCM reports gone is dropped; a call no phone takes fails without counting", async () => {
  await s.post("/api/call/devices", { token: "tok-gone", name: "Old phone" });
  fcm = (m) => (m.token === "tok-gone" ? { ok: false, gone: true, error: "UNREGISTERED: not found" } : { ok: true });
  const id = place();
  await fcmFor("call", id);
  await until(() => !readFileSync(`${config}/call-devices.json`, "utf8").includes("tok-gone"), "gone token dropped");
  expect(JSON.parse(readFileSync(`${config}/call-devices.json`, "utf8"))).toMatchObject([{ token: "tok-1", name: "Pixel" }]);
  await s.post(`/api/call/${id}/decline`);
  await outcome(id);

  const before = history().length;
  // While the ring is being sent the call already counts against the user's limits.
  const sending = Promise.withResolvers<void>();
  fcm = async () => {
    await sending.promise;
    return { ok: false, gone: false, error: "UNAVAILABLE: try later" };
  };
  const failed = place();
  await until(() => history().length === before + 1, "counted before the send");
  sending.resolve();
  expect(await outcome(failed)).toMatchObject({ outcome: "failed", detail: "no phone could be reached (UNAVAILABLE: try later); it is on the user's missed calls, from where they can call you back" });
  expect(history()).toHaveLength(before);
  expect(sent.filter((m) => m.data.type === "call-end" && m.data.id === failed)).toEqual([]);

  // Sending the ring throws: the call isn't counted, isn't left ringing, and the agent hears it failed.
  fcm = () => {
    throw new Error("socket hang up");
  };
  const thrown = place();
  expect(await outcome(thrown)).toMatchObject({ outcome: "failed", detail: "no phone could be reached (the tern-awui server failed to send the ring); it is on the user's missed calls, from where they can call you back" });
  expect(history()).toHaveLength(before);
  expect(obj(await (await s.get(`/api/call/${thrown}`)).json()).state).toBe("cancelled");
  fcm = () => ({ ok: true });
});

test("the agent's omp disconnecting stops its ringing call", async () => {
  const other = new Extension(s, "3");
  other.snapshot.caps = caps;
  await other.connect();
  expect(await other.take("calls")).toEqual({ t: "calls", on: true, ringSeconds: 45 });
  await until(async () => item(await s.state(), 3).agent, "second bridged session");
  const id = place(other);
  await fcmFor("call", id);
  other.ws.close();
  expect((await fcmFor("call-end", id)).data.state).toBe("cancelled");
  expect(obj(await (await s.get(`/api/call/${id}`)).json()).state).toBe("cancelled");
});

test("an omp that can't run voice calls is refused before anything rings", async () => {
  const old = new Extension(s, "3");
  old.snapshot.caps = { ...caps, voice: false };
  await old.connect();
  await until(async () => item(await s.state(), 3).agent, "old omp bridged");
  const id = place(old);
  expect(await outcome(id, old)).toMatchObject({ outcome: "refused", detail: "this omp can't run voice calls, so it can't call (update omp)" });
  expect(sent.filter((m) => m.data.id === id)).toEqual([]);
  old.ws.close();
});

test("every call the agents asked for is logged with its session, reason and outcome, refused ones too", async () => {
  const log = () => readFileSync(`${config}/call-log.jsonl`, "utf8").trim().split("\n").map((l) => obj(JSON.parse(l)));
  const entries = await until(() => {
    const all = log();
    return all.some((e) => e.detail === "lost the tern-awui server") && all.some((e) => e.outcome === "refused" && e.block === "3") ? all : null;
  }, "logged calls");
  expect(new Set(entries.map((e) => e.outcome))).toEqual(new Set(["refused", "failed", "answered", "declined", "cancelled", "missed", "at_desk"]));
  expect(entries.find((e) => e.outcome === "refused" && String(e.detail).startsWith("the last call was 5 minutes ago"))).toMatchObject({ block: "1", reason });
  const answered = entries.find((e) => e.outcome === "answered")!;
  expect(answered).toMatchObject({ block: "1", reason, detail: "the user picked up" });
  expect(answered.title).toContain("Build phone UI");
  expect(Date.parse(String(answered.ended))).toBeGreaterThanOrEqual(Date.parse(String(answered.at)));
  expect(statSync(`${config}/call-log.jsonl`).mode & 0o777).toBe(0o600);
});

test("a call that didn't reach the user waits on the list; calling back opens its voice call with the reason, dismissing takes it away", async () => {
  const listed = async (id: string) => arr((await s.state()).missedCalls).map(obj).find((m) => m.id === id);
  writeFileSync(`${config}/call-missed.json`, "[]");
  rules({ minMinutesBetween: 30 });
  writeFileSync(`${config}/call-history.json`, JSON.stringify([Date.now() - 60_000]));
  const id = place();
  expect((await outcome(id)).outcome).toBe("refused");
  // The phone hears only its id; the app fetches the rest over Tailscale.
  expect(await fcmFor("missed", id)).toMatchObject({ token: "tok-1", data: { type: "missed", id } });
  const missed = await until(() => listed(id), "listed");
  expect(missed).toMatchObject({ block: "1", reason, outcome: "refused", callable: true });
  expect(missed.title).toContain("Build phone UI");
  expect(statSync(`${config}/call-missed.json`).mode & 0o777).toBe(0o600);
  rules();
  writeFileSync(`${config}/call-history.json`, "[]");

  // Calling back keeps it listed until the voice call is up: a start that failed (no microphone) can try again.
  expect(await (await s.post(`/api/call/${id}/callback`)).json()).toEqual({ block: "1" });
  expect(await listed(id)).toBeTruthy();
  // A late missed-call notification still shows the agent's own reason, not the callback's note to the voice.
  expect(obj(await (await s.get(`/api/call/${id}`)).json()).reason).toBe(reason);
  expect(await (await s.post(`/api/call/${id}/callback`)).json()).toEqual({ block: "1" });
  // The voice call knows why the agent called, and that the call comes late.
  const voice = obj(await (await s.action(1, "voice", { sdp: "v=0 offer", attempt: "cb", call: id })).json());
  expect(String(voice.reason)).toStartWith(reason);
  expect(String(voice.reason)).toContain("they are calling you back now");
  expect((await extension.take("voice")).call).toMatchObject({ reason: voice.reason });
  await s.action(1, "hangup", { attempt: "cb" });
  // Once it is up, the call leaves the list and every phone.
  expect(await fcmFor("missed-end", id)).toMatchObject({ data: { type: "missed-end", id } });
  expect(await listed(id)).toBeUndefined();
  expect((await s.post(`/api/call/${id}/callback`)).status).toBe(404);
  // Calling back didn't count against the limits.
  expect(history()).toEqual([]);

  // Declined: listed, but the phone that declined it isn't told again. Dismiss takes it off every phone.
  const declined = place();
  await fcmFor("call", declined);
  await s.post(`/api/call/${declined}/decline`);
  expect(String((await outcome(declined)).detail)).toContain("on the user's missed calls");
  await until(() => listed(declined), "declined listed");
  expect(sent.filter((m) => m.data.type === "missed" && m.data.id === declined)).toEqual([]);
  expect(await (await s.post(`/api/call/${declined}/dismiss`)).json()).toEqual({ ok: true });
  expect(await fcmFor("missed-end", declined)).toBeTruthy();
  expect(await listed(declined)).toBeUndefined();

  // The session that called has gone: it can't be called back, only dismissed.
  const other = new Extension(s, "3");
  other.snapshot.caps = caps;
  await other.connect();
  await until(async () => item(await s.state(), 3).agent, "second bridged session");
  const gone = place(other);
  await fcmFor("call", gone);
  await s.post(`/api/call/${gone}/decline`);
  await until(() => listed(gone), "gone listed");
  other.ws.close();
  await until(async () => (await listed(gone))?.callable === false, "not callable");
  expect(await (await s.post(`/api/call/${gone}/callback`)).json()).toEqual({ error: "the session that called isn't running any more" });
  expect((await s.post(`/api/call/${gone}/dismiss`)).status).toBe(200);
});

test("the Call app reads its Firebase options from google-services.json", async () => {
  expect((await s.get("/api/call/firebase")).status).toBe(404);
  writeFileSync(`${config}/google-services.json`, JSON.stringify({
    project_info: { project_number: "42", project_id: "tern-calls" },
    client: [{ client_info: { mobilesdk_app_id: "1:42:android:ab", android_client_info: { package_name: "io.github.materemias.ternawui" } }, api_key: [{ current_key: "key" }] }],
  }));
  expect(await (await s.get("/api/call/firebase")).json()).toEqual({ projectId: "tern-calls", appId: "1:42:android:ab", apiKey: "key", senderId: "42" });
});

test("every phone's token is checked at start; one FCM reports gone is dropped and omp stops offering calls", async () => {
  const v = new Sandbox();
  const dir = `${v.home}/.config/tern-awui`;
  writeFileSync(`${dir}/call.json`, "{}");
  writeFileSync(`${dir}/firebase-service-account.json`, JSON.stringify({ type: "service_account", project_id: "p", client_email: "e@p", private_key: "key" }));
  writeFileSync(`${dir}/call-devices.json`, JSON.stringify([{ token: "tok-uninstalled", name: "Old phone", at: 1 }]));
  const checks: FcmMessage[] = [];
  const verdict = Promise.withResolvers<FcmResult>();
  v.sendFcm = (message) => {
    checks.push(message);
    return message.validateOnly ? verdict.promise : Promise.resolve({ ok: true });
  };
  try {
    await v.start();
    const omp = new Extension(v);
    omp.snapshot.caps = caps;
    await omp.connect();
    expect(await omp.take("calls")).toEqual({ t: "calls", on: true, ringSeconds: 45 });
    expect(checks).toEqual([{ token: "tok-uninstalled", data: { type: "ping" }, validateOnly: true }]);
    verdict.resolve({ ok: false, gone: true, error: "UNREGISTERED: not found" });
    expect(await omp.take("calls")).toEqual({ t: "calls", on: false });
    expect(JSON.parse(readFileSync(`${dir}/call-devices.json`, "utf8"))).toEqual([]);
  } finally {
    await v.close();
  }
}, 10000);

test("a session waiting on the user notifies the tern-awui+ app over FCM, as Web Push notifies the PWA", async () => {
  await s.post("/api/call/devices", { token: "tok-1", name: "Pixel" });
  extension.report({ status: "blocked" });
  const note = await until(() => sent.find((m) => m.data.type === "notify"), "FCM notify");
  expect(note).toMatchObject({ token: "tok-1", ttlSeconds: 900, data: { type: "notify", tag: "b1", url: "/#/b/1", title: expect.stringContaining("Build phone UI"), body: expect.stringMatching(/^Needs you/) } });
  // Working again is seeing the update: the app's notification goes, as the PWA's does.
  extension.report({ status: "working" });
  expect(await until(() => sent.find((m) => m.data.type === "notify-end"), "FCM notify-end")).toMatchObject({ token: "tok-1", data: { type: "notify-end", tag: "b1" } });
});

test("a call stays the calling session's: after the pane switches sessions, the new one neither gets its reason nor can call it back", async () => {
  rules();
  writeFileSync(`${config}/call-history.json`, "[]");
  const answered = place();
  await fcmFor("call", answered);
  // Refused while the first rings: it goes on the list for the session that placed it.
  const declined = place();
  await outcome(declined);
  extension.report({ sessionId: "switched-session" });
  // That session no longer runs in the pane: its call can't be called back.
  await until(async () => arr((await s.state()).missedCalls).map(obj).find((m) => m.id === declined && m.callable === false), "not callable");
  expect(await (await s.post(`/api/call/${answered}/answer`)).json()).toEqual({ block: "1" });
  const voice = obj(await (await s.action(1, "voice", { sdp: "v=0 offer", attempt: "sw", call: answered })).json());
  expect(voice.reason).toBeUndefined();
  expect((await extension.take("voice")).call).toBeUndefined();
  await s.action(1, "hangup", { attempt: "sw" });
  expect((await s.post(`/api/call/${declined}/callback`)).status).toBe(409);
  await s.post(`/api/call/${declined}/dismiss`);
  extension.report({ sessionId: s.session });
});
