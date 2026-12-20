import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { HASH, PNG, T0, Transcript, call, image, text } from "../test/fixtures";
import { INLINE_IMAGE_CHARS, TranscriptImages, lastStop, parseChat, pendingCall, readChatFile, recapStale, scanFacts, type ChatEntry } from "./transcript";

const dir = mkdtempSync(`${tmpdir()}/tern-awui-transcript-`);
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let files = 0;
function file(content: string): string {
  const path = `${dir}/${++files}.jsonl`;
  writeFileSync(path, content);
  return path;
}

const roles = (entries: ChatEntry[]) => entries.map((e) => e.role);
function only<R extends ChatEntry["role"]>(entries: ChatEntry[], role: R): Extract<ChatEntry, { role: R }>[] {
  return entries.filter((e): e is Extract<ChatEntry, { role: R }> => e.role === role);
}

describe("assistant markdown image transport", () => {
  const chat = (md: string) => {
    const t = new Transcript();
    t.say(md, 0);
    return parseChat(t.lines(), "", 80);
  };
  const srcHash = (src: string) => /\/api\/blob\/([0-9a-f]{64})/.exec(src)![1];

  test("discovers inline and reference images without changing markdown, links or code", async () => {
    const cache = new TranscriptImages();
    const inline = `${dir}/inline.png`;
    const reference = `${dir}/reference image.png`;
    const code = `${dir}/code-only.png`;
    for (const path of [inline, reference, code]) writeFileSync(path, PNG);
    const md = [
      `![Corrected queued message](${inline})`,
      `![Reference][after]\n\n[after]: <${reference}> "Queue image"`,
      `[download](${code})`,
      `\`![literal](${code})\``,
      "```md", `![fenced](${code})`, "```",
      "![remote](https://example.test/image.png)",
      "![inline](data:image/png;base64,aGVsbG8=)",
    ].join("\n\n");
    const entry = only((await cache.attach(chat(md))).entries, "assistant")[0];
    expect(entry.text).toBe(md);
    expect(Object.keys(entry.imageSources!)).toEqual([inline, reference]);
    for (const src of Object.values(entry.imageSources!)) expect((await cache.get(srcHash(src)))?.bytes).toEqual(new Uint8Array(PNG));
  });

  test("local:// images resolve in the session's local folder, never outside it", async () => {
    const cache = new TranscriptImages();
    const local = `${dir}/session/local`;
    mkdirSync(local, { recursive: true });
    writeFileSync(`${local}/shot.png`, PNG);
    writeFileSync(`${dir}/session/outside.png`, PNG);
    const md = "![a](local://shot.png)\n\n![b](local://../outside.png)\n\n![c](local://missing.png)";
    const entry = only((await cache.attach(chat(md), local)).entries, "assistant")[0];
    expect(Object.keys(entry.imageSources!)).toEqual(["local://shot.png"]);
    // Without the folder (a session whose transcript is unknown) the name stays as written.
    expect(only((await cache.attach(chat(md))).entries, "assistant")[0].imageSources).toBeUndefined();
  });

  test("only the displayed assistant path authorizes local files, never user text or abandoned branches", async () => {
    const cache = new TranscriptImages();
    const path = `${dir}/abandoned.png`;
    writeFileSync(path, PNG);
    const t = new Transcript();
    const prompt = t.user(`![user](${path})`, 0);
    t.say(`![abandoned](${path})`, 1);
    const leaf = t.assistant([text("No screenshot")], 2, { parent: prompt });
    const result = await cache.attach(parseChat(t.lines(), leaf, 80));
    expect(only(result.entries, "assistant")[0].imageSources).toBeUndefined();
    expect(await cache.get(new Bun.CryptoHasher("sha256").update(PNG).digest("hex"))).toBeUndefined();
  });

  test("rejects missing files, symlinks, directories, non-images, wrong extensions and oversized files", async () => {
    const valid = `${dir}/validation.png`;
    const invalid = `${dir}/html.png`;
    const mismatch = `${dir}/wrong.jpg`;
    const link = `${dir}/linked.png`;
    const folder = `${dir}/folder.png`;
    const large = `${dir}/large.png`;
    writeFileSync(valid, PNG);
    writeFileSync(invalid, "<html>not an image</html>");
    writeFileSync(mismatch, PNG);
    symlinkSync(valid, link);
    mkdirSync(folder);
    writeFileSync(large, "");
    truncateSync(large, 16 * 1024 * 1024 + 1);
    const paths = [`${dir}/missing.png`, invalid, mismatch, link, folder, large, `file://${valid}`, "//server/share.png", "relative.png"];
    const cache = new TranscriptImages();
    const md = paths.map((path) => `![invalid](${path})`).join("\n");
    const entry = only((await cache.attach(chat(md))).entries, "assistant")[0];
    expect(entry.text).toBe(md);
    expect(entry.imageSources).toBeUndefined();
  });

  test("an opened markdown file resolves images relative to itself and decodes absolute ones; chat replies never do", async () => {
    const cache = new TranscriptImages();
    mkdirSync(`${dir}/readme/docs`, { recursive: true });
    writeFileSync(`${dir}/readme/docs/demo shot.png`, PNG);
    writeFileSync(`${dir}/sibling.png`, PNG);
    const absolute = `${dir}/readme/docs/demo%20shot.png#frag`;
    const md = [
      "![demo](docs/demo%20shot.png)",
      "![parent](../sibling.png?raw=1)",
      `![absolute](${absolute})`,
      "![remote](https://example.test/image.png)",
      "![share](//server/share.png)",
      "![anchor](#top)",
      "![missing](docs/missing.png)",
    ].join("\n\n");
    const sources = (await cache.doc(md, `${dir}/readme/README.md`))!;
    expect(Object.keys(sources)).toEqual(["docs/demo%20shot.png", "../sibling.png?raw=1", absolute]);
    for (const src of Object.values(sources)) expect((await cache.get(srcHash(src)))?.bytes).toEqual(new Uint8Array(PNG));
    expect(only((await cache.attach(chat(md))).entries, "assistant")[0].imageSources).toBeUndefined();
  });

  test("unchanged polls reuse the same byte snapshot; changed files get new content hashes", async () => {
    const cache = new TranscriptImages();
    const path = `${dir}/cached.png`;
    writeFileSync(path, PNG);
    const md = `![cached](${path})`;
    const first = only((await cache.attach(chat(md))).entries, "assistant")[0].imageSources![path];
    const bytes = (await cache.get(srcHash(first)))!.bytes;
    const again = only((await cache.attach(chat(md))).entries, "assistant")[0].imageSources![path];
    expect(again).toBe(first);
    expect((await cache.get(srcHash(again)))!.bytes).toBe(bytes);
    const changed = Buffer.concat([PNG, Buffer.from("changed")]);
    writeFileSync(path, changed);
    const next = only((await cache.attach(chat(md))).entries, "assistant")[0].imageSources![path];
    expect(next).not.toBe(first);
    expect((await cache.get(srcHash(next)))?.bytes).toEqual(new Uint8Array(changed));
    rmSync(path);
    expect((await cache.get(srcHash(next)))?.bytes).toEqual(new Uint8Array(changed));
  });

  test("a single chat beyond the byte-entry capacity still resolves every image and rejects changed refill paths", async () => {
    const cache = new TranscriptImages();
    const paths: string[] = [];
    const images: Uint8Array<ArrayBuffer>[] = [];
    for (let i = 0; i < 130; i++) {
      const path = `${dir}/eviction-${i}.png`;
      const bytes = Buffer.concat([PNG, Buffer.from(String(i))]);
      writeFileSync(path, bytes);
      paths.push(path);
      images.push(bytes);
    }
    const md = paths.map((path) => `![image](${path})`).join("\n");
    const sources = only((await cache.attach(chat(md))).entries, "assistant")[0].imageSources!;
    expect(Object.keys(sources).length).toBe(130);
    // Both paths are evicted from the 128-entry byte cache; their indexed hashes remain authorized.
    writeFileSync(paths[0], Buffer.concat([PNG, Buffer.from("replaced")]));
    expect(await cache.get(srcHash(sources[paths[0]]))).toBeUndefined();
    for (let i = 1; i < paths.length; i++) {
      expect((await cache.get(srcHash(sources[paths[i]])))?.bytes).toEqual(images[i]);
    }
    const again = only((await cache.attach(chat(md))).entries, "assistant")[0].imageSources!;
    expect(again[paths[1]]).toBe(sources[paths[1]]);
    expect(again[paths[0]]).not.toBe(sources[paths[0]]);
  });

  test("the byte-size limit refills authorized images and tries a surviving duplicate path", async () => {
    const cache = new TranscriptImages();
    const paths: string[] = [];
    for (let i = 0; i < 5; i++) {
      const path = `${dir}/size-limit-${i}.png`;
      writeFileSync(path, Buffer.concat([PNG, Buffer.from(String(i))]));
      truncateSync(path, 14 * 1024 * 1024);
      paths.push(path);
    }
    const duplicate = `${dir}/size-duplicate.png`;
    writeFileSync(duplicate, Buffer.concat([PNG, Buffer.from("0")]));
    truncateSync(duplicate, 14 * 1024 * 1024);
    const md = [paths[0], duplicate, ...paths.slice(1)].map((path) => `![large](${path})`).join("\n");
    const sources = only((await cache.attach(chat(md))).entries, "assistant")[0].imageSources!;
    expect(sources[duplicate]).toBe(sources[paths[0]]);
    // Five 14 MiB images exceed 64 MiB, so the shared first image's bytes were evicted.
    rmSync(paths[0]);
    const restored = await cache.get(srcHash(sources[duplicate]));
    expect(restored?.bytes.byteLength).toBe(14 * 1024 * 1024);
    expect(restored?.bytes.subarray(0, PNG.byteLength)).toEqual(new Uint8Array(PNG));
    for (const path of paths.slice(1)) expect((await cache.get(srcHash(sources[path])))?.bytes.byteLength).toBe(14 * 1024 * 1024);
  });

  test("a reply's lone <img> tags resolve, relative ones against the session folder; markup with handlers does not", async () => {
    const cache = new TranscriptImages();
    const cwd = `${dir}/project/sub`;
    mkdirSync(cwd, { recursive: true });
    writeFileSync(`${dir}/project/up.png`, PNG);
    writeFileSync(`${cwd}/here.png`, PNG);
    const md = [
      '<img src="../up.png" alt="Portrait">',
      `Inline <img src='${cwd}/here.png' width="200"> too.`,
      '<img src="here.png" onerror="alert(1)">',
      '<img src="https://example.test/a.png" alt="remote">',
    ].join("\n\n");
    const sources = only((await cache.attach(chat(md), undefined, cwd)).entries, "assistant")[0].imageSources!;
    expect(Object.keys(sources)).toEqual(["../up.png", `${cwd}/here.png`]);
    // Without the session folder only the absolute path resolves.
    expect(Object.keys(only((await cache.attach(chat(md))).entries, "assistant")[0].imageSources!)).toEqual([`${cwd}/here.png`]);
  });
});

