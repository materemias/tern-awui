// Notifications held while the user is at the desktop, and what goes out once they leave.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import type { Presence } from "../lib/presence";
import { Events, Extension, Sandbox, item, until } from "./server-harness";

const s = new Sandbox();
const bodies: string[] = [];
let report!: (p: Presence) => void;
let ext: Extension;

const row = async () => item(await s.state(), 1);
const held = (count: number) => until(() => s.handle!.held() === count, `${count} held`);
async function status(to: string) {
  ext.report({ status: to });
  await until(async () => (await row()).status === to, to);
}

beforeAll(async () => {
  // A phone subscribed before this start.
  mkdirSync(`${s.home}/.config/tern-awui`, { recursive: true });
  writeFileSync(`${s.home}/.config/tern-awui/push.json`, JSON.stringify([{ endpoint: "https://push.test/device", keys: { p256dh: "key", auth: "auth" } }]));
  s.sendNotification = async (_sub, payload) => { bodies.push(JSON.parse(payload).body); };
  // Long enough to act between a turn's end and its notification.
  s.timings = { doneSettleMs: 150 };
  s.presence = (r) => { report = r; return () => {}; };
  await s.start();
  ext = new Extension(s);
  await ext.connect();
});
beforeEach(async () => {
  await status("working");
  report({ atDesk: false, since: 0 });
  report({ atDesk: true });
  bodies.length = 0;
});
afterAll(() => s.close());

test("an open question waits for them to leave, then goes once", async () => {
  await status("blocked");
  await held(1);
  expect(bodies).toEqual([]);
  // They stayed long after it came up; it still waits on them.
  report({ atDesk: false, since: Date.now() + 1000 });
  expect(bodies).toEqual(["Needs you · Choose"]);
  report({ atDesk: true });
  report({ atDesk: false, since: 0 });
  expect(bodies).toHaveLength(1);
});

test("a question goes though a page showed its session", async () => {
  const page = new Events();
  await page.open(s, "?block=1&view=chat");
  await page.take("chat");
  await status("blocked");
  await held(1);
  expect((await row()).unseen).toBeNull();
  report({ atDesk: false, since: Date.now() + 1000 });
  expect(bodies).toEqual(["Needs you · Choose"]);
  page.close();
});

test("a question answered at the desktop never reaches the phone", async () => {
  await status("blocked");
  await held(1);
  await status("working");
  report({ atDesk: false, since: 0 });
  expect(bodies).toEqual([]);
});

test("a finished turn goes only if it ended after they left", async () => {
  await status("idle");
  // Input after the turn ended, though before its notification was ready.
  const typed = Date.now() + 1;
  await held(1);
  report({ atDesk: false, since: typed });
  expect(bodies).toEqual([]);

  report({ atDesk: true });
  await status("working");
  const left = Date.now();
  await status("idle");
  await held(1);
  report({ atDesk: false, since: left });
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toStartWith("Finished");
});

test("a finished turn opened on the phone meanwhile doesn't go", async () => {
  await status("idle");
  await held(1);
  const phone = new Events();
  await phone.open(s, "?block=1&view=chat");
  await held(0);
  phone.close();
});

describe("a finished turn overtaken while its notification is prepared", () => {
  /** Ends a turn, runs `overtake` while the notification waits on `tern ls`, then lets it go on. */
  async function overtaken(overtake: () => unknown) {
    const list = new Events();
    await list.open(s);
    await list.take("state");
    rmSync(`${s.home}/ls-held`, { force: true });
    writeFileSync(`${s.home}/hold`, "");
    try {
      s.signal();
      await until(() => existsSync(`${s.home}/ls-held`), "tern ls held");
      ext.report({ status: "idle" });
      // The real settle timer, twice over: nothing shows that the preparation began.
      await Bun.sleep(300);
      await overtake();
    } finally {
      rmSync(`${s.home}/hold`);
    }
    await row();
    // The transcript read that follows.
    await Bun.sleep(50);
    list.close();
  }

  test("goes nowhere when the session works again", async () => {
    await overtaken(async () => {
      ext.report({ status: "working" });
      await Bun.sleep(20);
    });
    expect(s.handle!.held()).toBe(0);
  });

  test("goes nowhere when the session was opened", async () => {
    const phone = new Events();
    // Its request waits on the same `tern ls`, so it opens just as the preparation goes on.
    let opening: Promise<void> | undefined;
    await overtaken(() => { opening = phone.open(s, "?block=1&view=chat"); });
    await opening;
    await phone.take("chat");
    expect(s.handle!.held()).toBe(0);
    phone.close();
  });

  test("is held when nothing overtook it", async () => {
    await overtaken(() => {});
    expect(s.handle!.held()).toBe(1);
  });
});

test("away, notifications go at once", async () => {
  report({ atDesk: false, since: 0 });
  await status("blocked");
  await until(() => bodies.length === 1, "push");
  expect(bodies).toEqual(["Needs you · Choose"]);
});

test("a question held when the server restarts still goes once they leave, and only once", async () => {
  await status("blocked");
  await held(1);
  const restart = async (away = false) => {
    await s.stop();
    await s.start();
    if (away) report({ atDesk: false, since: Date.now() });
    ext = new Extension(s);
    ext.snapshot.status = "blocked";
    await ext.connect();
    await until(async () => (await row()).status === "blocked", "reconnected");
  };
  await restart();
  // Before the desktop says where they are, too.
  await held(1);
  expect(bodies).toEqual([]);
  report({ atDesk: true });
  report({ atDesk: false, since: Date.now() });
  expect(bodies).toEqual(["Needs you · Choose"]);

  await restart();
  report({ atDesk: true });
  // Long enough for a question to be prepared again.
  await Bun.sleep(100);
  expect(s.handle!.held()).toBe(0);
  expect(bodies).toHaveLength(1);

  // Already away when the server is back: it goes at once, and the next restart doesn't repeat it.
  await status("working");
  await status("blocked");
  await held(1);
  await restart(true);
  await until(() => bodies.length === 2, "push");
  await restart(true);
  await Bun.sleep(100);
  expect(bodies).toHaveLength(2);
});
