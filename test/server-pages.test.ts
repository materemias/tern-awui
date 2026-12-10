import { afterAll, beforeAll, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { arr, obj } from "../lib/json";
import { Events, Sandbox, item } from "./server-harness";

// Beside a shell: a whiteboard (7), a plugin's canvas panel (8) and three browser blocks (9-11), as `tern ls`
// lists them; Tern's window holds 9 and 10, while 11 sits in another window.
const s = new Sandbox();
const blocks = arr(obj(arr(obj(arr(s.tree.sessions)[0]).tabs)[0]).blocks);
blocks.push(
  { id: 7, cwd: `${s.home}/alpha`, program: "", title: "", canvas: "canvas:6680c356" },
  { id: 8, cwd: `${s.home}/alpha`, program: "tern.canvas", title: "Plugin panel", pip: { owner: 1, corner: "tr" } },
  { id: 9, cwd: `${s.home}/alpha`, program: "", title: "", browser: "https://example.test:8796/#/misi?d=1" },
  { id: 10, cwd: `${s.home}/alpha`, program: "", title: "", browser: "https://driven.test/" },
  { id: 11, cwd: `${s.home}/beta`, program: "", title: "", browser: "https://elsewhere.test/" },
);
s.saveTree();
writeFileSync(`${s.home}/browser-blocks`, JSON.stringify({ ok: { blocks: [
  { block: 9, url: "https://example.test:8796/#/misi?d=1", title: "Ellenőrző", driven: false },
  { block: 10, url: "https://driven.test/", title: "Driven", driven: true },
] } }));
beforeAll(() => s.start(), 6000);
afterAll(() => s.close());

test("canvas blocks and a page in another window stay off the list; a browser block is a page row named after its host", async () => {
  const state = await s.state();
  const listed = arr(state.projects).flatMap((p) => arr(obj(p).items)).map((i) => obj(i).block);
  expect(listed.filter((b) => ["7", "8", "9", "10", "11"].includes(String(b))).sort()).toEqual(["10", "9"]);
  expect(item(state, 9)).toMatchObject({ title: "example.test:8796", page: "https://example.test:8796/#/misi?d=1", doc: null, branch: null, icon: "\u{F059F}" });
  expect(item(state, 10).page).toBe("https://driven.test/");
});

test("an open page streams Tern's screenshot, releasing a page no script drove and leaving a driven one driven", async () => {
  const ops = () => s.calls().filter((c) => c[0] === "browser").map((c) => obj(JSON.parse(c[1])));
  for (const [block, title, released] of [[9, "Ellenőrző", true], [10, "Driven", false]] as const) {
    s.clearCalls();
    const events = new Events();
    await events.open(s, `?block=${block}&view=chat`);
    expect(await events.take("page")).toEqual({ url: String(item(await s.state(), block).page), title, image: "data:image/jpeg;base64,SlBFRw==", error: null });
    events.close();
    expect(ops().map((o) => o.op)).toEqual(released ? ["blocks", "capture", "release"] : ["blocks", "capture"]);
  }
});

test("a page can't be parked from the phone", async () => {
  const r = await s.post("/api/blocks/9/park", {});
  expect(r.status).toBe(409);
});