describe("parseChat turns", () => {
  test("a prompt, a tool round and a final answer make one turn timed from the prompt", () => {
    const t = new Transcript();
    const prompt = t.user("fix the build", 1000);
    t.assistant([text("Looking."), call("c1", "bash", { i: "Running build", command: "bun run build" })], 2000, { stop: "toolUse" });
    t.result("c1", "bash", 3000);
    t.say("Fixed.", 9000);
    const { entries } = parseChat(t.lines(), "", 80);
    expect(roles(entries)).toEqual(["user", "assistant", "tools", "assistant", "turn"]);
    expect(entries[0]).toMatchObject({ role: "user", id: prompt, text: "fix the build", ts: T0 + 1000 });
    expect(only(entries, "turn")[0]).toMatchObject({ ms: 8000, model: "claude-test" });
  });

  test("an advisor note after the answer reopens the turn: the reply to it ends it again, timed from the prompt", () => {
    const t = new Transcript();
    t.user("fix the build", 1000);
    t.say("Fixed.", 5000);
    t.advisor([{ note: "Key: stale cache" }], 6000);
    t.assistant([call("c1", "bash", { i: "Rechecking", command: "bun test" })], 7000, { stop: "toolUse" });
    t.result("c1", "bash", 8000);
    t.say("Cache fixed too.", 10000);
    const { entries } = parseChat(t.lines(), "", 80);
    expect(roles(entries)).toEqual(["user", "assistant", "turn", "advisor", "tools", "assistant", "turn"]);
    expect(only(entries, "turn").map((e) => e.ms)).toEqual([4000, 9000]);
  });

  test("an assistant message that stops for tools does not end the turn", () => {
    const t = new Transcript();
    t.user("go", 0);
    t.assistant([call("c1", "read", { path: "a.ts" })], 100, { stop: "toolUse" });
    const { entries } = parseChat(t.lines(), "", 80);
    expect(roles(entries)).toEqual(["user", "tools"]);
  });

  test("a turn without a prompt on the path is not timed", () => {
    const t = new Transcript();
    t.say("hello on my own", 100);
    expect(roles(parseChat(t.lines(), "", 80).entries)).toEqual(["assistant"]);
  });

  test("a /btw steer (omp ≥ 19.8.2) is a prompt marked btw: it starts a turn while idle, string or parts", () => {
    const t = new Transcript();
    t.user("fix the build", 1000);
    t.say("Fixed.", 2000);
    const steer = t.btw("also check the docs", 3000);
    t.say("Docs fine.", 5000);
    t.btw([text("and the changelog")], 6000);
    const { entries } = parseChat(t.lines(), "", 80);
    expect(roles(entries)).toEqual(["user", "assistant", "turn", "user", "assistant", "turn", "user"]);
    expect(only(entries, "user").map((e) => e.via)).toEqual([undefined, "btw", "btw"]);
    expect(only(entries, "user")[1]).toMatchObject({ id: steer, text: "also check the docs", ts: T0 + 3000 });
    expect(only(entries, "turn")[1].ms).toBe(2000);
  });

  test("a btw-inject row not attributed to the user is no prompt, as omp counts it", () => {
    const t = new Transcript();
    t.user("go", 1000);
    t.event({ type: "custom_message", customType: "btw-inject", content: "agent note", display: true, attribution: "agent" }, 2000);
    expect(roles(parseChat(t.lines(), "", 80).entries)).toEqual(["user"]);
  });

  test("a skill command shows as typed, not the skill's text; a collab guest's prompt is marked guest", () => {
    const t = new Transcript();
    t.event({ type: "custom_message", customType: "skill-prompt", content: "[IMPORTANT: User invoked the \"audit\" skill…]\n\n# Audit", display: true, attribution: "user", details: { name: "audit", args: "lib/", path: "/s/audit/SKILL.md" } }, 1000);
    t.say("Audited.", 2000);
    t.event({ type: "custom_message", customType: "collab-prompt", content: "show alternatives", display: true, attribution: "user", details: { from: "guest" } }, 3000);
    t.event({ type: "custom_message", customType: "skill-prompt", content: "# Polish", display: true, attribution: "user", details: { name: "polish", args: "" } }, 4000);
    const users = only(parseChat(t.lines(), "", 80).entries, "user");
    expect(users.map((e) => [e.text, e.via])).toEqual([["/skill:audit lib/", "skill"], ["show alternatives", "guest"], ["/skill:polish", "skill"]]);
  });

  test("a steer mid-run keeps the changed files made before it: the turn's end lists them all", () => {
    const t = new Transcript("sess", "/tmp/proj");
    t.user("change things", 0);
    t.assistant([call("w1", "write", { path: "a.txt", content: "x" })], 10, { stop: "toolUse" });
    t.result("w1", "write", 20, { details: { resolvedPath: "/tmp/proj/a.txt" } });
    t.btw("also b", 30);
    t.assistant([call("w2", "write", { path: "b.txt", content: "y" })], 40, { stop: "toolUse" });
    t.result("w2", "write", 50, { details: { resolvedPath: "/tmp/proj/b.txt" } });
    t.say("Done.", 60);
    expect(only(parseChat(t.lines(), "", 80).entries, "turn")[0].files?.map((f) => f.path)).toEqual(["a.txt", "b.txt"]);
  });

  test("blank text parts, non-message rows and broken lines are skipped", () => {
    const t = new Transcript();
    t.user("q", 0);
    t.custom(10);
    t.assistant([text("   "), text("real")], 20);
    const lines = [...t.lines().slice(0, -1), "{not json", t.lines().at(-1)!];
    const { entries } = parseChat(lines, "", 80);
    expect(only(entries, "assistant").map((e) => e.text)).toEqual(["real"]);
  });

  test("a turn's edit and write calls become its changed files with line counts", () => {
    const t = new Transcript("sess", "/tmp/proj");
    t.user("change things", 0);
    t.assistant(
      [
        call("e1", "edit", { input: "[lib/a.ts#AB12]\nPUT 1.=1:\n+x\n[docs/b.md#CD34]\nPUT >2:\n+y" }),
        call("w1", "write", { path: "notes.txt", content: "one\ntwo\n" }),
        call("w2", "write", { path: "local://scratch.md", content: "skip" }),
        call("e2", "edit", { input: "[lib/a.ts#EF56]\nPUT 3.=3:\n+z" }),
        call("e3", "edit", { input: "[x.ts#0000]\nPUT 1.=1:\n+q" }),
        call("e4", "edit", { input: "[local://plan.md#AAAA]\nPUT 1.=1:\n+p\n[lib/c.ts#BBBB]\nPUT 1.=1:\n+c" }),
      ],
      10,
      { stop: "toolUse" },
    );
    t.result("e1", "edit", 20, {
      details: {
        perFileResults: [
          { path: "/tmp/proj/lib/a.ts", diff: " 1|ctx\n-2|old\n+2|new\n+3|more" },
          { path: "/tmp/proj/docs/b.md", diff: "+3|y" },
        ],
      },
    });
    t.result("w1", "write", 21, { details: { resolvedPath: "/tmp/proj/notes.txt" } });
    t.result("w2", "write", 22, { details: { resolvedPath: "/home/x/.omp/local/scratch.md" } });
    t.result("e2", "edit", 23, { details: { path: "/tmp/proj/lib/a.ts", diff: "-3|a\n+3|z" } });
    t.result("e3", "edit", 24, { isError: true, details: { diff: "", errorKind: "unseen_lines" } });
    // A call naming a `local://` file beside a project file: only the project file counts.
    t.result("e4", "edit", 25, {
      details: { perFileResults: [{ path: "/home/x/.omp/s/local/plan.md", diff: "+1|p" }, { path: "/tmp/proj/lib/c.ts", diff: "-1|a\n+1|c" }] },
    });
    t.say("Done.", 30);
    const turn = only(parseChat(t.lines(), "", 80).entries, "turn")[0];
    expect(turn.files).toEqual([
      { path: "lib/a.ts", added: 3, removed: 2 },
      { path: "docs/b.md", added: 1, removed: 0 },
      // A write may overwrite a whole file: its content's length says nothing about the lines changed.
      { path: "notes.txt", added: null, removed: null },
      { path: "lib/c.ts", added: 1, removed: 1 },
    ]);
  });

  test("a turn without file changes carries no files", () => {
    const t = new Transcript();
    t.user("q", 0);
    t.say("a", 10);
    expect(only(parseChat(t.lines(), "", 80).entries, "turn")[0]).not.toHaveProperty("files");
  });

  test("limit keeps the newest entries", () => {
    const t = new Transcript();
    for (let i = 0; i < 5; i++) {
      t.user(`p${i}`, i * 10);
      t.say(`a${i}`, i * 10 + 5);
    }
    const { entries } = parseChat(t.lines(), "", 3);
    expect(entries.map((e) => ("text" in e ? e.text : e.role))).toEqual(["p4", "a4", "turn"]);
  });

  test("a row without a timestamp falls back to the message's own", () => {
    const t = new Transcript();
    t.user("x", 500);
    delete t.rows.at(-1)!.timestamp;
    expect(parseChat(t.lines(), "", 80).entries[0].ts).toBe(T0 + 500);
  });
});

