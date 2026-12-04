import { describe, expect, test } from "bun:test";
import { CALL_HISTORY_MAX, callRefusal, DEFAULT_CALL_RULES, parseCallHistory, parseCallRules, withCall } from "./call-rules";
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
    expect(callRefusal({ ...ready, history: [now - 31 * MIN] })).toBeNull();
  });

  test("each rule refuses with a sentence the agent can relay", () => {
    expect(callRefusal({ ...ready, ringing: true })).toBe("another call is ringing; only one call rings at a time");
    expect(callRefusal({ ...ready, devices: 0 })).toContain("no phone is registered");
    expect(callRefusal({ ...ready, serviceAccount: false })).toContain("no Firebase service account");
    expect(callRefusal({ ...ready, history: [now - 12 * MIN - 5000] })).toBe("the last call was 12 minutes ago; calls need 30 minutes between them");
    expect(callRefusal({ ...ready, rules: { ...DEFAULT_CALL_RULES, minMinutesBetween: 1 }, history: [now - 30_000] })).toBe("the last call was 0 minutes ago; calls need 1 minute between them");
  });

  test("the daily cap counts only the last 24 hours", () => {
    const rules = { ...DEFAULT_CALL_RULES, minMinutesBetween: 0, maxPerDay: 2 };
    expect(callRefusal({ ...ready, rules, history: [now - 25 * 60 * MIN, now - 60 * MIN, now - MIN] })).toBe("2 calls in the last 24 hours already; the limit is 2 a day");
    expect(callRefusal({ ...ready, rules, history: [now - 25 * 60 * MIN, now - 26 * 60 * MIN, now - MIN] })).toBeNull();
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
