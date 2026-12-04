import { expect, test } from "bun:test";
import { plainText, vapidSubject } from "./push";

test("VAPID subject: the override, else mailto the first allowed login, else the placeholder", () => {
  expect(vapidSubject({ TERN_AWUI_VAPID_SUBJECT: "https://example.test" }, ["a@b.test"])).toBe("https://example.test");
  expect(vapidSubject({}, ["me@example.test", "other@example.test"])).toBe("mailto:me@example.test");
  expect(vapidSubject({ TERN_AWUI_VAPID_SUBJECT: "" }, ["tagged-device"])).toBe("https://tern-mobile.invalid");
  expect(vapidSubject({}, [])).toBe("https://tern-mobile.invalid");
});

test("plain text drops markdown marks but keeps underscores inside words", () => {
  expect(plainText("## Done: **fixed** `call_user` in _tern_mobile_ > see __init__")).toBe(" Done: fixed call_user in tern_mobile  see init");
  expect(plainText("foo__bar, obj.__init__() and my__init__x stay")).toBe("foo__bar, obj.__init__() and my__init__x stay");
  expect(plainText("a __strong__ word and an _em_. Not _ this_")).toBe("a strong word and an em. Not _ this_");
});