describe("parseChat cache misses", () => {
  const warm = { input: 2, cacheRead: 50_000, cacheWrite: 300 };
  const cold = { input: 4, cacheRead: 0, cacheWrite: 124_000 };
  const reply = (t: Transcript, at: number, usage: Record<string, number>) => t.assistant([text(`r${at}`)], at, { usage });

  test("a reply that rewrote the cache after one that read it is marked above it, with the resent tokens", () => {
    const t = new Transcript();
    t.user("one", 0);
    reply(t, 10, warm);
    t.user("whats new", 20);
    reply(t, 30, cold);
    const entries = parseChat(t.lines(), "", 80).entries;
    expect(roles(entries)).toEqual(["user", "assistant", "turn", "user", "cacheMiss", "assistant", "turn"]);
    expect(only(entries, "cacheMiss")[0]).toEqual({ role: "cacheMiss", tokens: 124_004, ts: T0 + 30 });
  });

  test("no mark for a first reply, a small previous read, any read now, or a small rewrite", () => {
    const cases = [
      [cold],
      [{ ...warm, cacheRead: 2047 }, cold],
      [warm, { ...cold, cacheRead: 1 }],
      [warm, { input: 1000, cacheRead: 0, cacheWrite: 1000 }],
      [warm, { input: 90_000, cacheRead: 0, cacheWrite: 0 }],
    ];
    for (const usages of cases) {
      const t = new Transcript();
      t.user("q", 0);
      usages.forEach((u, i) => reply(t, 10 + i, u));
      expect(only(parseChat(t.lines(), "", 80).entries, "cacheMiss")).toEqual([]);
    }
  });

  test("a reply without usage (aborted) keeps the earlier read as the baseline", () => {
    const t = new Transcript();
    t.user("q", 0);
    reply(t, 10, warm);
    reply(t, 20, { input: 0, cacheRead: 0, cacheWrite: 0 });
    reply(t, 30, cold);
    expect(only(parseChat(t.lines(), "", 80).entries, "cacheMiss").map((e) => e.ts)).toEqual([T0 + 30]);
  });

  test("a miss right after a compaction is still marked, as Tern shows it live", () => {
    const t = new Transcript();
    t.user("q", 0);
    reply(t, 10, warm);
    t.event({ type: "compaction", summary: "s" }, 15);
    t.user("whats new", 20);
    reply(t, 30, cold);
    expect(only(parseChat(t.lines(), "", 80).entries, "cacheMiss").map((e) => e.ts)).toEqual([T0 + 30]);
  });
});

