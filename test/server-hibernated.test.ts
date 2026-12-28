import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { arr, obj } from "../lib/json";
import { Events, Extension, Sandbox, item, until } from "./server-harness";

// Pane 1's omp is hibernated: no bridge, its transcript named only by `tern inspect`. Pane 2 is a hibernated shell.
const s = new Sandbox();
s.tree = { sessions: [{ id: 4, name: "Default", shown: true, parked: [], tabs: [{ blocks: [
  { id: 1, cwd: `${s.home}/alpha`, program: "/bin/zsh", command: "omp", title: "Build phone UI", hibernated: true },
  { id: 2, cwd: `${s.home}/beta`, program: "/bin/zsh", title: "Terminal", hibernated: true },
] }] }] };
s.saveTree();
const inspect = JSON.stringify({ panes: [{ pane: 1, hibernated: true, omp_session_file: s.transcriptPath }, { pane: 2, hibernated: true, omp_session_file: null }] });
writeFileSync(`${s.home}/inspect.json`, inspect);
const db = new Database(`${s.home}/.omp/agent/history.db`);
db.run("CREATE TABLE history (id INTEGER PRIMARY KEY, prompt TEXT UNIQUE, created_at INTEGER, cwd TEXT, session_id TEXT)");
db.run("CREATE TABLE session_titles (session_id TEXT PRIMARY KEY, title TEXT, updated_at INTEGER)");
db.run("INSERT INTO history (prompt, created_at, cwd, session_id) VALUES ('Fix the build', 1, '/x', ?)", [s.session]);
db.close();
s.timings = { ...s.timings, wakeMs: 1500 };
beforeAll(() => s.start(), 6000);
afterAll(() => s.close());

test("a hibernated omp is listed idle with its age, and its chat opens without waking it", async () => {
  const state = await s.state();
  const row = item(state, 1);
  expect(row).toMatchObject({ hibernated: true, status: "idle", starting: false, live: null, agent: { sessionId: s.session } });
  expect(row.since).toBe(obj(row.agent).lastActivity);
  expect(Number(row.since)).toBeGreaterThan(0);
  expect(item(state, 2)).toMatchObject({ hibernated: false, status: null, agent: null });

  const events = new Events();
  await events.open(s, "?block=1&view=chat");
  const chat = obj(await events.take("chat"));
  expect(JSON.stringify(chat)).toContain("Fix the build");
  events.close();
  expect(s.calls()).toEqual([]);
});

test("a hibernated session isn't offered as closed; without its pane it is", async () => {
  const closed = async () => arr(obj(await (await s.get("/api/closed")).json()).sessions).map((c) => obj(c).id);
  expect(await closed()).not.toContain(s.session);
  const original = JSON.stringify(s.tree);
  s.tree = { sessions: [{ id: 4, name: "Default", shown: true, parked: [], tabs: [] }] };
  s.saveTree();
  s.signal();
  await until(async () => (await closed()).includes(s.session), "the closed session offered");
  s.tree = JSON.parse(original);
  s.saveTree();
  s.signal();
  await until(async () => item(await s.state(), 1)?.hibernated, "the pane listed again");
});

test("an omp whose session Tern doesn't name stays hibernated rather than starting", async () => {
  writeFileSync(`${s.home}/inspect.json`, '{"panes":[]}');
  s.signal();
  const row = await until(async () => {
    const r = item(await s.state(), 1);
    return r.agent === null ? r : null;
  }, "the unnamed session");
  expect(row).toMatchObject({ hibernated: true, starting: false, status: null });
  writeFileSync(`${s.home}/inspect.json`, inspect);
  s.signal();
  await until(async () => item(await s.state(), 1).agent, "the session named again");
});

test("a refused key or a bad send leaves it asleep", async () => {
  s.clearCalls();
  expect((await s.action(1, "keys", { keys: ["nope"] })).status).toBe(502);
  expect((await s.action(1, "submit", { text: "hello", id: "!" })).status).toBe(400);
  expect(s.calls()).toEqual([]);
});

test("an omp that doesn't connect after the wake is reported, and nothing is typed", async () => {
  s.clearCalls();
  const r = await s.action(1, "submit", { text: "hello" });
  expect(r.status).toBe(502);
  expect(String(obj(await r.json()).error)).toContain("didn't connect");
  expect(s.calls()).toEqual([["wake", "1"]]);
});

test("a wake Tern refuses reaches the phone, and nothing is typed", async () => {
  s.clearCalls();
  writeFileSync(`${s.home}/fail`, "tern wake: no such pane\n");
  writeFileSync(`${s.home}/exit`, "1");
  const r = await s.action(1, "submit", { text: "hello" });
  rmSync(`${s.home}/fail`);
  rmSync(`${s.home}/exit`);
  expect(r.status).toBe(502);
  expect(obj(await r.json()).error).toBe("tern wake: no such pane");
  expect(s.calls()).toEqual([["wake", "1"]]);
});

test("a message wakes the omp once and goes to it only when it has connected, though Tern lists it awake before", async () => {
  s.clearCalls();
  const first = s.action(1, "submit", { text: "carry on", id: "send-0001" });
  await until(() => s.calls().length > 0, "the wake");
  Object.assign(obj(arr(obj(arr(obj(arr(s.tree.sessions)[0]).tabs)[0]).blocks)[0]), { hibernated: false, title: "Awake" });
  s.saveTree();
  s.signal();
  const loading = await until(async () => {
    const r = item(await s.state(), 1);
    return r.title === "Awake" ? r : null;
  }, "Tern's new list");
  expect(loading).toMatchObject({ hibernated: true, status: "idle", agent: { sessionId: s.session } });
  // Sent once Tern no longer lists the pane as hibernated, before its omp connects.
  const sent = [first, s.action(1, "submit", { text: "carry on", id: "send-0001" })];
  const omp = new Extension(s);
  omp.snapshot.status = "idle";
  await omp.connect();
  for (const r of await Promise.all(sent)) expect(await r.json()).toEqual({ ok: true });
  expect(await omp.take("set")).toMatchObject({ text: "carry on" });
  expect(s.calls().map((c) => c[0])).toEqual(["wake", "send"]);
  expect(item(await s.state(), 1)).toMatchObject({ hibernated: false, status: "idle" });
});
