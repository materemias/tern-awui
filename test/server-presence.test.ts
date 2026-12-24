// Notifications held while the user is at the desktop, and what goes out once they leave.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import type { Presence } from "../lib/presence";
import { Extension, Sandbox, item, until } from "./server-harness";

const s = new Sandbox();
const bodies: string[] = [];
let report!: (p: Presence) => void;
let ext: Extension;

async function status(to: string, unseen: string | null) {
  ext.report({ status: to });
  await until(async () => {
    const row = item(await s.state(), 1);
    return row.status === to && row.unseen === unseen;
  }, `${to}, unseen ${unseen}`);
  // A held notification shows nowhere: give the server's real transcript read, which precedes holding it, time to end.
  await Bun.sleep(50);
}

beforeAll(async () => {
  // A phone subscribed before this start.
  mkdirSync(`${s.home}/.config/tern-awui`, { recursive: true });
  writeFileSync(`${s.home}/.config/tern-awui/push.json`, JSON.stringify([{ endpoint: "https://push.test/device", keys: { p256dh: "key", auth: "auth" } }]));
  s.sendNotification = async (_sub, payload) => { bodies.push(JSON.parse(payload).body); };
  s.timings = { doneSettleMs: 10 };
  s.presence = (r) => { report = r; return () => {}; };
  await s.start();
  ext = new Extension(s);
  await ext.connect();
  await until(async () => item(await s.state(), 1).status === "working", "working");
});
beforeEach(async () => {
  report({ atDesk: true });
  await status("working", null);
  bodies.length = 0;
});
afterAll(() => s.close());

test("an open question waits for them to leave, then goes once", async () => {
  await status("blocked", "blocked");
  expect(bodies).toEqual([]);
  // They stayed long after it came up; it still waits on them.
  report({ atDesk: false, since: Date.now() + 1000 });
  expect(bodies).toEqual(["Needs you · Choose"]);
  report({ atDesk: true });
  report({ atDesk: false, since: 0 });
  expect(bodies).toHaveLength(1);
});

test("a question answered at the desktop never reaches the phone", async () => {
  await status("blocked", "blocked");
  await status("working", null);
  report({ atDesk: false, since: 0 });
  expect(bodies).toEqual([]);
});

test("a finished turn goes only if it finished after they left", async () => {
  await status("idle", "done");
  report({ atDesk: false, since: Date.now() + 1000 });
  expect(bodies).toEqual([]);
  report({ atDesk: true });
  await status("working", null);
  await status("idle", "done");
  report({ atDesk: false, since: Date.now() - 1000 });
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toStartWith("Finished");
});

test("away, notifications go at once", async () => {
  report({ atDesk: false, since: 0 });
  await status("blocked", "blocked");
  expect(bodies).toEqual(["Needs you · Choose"]);
});