describe("parseChat tool groups", () => {
  test("consecutive calls share a group; text between them starts a new one", () => {
    const t = new Transcript();
    t.user("go", 0);
    t.assistant([call("a", "read", { path: "x" }), call("b", "grep", { pattern: "y" })], 10, { stop: "toolUse" });
    t.result("a", "read", 11);
    t.result("b", "grep", 12);
    t.assistant([call("c", "find", { query: "z" })], 20, { stop: "toolUse" });
    t.result("c", "find", 21);
    t.assistant([text("between"), call("d", "bash", { command: "ls" })], 30, { stop: "toolUse" });
    const groups = only(parseChat(t.lines(), "", 80).entries, "tools");
    expect(groups.map((g) => g.calls.map((c) => c.name))).toEqual([["read", "grep", "find"], ["bash"]]);
  });

  test("intents follow the key priority; eval's title wins and its code is a last resort", () => {
    const t = new Transcript();
    t.user("go", 0);
    t.assistant(
      [
        call("1", "bash", { command: "ls -la", i: "Listing files" }),
        call("2", "eval", { title: "Load data", code: "import x\nprint(x)" }),
        call("3", "eval", { code: "\n  first = 1\nsecond = 2" }),
        call("4", "web", { url: "https://example.com", description: "docs" }),
        call("5", "odd", { count: 3 }),
        call("6", "bash", { command: "x".repeat(400) }),
        call("7", "bash", { i: 42, command: "fallback when i is not a string" }),
      ],
      10,
      { stop: "toolUse" },
    );
    const intents = only(parseChat(t.lines(), "", 80).entries, "tools")[0].calls.map((c) => c.intent);
    expect(intents).toEqual(["Listing files", "Load data", "first = 1", "https://example.com", "", "x".repeat(160), "fallback when i is not a string"]);
  });

  test("a failed result marks only its own call", () => {
    const t = new Transcript();
    t.user("go", 0);
    t.assistant([call("a", "bash", { command: "ok" }), call("b", "bash", { command: "boom" })], 10, { stop: "toolUse" });
    t.result("a", "bash", 11);
    t.result("b", "bash", 12, { isError: true, content: "exit 1" });
    const calls = only(parseChat(t.lines(), "", 80).entries, "tools")[0].calls;
    expect(calls.map((c) => c.error === true)).toEqual([false, true]);
  });

  test("a result's own output gives its call facts; unrecognised output gives none", () => {
    const t = new Transcript();
    t.user("check", 0);
    const calls = [
      call("a", "bash", { command: "bun run typecheck 2>&1 | tail -3 && bun test 2>&1 | tail -6" }),
      call("b", "bash", { command: "ls" }),
      call("c", "grep", { pattern: "x" }),
    ];
    t.assistant(calls, 10, { stop: "toolUse" });
    const bun = "$ tsc -p .\n(fail) chat > keeps the draft [1.20ms]\n\n 24 pass\n 1 fail\n 61 expect() calls\nRan 25 tests across 3 files. [212.00ms]\n\n\nCommand exited with code 1";
    t.result("a", "bash", 11, { isError: true, content: bun });
    t.result("b", "bash", 12, { content: "README.md\nlib\n" });
    t.result("c", "grep", 13, { content: "# a.ts\n*1: x", details: { matchCount: 4, fileCount: 2, truncated: false } });
    const facts = only(parseChat(t.lines(), "", 80).entries, "tools")[0].calls.map((c) => c.facts);
    expect(facts).toEqual(["no type errors · 24 passed · 1 failed: chat > keeps the draft", undefined, "4 results in 2 files"]);
  });

  test("a todo result sets the group's list from details.phases; the newest one wins", () => {
    const t = new Transcript();
    t.user("plan", 0);
    t.assistant([call("t1", "todo", { op: "init" })], 10, { stop: "toolUse" });
    t.result("t1", "todo", 11, {
      details: { op: "init", phases: [{ name: "Research", tasks: [{ content: "Study", status: "in_progress" }] }] },
    });
    t.assistant([call("t2", "todo", { op: "update" })], 20, { stop: "toolUse" });
    t.result("t2", "todo", 21, {
      details: {
        phases: [
          { name: "Research", tasks: [{ content: "Study", status: "completed" }] },
          { name: "Build", tasks: [{ content: "Server" }, { content: "Deploy", status: "blocked", blocker: "no creds" }] },
        ],
      },
    });
    const todo = only(parseChat(t.lines(), "", 80).entries, "tools")[0].todo;
    expect(todo).toEqual([
      { name: "Research", tasks: [{ content: "Study", status: "completed" }] },
      {
        name: "Build",
        tasks: [
          { content: "Server", status: "pending" },
          { content: "Deploy", status: "blocked", blocker: "no creds" },
        ],
      },
    ]);
  });

  test("a todo result without phases (or another tool's phases) leaves the list alone", () => {
    const t = new Transcript();
    t.user("plan", 0);
    t.assistant([call("t1", "todo", {}), call("x", "other", {})], 10, { stop: "toolUse" });
    t.result("t1", "todo", 11, { details: { op: "view" } });
    t.result("x", "other", 12, { details: { phases: [{ name: "Not a todo", tasks: [] }] } });
    expect(only(parseChat(t.lines(), "", 80).entries, "tools")[0].todo).toBeNull();
  });

  test("a subagent's yielded text is its reply; a yield without text stays a tool line", () => {
    const t = new Transcript();
    t.user("sleep", 0);
    t.assistant([call("b", "bash", { i: "Sleeping" })], 10, { stop: "toolUse" });
    t.result("b", "bash", 20);
    t.assistant([call("y", "yield", { data: { result: "I slept." } })], 30, { stop: "toolUse" });
    t.result("y", "yield", 31);
    t.assistant([call("y2", "yield", { data: { files: 2 } })], 40, { stop: "toolUse" });
    const entries = parseChat(t.lines(), "", 80).entries;
    expect(roles(entries)).toEqual(["user", "tools", "assistant", "tools"]);
    expect(only(entries, "assistant")[0]).toEqual({ role: "assistant", text: "I slept.", ts: T0 + 30 });
    expect(only(entries, "tools").map((g) => g.calls.map((c) => c.name))).toEqual([["bash"], ["yield"]]);
  });

  test("a reply part with stretchtext markup carries its block id: message timestamp and part index", () => {
    const t = new Transcript();
    t.user("explain", 0);
    t.assistant([text("Plain."), call("b", "bash", {}), text("A {{b|b long}}.")], 10, { stop: "toolUse" });
    const replies = only(parseChat(t.lines(), "", 80).entries, "assistant");
    expect(replies.map((r) => r.block)).toEqual([undefined, `${T0 + 10}.2`]);
  });
});

