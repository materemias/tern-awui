import { describe, expect, test } from "bun:test";
import { CALL_HISTORY_MAX, callRefusal, clockTime, DEFAULT_CALL_RULES, MISSED_MAX, parseCallHistory, parseCallRules, parseMissedCalls, withCall } from "./call-rules";
import { firebaseOptions } from "./firebase-config";

const MIN = 60_000;
const now = 1_800_000_000_000;
const ready = { rules: DEFAULT_CALL_RULES, history: [] as number[], now, ringing: false, devices: 1, serviceAccount: true };

describe("call.json", () => {
  test("missing or mistyped keys take the defaults; numbers are clamped to their ranges", () => {
    expect(parseCallRules(undefined)).toEqual(DEFAULT_CALL_RULES);
    expect(parseCallRules({ when: "  ", ringSeconds: "60", maxPerDay: null })).toEqual(DEFAULT_CALL_RULES);
    expect(parseCallRules({ when: " Prod down only ", ringSeconds: 5, minMinutesBetween: 5000, maxPerDay: 0 })).toEqual({ when: "Prod down only", ringSeconds: 10, minMinutesBetween: 1440, maxPerDay: 1 });
    expect(parseCallRules({ ringSeconds: 999, minMinutesBetween: -3, maxPerDay: 99.6 })).toMatchObject({ ringSeconds: 180, minMinutesBetween: 0, maxPerDay: 50 });
  });

  test("history keeps placed calls' times in order, the newest 50", () => {
    expect(parseCallHistory([3, "x", 1, null, 2])).toEqual([1, 2, 3]);
    const full = Array.from({ length: CALL_HISTORY_MAX }, (_, i) => i);
    expect(withCall(full, now)).toEqual([...full.slice(1), now]);
  });
});

describe("whether a call may ring", () => {
  test("a call rings with a phone, a service account, nothing ringing, and the limits kept", () => {
    expect(callRefusal(ready)).toBeNull();
    expect(callRefusal({ ...ready, history: [now - 11 * MIN] })).toBeNull();
  });

  test("each rule refuses with a sentence the agent can relay; only the user's limits list the call as missed", () => {
    expect(callRefusal({ ...ready, ringing: true })).toEqual({ detail: "another call is ringing; only one call rings at a time", limit: true });
    expect(callRefusal({ ...ready, devices: 0 })).toMatchObject({ detail: expect.stringContaining("no phone is registered"), limit: false });
    expect(callRefusal({ ...ready, serviceAccount: false })).toMatchObject({ detail: expect.stringContaining("no Firebase service account"), limit: false });
    const last = now - 4 * MIN - 5000;
    expect(callRefusal({ ...ready, history: [last] })).toEqual({ detail: `the last call was 4 minutes ago; calls need 10 minutes between them, so the next can ring from ${clockTime(now + 6 * MIN, now)}`, limit: true });
    expect(callRefusal({ ...ready, rules: { ...DEFAULT_CALL_RULES, minMinutesBetween: 1 }, history: [now - 30_000] })?.detail).toStartWith("the last call was 0 minutes ago; calls need 1 minute between them");
  });

  test("the daily cap counts only the last 24 hours, and frees up when the oldest of them is a day old", () => {
    const rules = { ...DEFAULT_CALL_RULES, minMinutesBetween: 0, maxPerDay: 2 };
    const day = 24 * 60 * MIN;
    expect(callRefusal({ ...ready, rules, history: [now - 25 * 60 * MIN, now - 60 * MIN, now - MIN] })).toEqual({ detail: `2 calls in the last 24 hours already; the limit is 2 a day, so the next can ring from ${clockTime(now - 60 * MIN + day, now)}`, limit: true });
    expect(callRefusal({ ...ready, rules, history: [now - 25 * 60 * MIN, now - 26 * 60 * MIN, now - MIN] })).toBeNull();
  });

  test("when the gap and the cap both hold, the later of the two names when the next call can ring", () => {
    const rules = { ...DEFAULT_CALL_RULES, minMinutesBetween: 10, maxPerDay: 2 };
    expect(callRefusal({ ...ready, rules, history: [now - 60 * MIN, now - MIN] })?.detail).toBe(
      `the last call was 1 minute ago; calls need 10 minutes between them; and 2 calls in the last 24 hours already; the limit is 2 a day, so the next can ring from ${clockTime(now + 23 * 60 * MIN, now)}`,
    );
  });

  test("a time on another day says so", () => {
    const late = new Date(2026, 11, 7, 23, 50).getTime();
    expect(clockTime(late, late)).toBe("23:50");
    expect(clockTime(late + 20 * MIN, late)).toBe("tomorrow 00:10");
    expect(clockTime(late, late + 20 * MIN)).toBe("yesterday 23:50");
  });
});

describe("call-missed.json", () => {
  const missed = (over: object = {}) => ({ id: "c1", block: "3", sessionId: "s", title: "t", reason: "r", at: now - MIN, outcome: "missed", detail: "d", ...over });

  test("keeps well-formed calls younger than a day, oldest first, the newest 20", () => {
    expect(parseMissedCalls([missed({ id: "b", at: now - 2 * MIN }), missed({ id: "a", at: now - 3 * MIN })], now).map((m) => m.id)).toEqual(["a", "b"]);
    expect(parseMissedCalls([missed({ at: now - 25 * 60 * MIN }), missed({ outcome: "answered" }), missed({ outcome: "toString" }), missed({ reason: 1 }), "x"], now)).toEqual([]);
    const many = Array.from({ length: MISSED_MAX + 3 }, (_, i) => missed({ id: `c${i}`, at: now - MIN + i }));
    expect(parseMissedCalls(many, now).map((m) => m.id)).toEqual(many.slice(3).map((m) => m.id));
  });
});

describe("google-services.json", () => {
  const services = (packageName: string) => ({
    project_info: { project_number: "123456789", project_id: "tern-calls" },
    client: [
      { client_info: { mobilesdk_app_id: "1:123:android:other", android_client_info: { package_name: "com.example.other" } }, api_key: [{ current_key: "other-key" }] },
      { client_info: { mobilesdk_app_id: "1:123:android:abc", android_client_info: { package_name: packageName } }, api_key: [{ current_key: "AIza-test" }] },
    ],
  });

  test("the Call app's client gives the options it initialises Firebase with", () => {
    expect(firebaseOptions(services("io.github.materemias.ternawui"))).toEqual({ projectId: "tern-calls", appId: "1:123:android:abc", apiKey: "AIza-test", senderId: "123456789" });
  });

  test("a file without the Call app's client, or an incomplete one, gives nothing", () => {
    expect(firebaseOptions(services("com.example.mine"))).toBeNull();
    expect(firebaseOptions({ ...services("io.github.materemias.ternawui"), project_info: {} })).toBeNull();
    expect(firebaseOptions(undefined)).toBeNull();
  });
});
