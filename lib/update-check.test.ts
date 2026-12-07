import { expect, test } from "bun:test";
import { newer, parseRelease, UpdateCheck, type Release } from "./update-check";

test("only a higher x.y.z counts as newer, compared as numbers", () => {
  expect(newer("0.16.0", "0.15.1")).toBe(true);
  expect(newer("0.15.10", "0.15.9")).toBe(true);
  expect(newer("1.0.0", "0.99.99")).toBe(true);
  expect(newer("0.15.1", "0.15.1")).toBe(false);
  expect(newer("0.15.0", "0.15.1")).toBe(false);
  expect(newer("0.16.0-rc.1", "0.15.1")).toBe(false);
  expect(newer("0.16.0", "dev")).toBe(false);
});

test("a release reads as its version without the v and its tag's page; anything else as none", () => {
  expect(parseRelease({ tag_name: "v0.16.0", html_url: "" })).toEqual({ latest: "0.16.0", url: "https://github.com/materemias/tern-awui/releases/tag/v0.16.0" });
  expect(parseRelease({ tag_name: "nightly" })).toBeNull();
  expect(parseRelease({ message: "API rate limit exceeded" })).toBeNull();
  expect(parseRelease(null)).toBeNull();
});

test("a failed check keeps the last release; only a newer one shows as the update", async () => {
  const asks: { resolve: (r: Release) => void; reject: (e: Error) => void }[] = [];
  let asked = Promise.withResolvers<void>();
  // Each ask waits for the test's answer, so the check never runs ahead of the assertions.
  const nextAsk = async () => {
    await asked.promise;
    asked = Promise.withResolvers<void>();
    return asks.shift()!;
  };
  let changed = 0;
  const check = new UpdateCheck({
    version: "0.15.1",
    latest: () => {
      const ask = Promise.withResolvers<Release>();
      asks.push(ask);
      asked.resolve();
      return ask.promise;
    },
    changed: () => changed++,
    everyMs: 0,
    retryMs: 0,
  });
  const update = { latest: "0.16.0", url: "u1", version: "0.15.1" };
  const quiet = console.error;
  console.error = () => {};
  try {
    check.start();
    (await nextAsk()).resolve({ latest: "0.16.0", url: "u1" });
    const second = await nextAsk();
    expect(check.update).toEqual(update);
    second.reject(new Error("offline"));
    const third = await nextAsk();
    expect(check.update).toEqual(update);
    // GitHub's latest is the running one again (a release pulled back): nothing to update.
    third.resolve({ latest: "0.15.1", url: "u0" });
    await nextAsk();
    expect(check.update).toBeNull();
    expect(changed).toBe(2);
  } finally {
    check.stop();
    console.error = quiet;
  }
});