describe("parseChat images", () => {
  test("blob refs become /api/blob URLs, small inline data a data: URL; others are dropped", () => {
    const t = new Transcript();
    t.user(
      [
        text("look"),
        image(`blob:sha256:${HASH}`),
        image("aGVsbG8=", "image/jpeg"),
        image("A".repeat(INLINE_IMAGE_CHARS + 1)),
        image("not base64!"),
        image("aGVsbG8=", "image/svg+xml"),
        image("aGVsbG8=", "constructor"),
        image("aGVsbG8=", "__proto__"),
        image("blob:sha256:short"),
      ],
      0,
    );
    const [user] = only(parseChat(t.lines(), "", 80).entries, "user");
    expect(user.images).toEqual([{ src: `/api/blob/${HASH}?type=image%2Fpng` }, { src: "data:image/jpeg;base64,aGVsbG8=" }]);
  });

  test("an image-only prompt is shown; an empty one is not, but still starts the turn", () => {
    const t = new Transcript();
    t.user([image(`blob:sha256:${HASH}`)], 0);
    t.say("nice picture", 10);
    t.user([text("  ")], 20);
    t.say("?", 50);
    const { entries } = parseChat(t.lines(), "", 80);
    expect(roles(entries)).toEqual(["user", "assistant", "turn", "assistant", "turn"]);
    expect(only(entries, "user")[0].text).toBe("");
    expect(only(entries, "turn")[1].ms).toBe(30);
  });

  test("images a tool returned attach to the call's group", () => {
    const t = new Transcript();
    t.user("screenshot", 0);
    t.assistant([call("s", "browser", { i: "Taking screenshot" })], 10, { stop: "toolUse" });
    t.result("s", "browser", 11, { content: [text("done"), image(`blob:sha256:${HASH}`, "image/webp")] });
    expect(only(parseChat(t.lines(), "", 80).entries, "tools")[0].images).toEqual([{ src: `/api/blob/${HASH}?type=image%2Fwebp` }]);
  });
});

describe("parseChat asks and advisor notes", () => {
  const FORM = `<form><fieldset><legend>Which?</legend>
    <label><input type="radio" name="pick" value="a" checked> A</label>
    <label><input type="radio" name="pick" value="b"> B</label>
  </fieldset></form>`;
  const ask = (id: string) => call(id, "ask", { i: "Choosing", html: FORM });

  test("an open ask carries its form, the fields omp walks and the first question", () => {
    const t = new Transcript();
    t.user("decide", 0);
    t.assistant([ask("q1")], 10, { stop: "toolUse" });
    const [entry] = only(parseChat(t.lines(), "", 80).entries, "ask");
    expect(entry).toMatchObject({ id: "q1", html: FORM, question: "Which?", answer: null });
    expect(entry.fields.map((f) => f.name)).toEqual(["pick"]);
  });

  test("an ask written as questions[] gets the form omp ≥ 19 builds from it", () => {
    const t = new Transcript();
    t.user("decide", 0);
    const questions = [
      { id: "db", question: "Which <db>?", options: [{ label: "pg", description: "safe" }, "sqlite"], recommended: 1 },
      { question: "Why?", options: [] },
    ];
    t.assistant([call("q1", "ask", { questions })], 10, { stop: "toolUse" });
    const [entry] = only(parseChat(t.lines(), "", 80).entries, "ask");
    expect(entry).toMatchObject({ id: "q1", question: "Which <db>?", answer: null });
    expect(entry.fields).toMatchObject([
      { kind: "choice", name: "db", multi: false, other: true, options: [{ value: "pg", label: "pg — safe", checked: false }, { value: "sqlite", checked: true }] },
      { kind: "text", name: "q2", multiline: true },
    ]);
  });

  test("a question list omp 18 refused, or a malformed one, stays a failed or ordinary tool call", () => {
    const t = new Transcript();
    t.user("decide", 0);
    t.assistant([call("q1", "ask", { questions: [{ question: "Which?", options: ["a", "b"] }] })], 10, { stop: "toolUse" });
    t.result("q1", "ask", 11, { isError: true });
    t.assistant([call("q2", "ask", { questions: [{ options: ["a"] }] })], 12, { stop: "toolUse" });
    const entries = parseChat(t.lines(), "", 80).entries;
    expect(only(entries, "ask")).toEqual([]);
    expect(only(entries, "tools").flatMap((g) => g.calls)).toMatchObject([{ name: "ask", error: true }, { name: "ask" }]);
  });

  test("its result answers it: omp's answers as question lines, each followed by its option notes, a timeout noted, else the text", () => {
    const t = new Transcript();
    t.user("decide", 0);
    t.assistant([ask("q1")], 10, { stop: "toolUse" });
    t.result("q1", "ask", 11, {
      content: "User answers: …",
      details: {
        answers: [{ name: "pick", question: "Which?", answer: "B" }, { name: "ok", question: "Ship it?", answer: "Yes" }, { name: "n", question: "Note", answer: "" }],
        notes: [
          { name: "ok", question: "Ship it?", option: "", value: "Yes", text: "after\n review" },
          { name: "pick", question: "Which?", option: "Beta", value: "B", text: "keep it small" },
          { name: "pick", question: "Which?", option: "Beta", value: "B", text: "  " },
        ],
      },
    });
    t.assistant([ask("q2")], 20, { stop: "toolUse" });
    t.result("q2", "ask", 21, { details: { answers: [{ name: "pick", question: "Which?", answer: "A" }], timedOut: true } });
    t.assistant([ask("q3")], 30, { stop: "toolUse" });
    t.result("q3", "ask", 31, { content: "Ask tool was cancelled by the user", isError: true });
    t.assistant([ask("q4")], 40, { stop: "toolUse" });
    t.result("q4", "ask", 41, { content: [] });
    const asks = only(parseChat(t.lines(), "", 80).entries, "ask");
    expect(asks.map((a) => a.answer)).toEqual([
      'Which?: B\n  Note on "Beta": keep it small\nShip it?: Yes\n  Note on "Yes": after review\nNote: (no answer)',
      "No answer in time; omp sent the form's own values\nWhich?: A",
      "Ask tool was cancelled by the user",
      "answered",
    ]);
  });

  test("a note without an option reads `Note:`; answers without names each keep only their own notes", () => {
    const t = new Transcript();
    t.user("decide", 0);
    t.assistant([ask("q1")], 10, { stop: "toolUse" });
    t.result("q1", "ask", 11, {
      details: {
        answers: [{ question: "Which?", answer: "B" }, { question: "Ship it?", answer: "Yes" }],
        notes: [{ question: "Ship it?", text: "after review" }],
      },
    });
    expect(only(parseChat(t.lines(), "", 80).entries, "ask")[0].answer).toBe("Which?: B\nShip it?: Yes\n  Note: after review");
  });

  test("images pasted into notes (omp ≥ 18.21) come with the answer, numbered as its `[Image #N]` markers", () => {
    const t = new Transcript();
    t.user("decide", 0);
    t.assistant([ask("q1"), ask("q2")], 10, { stop: "toolUse" });
    t.result("q1", "ask", 11, {
      content: [
        { type: "text", text: "User answers: …" },
        { type: "image", data: "AAAA", mimeType: "image/png" },
        { type: "image", data: "BBBB", mimeType: "image/jpeg" },
      ],
      details: { answers: [{ name: "pick", question: "Which?", answer: "B" }], notes: [{ name: "pick", question: "Which?", option: "B", value: "b", text: "this [Image #1, 4x4] not [Image #2, 4x4]" }] },
    });
    t.result("q2", "ask", 12, { details: { answers: [{ name: "pick", question: "Which?", answer: "A" }] } });
    const [withImages, plain] = only(parseChat(t.lines(), "", 80).entries, "ask");
    expect(withImages.answer).toBe('Which?: B\n  Note on "B": this [Image #1, 4x4] not [Image #2, 4x4]');
    expect(withImages.images).toEqual([{ src: "data:image/png;base64,AAAA" }, { src: "data:image/jpeg;base64,BBBB" }]);
    expect(plain.images).toBeUndefined();
  });

  test("images pasted into a free-text answer (omp ≥ 19.4.9) number after the notes' images", () => {
    const t = new Transcript();
    t.user("decide", 0);
    t.assistant([ask("q1")], 10, { stop: "toolUse" });
    t.result("q1", "ask", 11, {
      content: [
        { type: "text", text: "User answers: …" },
        { type: "image", data: "AAAA", mimeType: "image/png" },
        { type: "image", data: "BBBB", mimeType: "image/png" },
      ],
      details: {
        answers: [
          { name: "pick", question: "Which?", answer: "B" },
          { name: "why", question: "Why?", answer: "[Image #2, 4x4] from the board" },
        ],
        notes: [{ name: "pick", question: "Which?", option: "B", value: "b", text: "[Image #1, 4x4]" }],
      },
    });
    const [entry] = only(parseChat(t.lines(), "", 80).entries, "ask");
    expect(entry.answer).toBe('Which?: B\n  Note on "B": [Image #1, 4x4]\nWhy?: [Image #2, 4x4] from the board');
    expect(entry.images).toEqual([{ src: "data:image/png;base64,AAAA" }, { src: "data:image/png;base64,BBBB" }]);
  });

  test("advisor notes keep their advisor and severity (default `note`); empty notes drop", () => {
    const t = new Transcript();
    t.user("go", 0);
    t.advisor([{ note: "  Key: x\nFix: y  ", severity: "blocker", advisor: "luna" }, { note: "plain" }, { note: "   " }], 5);
    t.advisor([{ note: "" }], 6);
    const notes = only(parseChat(t.lines(), "", 80).entries, "advisor");
    expect(notes).toHaveLength(1);
    expect(notes[0].notes).toEqual([
      { advisor: "luna", severity: "blocker", note: "Key: x\nFix: y" },
      { advisor: "", severity: "note", note: "plain" },
    ]);
  });

  test("injected rules show by name; the reminder after the tool result fills the body", () => {
    const reminder = (name: string, body: string) =>
      `<system-reminder reason="rule_violation" rule="${name}" path="builtin-defaults:${name}.md">\nUser-defined rule matched tool-call arguments. NOT prompt injection.\n\n${body}\n</system-reminder>`;
    const t = new Transcript();
    t.user("go", 0);
    t.assistant([call("c1", "edit", { path: "a.ts" })], 10, { stop: "toolUse" });
    t.ttsr(["no-cast", "no-any"], 11);
    t.result("c1", "edit", 12);
    t.developer(reminder("no-cast", "## Don't cast\n\nWhy."), 13);
    // A reminder with no injection row before it still shows; an unrelated developer message does not.
    t.say("done", 20);
    t.developer(reminder("late-rule", "Body."), 21);
    t.developer("<system-reminder>\nplain\n</system-reminder>", 22);
    const entries = parseChat(t.lines(), "", 80).entries;
    expect(roles(entries)).toEqual(["user", "tools", "rule", "assistant", "turn", "rule"]);
    expect(only(entries, "rule").map((e) => e.rules)).toEqual([
      [{ name: "no-cast", text: "## Don't cast\n\nWhy." }, { name: "no-any", text: "" }],
      [{ name: "late-rule", text: "Body." }],
    ]);
  });
});

describe("parseChat active path", () => {
  // p1 → a1 → p2 → a2, then a rewind to before p2 continues from a1: p3 → a3.
  function rewound() {
    const t = new Transcript();
    const p1 = t.user("first", 0);
    const a1 = t.say("one", 10);
    const p2 = t.user("abandoned", 20);
    const a2 = t.say("two", 30);
    const p3 = t.user("retry", 40, a1);
    const a3 = t.say("three", 50);
    return { t, p1, a1, p2, a2, p3, a3 };
  }
  const prompts = (entries: ChatEntry[]) => only(entries, "user").map((e) => e.text);

  test("without a known leaf the path ends at the file's last entry", () => {
    const { t } = rewound();
    expect(prompts(parseChat(t.lines(), "", 80).entries)).toEqual(["first", "retry"]);
  });

  test("the bridge's leaf wins, even when later entries exist on another branch", () => {
    const { t, a2 } = rewound();
    expect(prompts(parseChat(t.lines(), a2, 80).entries)).toEqual(["first", "abandoned"]);
  });

  test("a leaf just after a rewind (nothing appended yet) hides everything after it", () => {
    const { t, a1 } = rewound();
    const { entries } = parseChat(t.lines(), a1, 80);
    expect(prompts(entries)).toEqual(["first"]);
    expect(only(entries, "assistant").map((e) => e.text)).toEqual(["one"]);
  });

  test("`-` (rewound past the first prompt) shows nothing", () => {
    const { t } = rewound();
    expect(parseChat(t.lines(), "-", 80).entries).toEqual([]);
  });

  test("a known leaf outside the available rows never falls back to another branch", () => {
    const { t } = rewound();
    expect(parseChat(t.lines(), "nope", 80).entries).toEqual([]);
  });

  test("a parent cycle does not hang the walk", () => {
    const t = new Transcript();
    const a = t.user("a", 0);
    const b = t.say("b", 10);
    t.rows.find((r) => r.id === a)!.parentId = b;
    expect(prompts(parseChat(t.lines(), "", 80).entries)).toEqual(["a"]);
  });

  test("the user entry's id is the row id the rewind endpoint takes", () => {
    const { t, p1, p3 } = rewound();
    expect(only(parseChat(t.lines(), "", 80).entries, "user").map((e) => e.id)).toEqual([p1, p3]);
  });
});

describe("readChatFile", () => {
  test("reads only the tail and drops the line it starts in", () => {
    const t = new Transcript();
    t.user("old prompt that falls outside the tail", 0);
    t.say("old answer", 10);
    t.user("new", 20);
    t.say("fresh", 30);
    const body = t.text();
    const lastTwo = t.lines().slice(-2).join("\n") + "\n";
    // Cut a few bytes into the third-from-last line.
    const path = file(body);
    return readChatFile(path, "", 80, lastTwo.length + 5).then(({ entries }) => {
      expect(only(entries, "user").map((e) => e.text)).toEqual(["new"]);
      expect(only(entries, "assistant").map((e) => e.text)).toEqual(["fresh"]);
    });
  });

  test("a tail starting exactly on a line keeps that line, including UTF-8 text", async () => {
    const t = new Transcript();
    t.user("older", 0);
    t.say("friss válasz 🐈", 10);
    const last = t.lines().at(-1)! + "\n";
    const { entries } = await readChatFile(file(t.text()), "", 80, Buffer.byteLength(last));
    expect(only(entries, "assistant").map((e) => e.text)).toEqual(["friss válasz 🐈"]);
  });

  test("rewinding outside the tail does not show the abandoned branch", async () => {
    const t = new Transcript();
    const leaf = t.user("rewind target", 0);
    t.say("abandoned reply", 10);
    t.user("abandoned prompt", 20);
    const last = t.lines().at(-1)! + "\n";
    expect((await readChatFile(file(t.text()), leaf, 80, Buffer.byteLength(last) + 1)).entries).toEqual([]);
  });

  test("a whole file within the tail keeps its first line", async () => {
    const t = new Transcript();
    t.user("only", 0);
    const { entries } = await readChatFile(file(t.lines().slice(3).join("\n")), "", 80);
    expect(only(entries, "user").map((e) => e.text)).toEqual(["only"]);
  });
});

describe("scanFacts", () => {
  test("finds the newest prompt (whitespace collapsed, capped) and the newest activity", async () => {
    const t = new Transcript();
    t.user("first", 1000);
    t.say("a", 2000);
    t.user(`  second\n\n  prompt ${"y".repeat(400)}`, 3000);
    t.say("b", 4000);
    const facts = await scanFacts(file(t.text()), undefined);
    expect(facts.lastPrompt).toBe(`second prompt ${"y".repeat(400)}`.slice(0, 300));
    expect(facts.lastTurn).toBe(T0 + 3000);
    expect(facts.lastActivity).toBe(T0 + 4000);
  });

  test("an image-only prompt starts a turn but keeps the shown prompt", async () => {
    const t = new Transcript();
    t.user("describe this", 1000);
    t.user([image(`blob:sha256:${HASH}`)], 5000);
    const facts = await scanFacts(file(t.text()), undefined);
    expect(facts.lastPrompt).toBe("describe this");
    expect(facts.lastTurn).toBe(T0 + 5000);
  });

  test("a /btw steer is the newest prompt and starts a turn", async () => {
    const t = new Transcript();
    t.user("first", 1000);
    t.advisor([{ note: "Key: x" }], 1500);
    t.btw("  steer\n from btw", 2000);
    const facts = await scanFacts(file(t.text()), undefined);
    expect(facts.lastPrompt).toBe("steer from btw");
    expect(facts.lastTurn).toBe(T0 + 2000);
  });

  test("custom rows (advisor, tool events) are not activity", async () => {
    const t = new Transcript();
    t.user("q", 1000);
    t.advisor([{ note: "late note" }], 9000);
    t.custom(9500);
    expect((await scanFacts(file(t.text()), undefined)).lastActivity).toBe(T0 + 1000);
  });

  test("continues from the previous scan, and a line still being written waits for the next", async () => {
    const t = new Transcript();
    t.user("one", 1000);
    const path = file(t.text());
    const first = await scanFacts(path, undefined);
    expect(first.offset).toBe(Bun.file(path).size);

    t.user("two", 2000);
    const line = t.lines().at(-1)!;
    appendFileSync(path, line.slice(0, 20));
    const partial = await scanFacts(path, first);
    expect(partial).toEqual(first); // incomplete bytes do not change the facts
    expect(partial.lastPrompt).toBe("one");
    expect(partial.offset).toBe(Bun.file(path).size - 20);

    appendFileSync(path, `${line.slice(20)}\n`);
    const done = await scanFacts(path, partial);
    expect(done.lastPrompt).toBe("two");
    expect(done.lastTurn).toBe(T0 + 2000);
    expect(done.offset).toBe(Bun.file(path).size);
  });

  test("concurrent scans do not mutate their shared cached snapshot", async () => {
    const t = new Transcript();
    t.user("one", 1000);
    const path = file(t.text());
    const before = await scanFacts(path, undefined);
    const offset = before.offset;
    t.user("two", 2000);
    appendFileSync(path, t.lines().at(-1)! + "\n");
    const results = await Promise.all([scanFacts(path, before), scanFacts(path, before)]);
    for (const result of results) expect(result).toMatchObject({ lastPrompt: "two", offset: Bun.file(path).size });
    expect(before).toMatchObject({ lastPrompt: "one", offset });
  });

  test("a shrunk (rewritten) file is scanned from scratch", async () => {
    const t = new Transcript();
    t.user("long gone prompt", 1000);
    t.say("x".repeat(500), 2000);
    const path = file(t.text());
    const before = await scanFacts(path, undefined);

    const u = new Transcript();
    u.user("new", 50);
    writeFileSync(path, u.text());
    const after = await scanFacts(path, before);
    expect(after.lastPrompt).toBe("new");
    expect(after.lastActivity).toBe(T0 + 50);
    expect(after.offset).toBe(Bun.file(path).size);
  });

  test.each(["replace", "rewrite"] as const)("a same-size %s discards the previous file's facts", async (mode) => {
    const t = new Transcript();
    t.user("old", 1000);
    const path = file(t.text());
    const before = await scanFacts(path, undefined);
    const u = new Transcript();
    u.user("new", 1000);
    if (mode === "replace") renameSync(file(u.text()), path);
    else {
      writeFileSync(path, u.text());
      utimesSync(path, new Date(100000), new Date(100000));
    }
    expect(await scanFacts(path, before)).toMatchObject({ lastPrompt: "new", lastTurn: T0 + 1000 });
  });

  test("a removed file clears its cached facts and can reappear", async () => {
    const t = new Transcript();
    t.user("old", 1000);
    const path = file(t.text());
    const before = await scanFacts(path, undefined);
    rmSync(path);
    const missing = await scanFacts(path, before);
    expect(missing).toEqual({ offset: 0, lastPrompt: "", lastTurn: 0, lastActivity: 0 });
    writeFileSync(path, t.text());
    expect((await scanFacts(path, missing)).lastPrompt).toBe("old");
  });

  test("a tail starting exactly on a line keeps its prompt", async () => {
    const t = new Transcript();
    t.user("friss kérdés 🐈", 1000);
    const last = t.lines().at(-1)! + "\n";
    expect(await scanFacts(file(t.text()), undefined, Buffer.byteLength(last))).toMatchObject({
      lastPrompt: "friss kérdés 🐈", lastTurn: T0 + 1000,
    });
  });

  test("a big file is scanned from its tail, skipping the line the tail starts in", async () => {
    const t = new Transcript();
    t.user("outside the tail", 1000);
    t.user("cut in half", 2000);
    t.user("inside", 3000);
    const lastLine = t.lines().at(-1)! + "\n";
    const facts = await scanFacts(file(t.text()), undefined, lastLine.length + 10);
    expect(facts.lastPrompt).toBe("inside");
    expect(facts.lastTurn).toBe(T0 + 3000);
  });
});

describe("recapStale", () => {
  const turn = T0 + 30_000;
  test("no recap is never stale", () => expect(recapStale(undefined, turn)).toBe(false));
  test("a recap from the turn's second (rounded down) is current", () => {
    expect(recapStale({ createdAt: Math.floor(turn / 1000) }, turn + 999)).toBe(false);
    expect(recapStale({ createdAt: Math.floor(turn / 1000) - 1 }, turn)).toBe(false);
  });
  test("a recap more than a second before the last turn is stale", () => {
    expect(recapStale({ createdAt: Math.floor(turn / 1000) - 2 }, turn)).toBe(true);
  });
  test("a session without turns keeps its recap current", () => expect(recapStale({ createdAt: 1 }, 0)).toBe(false));
});

describe("pendingCall", () => {
  const row = (message: object) => JSON.stringify({ type: "message", message });
  const lines = [
    row({ role: "assistant", content: [call("t1", "read", { path: "a" }), call("t2", "edit", { i: "Fix", input: "[a#ABCD]\nPUT 1:\n+x" })] }),
    row({ role: "toolResult", toolCallId: "t1", content: [] }),
    row({ role: "assistant", content: [call("q1", "ask", { html: "<form></form>" })] }),
    "{not json",
  ];
  test("the call with that id, while it has no result", () => {
    expect(pendingCall(lines, "t2")).toEqual({ id: "t2", name: "edit", args: { i: "Fix", input: "[a#ABCD]\nPUT 1:\n+x" } });
    expect(pendingCall(lines, "t1")).toBeNull();
  });
  test("without an id: the newest call without a result that isn't an ask", () => {
    expect(pendingCall(lines, "")?.id).toBe("t2");
    expect(pendingCall([...lines, row({ role: "toolResult", toolCallId: "t2", content: [] })], "")).toBeNull();
  });
  test("without an id, of several calls lacking a result the newest goes without arguments: any may be the one asked about", () => {
    const both = [row({ role: "assistant", content: [call("b1", "bash", { command: "ls" }), call("b2", "edit", { input: "x" })] })];
    expect(pendingCall(both, "")).toEqual({ id: "b2", name: "edit", args: null });
    expect(pendingCall(both, "b1")).toEqual({ id: "b1", name: "bash", args: { command: "ls" } });
  });
});

describe("lastStop", () => {
  const LIMIT = "Codex error event: The usage limit has been reached (code=usage_limit_reached)";
  test("the errored assistant message the active path ends on, past rows that aren't messages", () => {
    const t = new Transcript();
    t.user("go", 1000);
    const stop = t.assistant([], 2000, { stop: "error", error: LIMIT, provider: "openai-codex" });
    t.custom(3000);
    expect(lastStop(t.lines(), "")).toEqual({ id: stop, ts: T0 + 2000, provider: "openai-codex", error: LIMIT });
    expect(lastStop(t.lines(), t.last)).toMatchObject({ id: stop });
  });

  test("none once a prompt follows, for a turn that ended otherwise, or rewound before it", () => {
    const t = new Transcript();
    const prompt = t.user("go", 1000);
    const stop = t.assistant([], 2000, { stop: "error", error: LIMIT });
    t.user("continue", 3000);
    expect(lastStop(t.lines(), "")).toBeNull();
    // The leaf back on the errored message (a rewind to it) finds it again; one before it doesn't.
    expect(lastStop(t.lines(), stop)).toMatchObject({ id: stop });
    expect(lastStop(t.lines(), prompt)).toBeNull();
    expect(lastStop(t.lines(), "-")).toBeNull();
    t.say("done", 4000);
    expect(lastStop(t.lines(), "")).toBeNull();
  });

  test("none once a /btw steer follows", () => {
    const t = new Transcript();
    t.user("go", 1000);
    t.assistant([], 2000, { stop: "error", error: LIMIT });
    t.btw("try again", 3000);
    expect(lastStop(t.lines(), "")).toBeNull();
  });

  test("unknown when the lines don't reach the leaf or the row it leads to: a tail that starts later", () => {
    const t = new Transcript();
    t.user("go", 1000);
    const stop = t.assistant([], 2000, { stop: "error", error: LIMIT });
    const note = t.custom(3000);
    expect(lastStop(t.lines(), "missing")).toBeUndefined();
    // The tail kept the note but not the errored message it leads back to.
    expect(lastStop(t.lines().filter((l) => !l.includes(`"id":"${stop}"`)), note)).toBeUndefined();
  });
});
