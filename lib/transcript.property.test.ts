import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { dirname, join } from "node:path";
import fc from "fast-check";
import { PNG, Transcript, call } from "../test/fixtures";
import { TranscriptImages, localImagePath, parseChat, pendingCall, type ChatEntry } from "./transcript";

function only<R extends ChatEntry["role"]>(entries: ChatEntry[], role: R): Extract<ChatEntry, { role: R }>[] {
  return entries.filter((e): e is Extract<ChatEntry, { role: R }> => e.role === role);
}

const base = mkdtempSync(join(tmpdir(), "tern-awui-transcript-props-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));
let scenes = 0;
/** A folder of its own for one run's files. */
function fresh(): string {
  const dir = join(base, String(++scenes));
  mkdirSync(dir);
  return dir;
}

/** A path segment: lowercase, maybe with a space, never a name Windows reserves; the folders a scene sits in start with `@`, so no segment re-enters them. */
const word = fc.stringMatching(/^[a-z0-9_-]{1,6}( [a-z0-9_-]{1,6})?$/).filter((w) => !/^(con|prn|aux|nul|com\d|lpt\d)$/.test(w));
/** A segment as an href writes it. */
const enc = (segment: string) => segment.replaceAll(" ", "%20");
/** What an href may carry after the path: dropped before the file is looked up. */
const tail = fc.constantFrom("", "?raw=1", "#top");
/** A PNG whose bytes say which file it is. */
const png = (n: number) => Buffer.concat([PNG, Buffer.from(`#${n}`)]);
/** The blob hash a served `/api/blob/<hash>?type=image/png` URL names. */
const srcHash = (src: string) => /^\/api\/blob\/([0-9a-f]{64})\?type=image%2Fpng$/.exec(src)?.[1] ?? "";

/** Each key of `sources` is an expected href, served as the bytes of that href's own file. */
async function expectServed(cache: TranscriptImages, sources: Record<string, string> | undefined, expected: Map<string, Buffer>) {
  expect(Object.keys(sources ?? {}).sort()).toEqual([...expected.keys()].sort());
  for (const [href, bytes] of expected) expect((await cache.get(srcHash(sources![href])))?.bytes).toEqual(new Uint8Array(bytes));
}

/** How a file is named in the text: a markdown image, a plain `<img>`, an `<img>` with a handler, or a name with no file behind it. */
const refKind = fc.constantFrom("md", "img", "handler", "missing");
type RefKind = "md" | "img" | "handler" | "missing";
const reference = (kind: RefKind, href: string, alt: string) =>
  kind === "md" || kind === "missing" ? `![${alt}](${href})` : kind === "img" ? `<img src="${href}" alt="${alt}">` : `<img src="${href}" onerror="alert(1)">`;
/** References that never name a local file. */
const FOREIGN = ["![remote](https://example.test/a.png)", "![share](//server/share.png)", "![anchor](#top)", "![inline](data:image/png;base64,AAAA)", '<img src="https://example.test/b.png">'];

/** Files around a folder three levels deep, each named relative to it (`up` levels first) or by absolute path. */
const relativeScene = fc.record({
  files: fc.uniqueArray(
    fc.record({ up: fc.integer({ min: 0, max: 2 }), dirs: fc.array(word, { maxLength: 2 }), name: word, kind: refKind, absolute: fc.boolean(), dot: fc.boolean(), tail, prose: fc.option(word) }),
    { minLength: 1, maxLength: 5, selector: (f) => [f.up, ...f.dirs, f.name].join("/") },
  ),
  foreign: fc.subarray(FOREIGN),
});

/** Writes a scene's files; the markdown naming them and the hrefs that must resolve, with their bytes. */
function stageRelative(scene: typeof relativeScene extends fc.Arbitrary<infer S> ? S : never) {
  const folder = join(fresh(), "@a", "@b", "@c");
  const expected = new Map<string, Buffer>();
  const refs = scene.files.map((f, n) => {
    const segments = [...Array<string>(f.up).fill(".."), ...f.dirs, `${f.name}.png`];
    const file = join(folder, ...segments);
    const href = `${f.absolute ? enc(file.replaceAll("\\", "/")) : `${f.dot && !f.up ? "./" : ""}${segments.map(enc).join("/")}`}${f.tail}`;
    if (f.kind !== "missing") {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, png(n));
    }
    if (f.kind === "md" || f.kind === "img") expected.set(href, png(n));
    const ref = reference(f.kind, href, f.name);
    return f.prose === null ? ref : `${f.prose} ${ref} ${f.prose}`;
  });
  return { folder, md: [...refs, ...scene.foreign].join("\n\n"), expected };
}

/** A reply's chat, as parseChat reads it from the transcript. */
function reply(md: string): { entries: ChatEntry[] } {
  const t = new Transcript();
  t.say(md, 0);
  return parseChat(t.lines(), "", 80);
}

/**
 * Where a `local://` name lands, modelled as a stack of segments: the file in `localDir` the name
 * walks to, or null once it climbs out of the folder or names the folder itself. Self-contained:
 * it also runs in a child process whose `node:path` is Windows'.
 */
function localNamesStayInside(check: typeof fc, resolveName: typeof localImagePath, p: typeof path) {
  const name = check.stringMatching(/^[a-z0-9_-]{1,5}( [a-z0-9_-]{1,5})?$/);
  const segment = check.oneof({ arbitrary: name, weight: 4 }, { arbitrary: check.constant("."), weight: 1 }, { arbitrary: check.constant(".."), weight: 2 });
  const root = p.sep === "\\" ? check.constantFrom("C:\\", "d:\\", "\\\\server\\share\\") : check.constant("/");
  // The folder's own segments start with `@`: a name that climbed out never walks back in.
  const folder = check.array(check.stringMatching(/^@[A-Za-z0-9]{1,5}$/), { minLength: 1, maxLength: 4 });
  check.assert(
    check.property(root, folder, check.array(segment, { minLength: 1, maxLength: 6 }), check.constantFrom("/", p.sep), check.boolean(), check.constantFrom("", "?raw=1", "#top"), (top, dirs, segments, slash, encode, after) => {
      const localDir = top + dirs.join(p.sep);
      const stack: string[] = [];
      let out = false;
      for (const s of segments) {
        if (s === "..") out ||= stack.pop() === undefined;
        else if (s !== ".") stack.push(s);
      }
      const href = `local://${segments.map((s) => (encode ? encodeURIComponent(s) : s)).join(slash)}${after}`;
      const want = out || !stack.length ? null : [localDir, ...stack].join(p.sep);
      const got = resolveName(href, undefined, localDir);
      if (got !== want) throw new Error(`${JSON.stringify(href)} in ${JSON.stringify(localDir)}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
    }),
  );
}

describe("reply and document images", () => {
  // f80d9f4: a reply's images, markdown or a plain <img>, resolve against the session folder; an <img> with a handler, a remote or missing file never does.
  test("a reply serves every local image it names relative to the session folder, as markdown or a plain <img>", async () => {
    await fc.assert(
      fc.asyncProperty(relativeScene, async (scene) => {
        const { folder, md, expected } = stageRelative(scene);
        const cache = new TranscriptImages();
        const [entry] = only((await cache.attach(reply(md), undefined, folder)).entries, "assistant");
        await expectServed(cache, entry.imageSources, expected);
      }),
      { numRuns: 40 },
    );
  });

  // c0630c8: an opened Markdown file serves every local image it names relative to its own folder; schemes, //host and #anchors never.
  test("an opened Markdown file serves every local image named relative to its folder", async () => {
    await fc.assert(
      fc.asyncProperty(relativeScene, async (scene) => {
        const { folder, md, expected } = stageRelative(scene);
        const cache = new TranscriptImages();
        await expectServed(cache, await cache.doc(md, join(folder, "README.md")), expected);
      }),
      { numRuns: 40 },
    );
  });

  // 98094c3: a reply's local://<name> images are served from the session's local folder, each as its own file, and never from outside it.
  test("a reply serves local://<name> images from the session's local folder, never a file outside it", async () => {
    const scene = fc.uniqueArray(
      fc.record({ dirs: fc.array(word, { maxLength: 2 }), name: word, kind: fc.constantFrom("inside", "outside", "missing"), tail, html: fc.boolean() }),
      { minLength: 1, maxLength: 5, selector: (f) => [f.kind === "outside", ...f.dirs, f.name].join("/") },
    );
    await fc.assert(
      fc.asyncProperty(scene, async (files) => {
        const session = join(fresh(), "@s");
        // `@`: no name segment re-enters it from outside.
        const localDir = join(session, "@local");
        const expected = new Map<string, Buffer>();
        const md = files.map((f, n) => {
          const segments = [...f.dirs, `${f.name}.png`];
          // An outside file sits beside the local folder; its name climbs out of it.
          const file = f.kind === "outside" ? join(session, ...segments) : join(localDir, ...segments);
          const name = `${f.kind === "outside" ? "../" : ""}${segments.map(enc).join("/")}${f.tail}`;
          if (f.kind !== "missing") {
            mkdirSync(dirname(file), { recursive: true });
            writeFileSync(file, png(n));
          }
          if (f.kind === "inside") expected.set(`local://${name}`, png(n));
          return reference(f.html ? "img" : "md", `local://${name}`, f.name);
        });
        const cache = new TranscriptImages();
        const [entry] = only((await cache.attach(reply(md.join("\n\n")), localDir)).entries, "assistant");
        await expectServed(cache, entry.imageSources, expected);
      }),
      { numRuns: 40 },
    );
  });

  // 98094c3: a local://<name> resolves to the file it walks to inside the session's local folder, and to nothing once it climbs out.
  test("a local://<name> lands inside the session's local folder or nowhere", () => {
    localNamesStayInside(fc, localImagePath, path);
  });

  // dc7981d: with Windows paths, a local://<name> inside the local folder still resolves (the containment check used '/', refusing every one).
  test("a local://<name> lands inside the session's local folder on Windows paths too", () => {
    const script = [
      'const path = require("node:path");',
      // Windows' path module everywhere, then the transcript module imported dynamically: a static
      // import would bind the host's path functions before the swap.
      "for (const key of Object.keys(path.win32)) path[key] = path.win32[key];",
      `const { localImagePath } = await import(${JSON.stringify(new URL("./transcript.ts", import.meta.url).href)});`,
      `const fc = (await import(${JSON.stringify(import.meta.resolve("fast-check"))})).default;`,
      `(${localNamesStayInside.toString()})(fc, localImagePath, path.win32);`,
    ].join("\n");
    const child = Bun.spawnSync([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
    expect(child.stderr.toString()).toBe("");
    expect(child.exitCode).toBe(0);
  });
});

describe("ask answers", () => {
  const FORM = `<form><fieldset><legend>Which?</legend><label><input type="radio" name="pick" value="a" checked> A</label></fieldset></form>`;
  /** Note text as omp may send it: words amid runs of spaces, tabs and newlines, or only whitespace. */
  const noteText = fc.stringMatching(/^[ \t\n]{0,2}([a-z"]{1,5}[ \t\n]{1,3}){0,3}[a-z]{0,5}[ \t\n]{0,2}$/);
  const answers = fc
    .array(fc.record({ named: fc.boolean(), question: fc.constantFrom("Which?", "Ship it?", "Why?", "When?"), answer: fc.constantFrom("", "A", "Yes", "B, C") }), { minLength: 1, maxLength: 4 })
    .map((list) => list.map((a, i) => ({ ...a, name: a.named ? `n${i}` : "" })))
    // Answers without names are told apart by their question; a named one may share it.
    .filter((list) => {
      const unnamed = list.filter((a) => !a.name).map((a) => a.question);
      return new Set(unnamed).size === unnamed.length;
    });
  const notes = fc.array(fc.record({ owner: fc.nat(), option: fc.constantFrom("", "Beta"), value: fc.constantFrom("", "B"), text: noteText }), { maxLength: 5 });

  // de1828a, 78cf9a8: every note with text sits under its own answer, by name or else by question, `Note on "option":` or a bare `Note:`; none lost, none repeated.
  test("each note shows once, under the answer it names, with its option when it has one", () => {
    fc.assert(
      fc.property(answers, notes, fc.boolean(), (list, rawNotes, timedOut) => {
        const owned = rawNotes.map((n) => ({ ...n, owner: n.owner % list.length }));
        const t = new Transcript();
        t.user("decide", 0);
        t.assistant([call("q1", "ask", { i: "Choosing", html: FORM })], 10, { stop: "toolUse" });
        t.result("q1", "ask", 11, {
          details: {
            answers: list.map((a) => ({ ...(a.name ? { name: a.name } : {}), question: a.question, answer: a.answer })),
            notes: owned.map((n) => {
              const a = list[n.owner];
              return { ...(a.name ? { name: a.name } : {}), question: a.question, option: n.option, value: n.value, text: n.text };
            }),
            ...(timedOut ? { timedOut: true } : {}),
          },
        });
        const lines = list.flatMap((a, i) => [
          `${a.question}: ${a.answer || "(no answer)"}`,
          ...owned
            .filter((n) => n.owner === i && n.text.trim())
            .map((n) => {
              const text = n.text.trim().split(/\s+/).join(" ");
              const option = n.option || n.value;
              return option ? `  Note on "${option}": ${text}` : `  Note: ${text}`;
            }),
        ]);
        const want = (timedOut ? ["No answer in time; omp sent the form's own values", ...lines] : lines).join("\n");
        expect(only(parseChat(t.lines(), "", 80).entries, "ask")[0].answer).toBe(want);
      }),
    );
  });
});

describe("turns", () => {
  /** One stretch of a turn's work: tool rounds (an advisor note maybe among them), then a reply that stops. */
  const stretch = fc.record({ tools: fc.integer({ min: 0, max: 2 }), midNote: fc.boolean() });
  const session = fc.record({
    // An advisor note and a reply before any prompt: no turn to reopen.
    preamble: fc.boolean(),
    prompts: fc.array(fc.record({ first: stretch, afterNotes: fc.array(stretch, { maxLength: 2 }) }), { minLength: 1, maxLength: 3 }),
    gaps: fc.array(fc.integer({ min: 1, max: 90_000 }), { minLength: 1, maxLength: 16 }),
  });

  // 7aa3c4b: an advisor note after a turn's answer reopens it: every reply that stops ends a turn, timed from its prompt.
  test("every reply that stops ends a turn timed from its prompt, also one answering an advisor note", () => {
    fc.assert(
      fc.property(session, ({ preamble, prompts, gaps }) => {
        const t = new Transcript();
        let at = 0;
        let step = 0;
        let ids = 0;
        const next = () => (at += gaps[step++ % gaps.length]);
        if (preamble) {
          t.advisor([{ advisor: "sol", note: "Key: early" }], next());
          t.say("Stray.", next());
        }
        const want: number[] = [];
        for (const { first, afterNotes } of prompts) {
          const promptAt = next();
          t.user("go", promptAt);
          for (const [n, s] of [first, ...afterNotes].entries()) {
            if (n > 0) t.advisor([{ advisor: "sol", note: `Key: note ${n}` }], next());
            for (let c = 0; c < s.tools; c++) {
              const id = `c${++ids}`;
              t.assistant([call(id, "bash", { command: "ls" })], next(), { stop: "toolUse" });
              t.result(id, "bash", next());
              // A note while the work runs changes nothing about the turn.
              if (s.midNote && c === 0) t.advisor([{ advisor: "sol", note: "Key: mid" }], next());
            }
            const stop = next();
            t.say(`Answer ${n}.`, stop);
            want.push(stop - promptAt);
          }
        }
        expect(only(parseChat(t.lines(), "", 1000).entries, "turn").map((e) => e.ms)).toEqual(want);
      }),
    );
  });

  const PROJECT = ["lib/a.ts", "lib/b.ts", "docs/guide.md", "src/deep/view.tsx"];
  const VIRTUAL = ["local://plan.md", "local://notes/todo.md", "xd://scratch.txt"];
  /** Where omp resolves a virtual path: a file of the same name outside the project. */
  const behind = (p: string) => `/home/x/.omp/s/local/${p.replace(/^[a-z]+:\/\//, "")}`;
  // A change has at least one line: omp writes no diff for none, and the counts are then unknown.
  const section = fc
    .record({ path: fc.constantFrom(...PROJECT, ...VIRTUAL), added: fc.integer({ min: 0, max: 4 }), removed: fc.integer({ min: 0, max: 4 }) })
    .filter((s) => s.added + s.removed > 0);
  const fileCall = fc.oneof(
    fc.record({ kind: fc.constant("edit" as const), sections: fc.uniqueArray(section, { minLength: 1, maxLength: 4, selector: (s) => s.path }) }),
    fc.record({ kind: fc.constant("write" as const), path: fc.constantFrom(...PROJECT, ...VIRTUAL) }),
  );

  // d28978c: a call naming a local:// (virtual) file beside project files still counts its project files; virtual ones never show.
  test("a turn lists exactly the project files its calls changed, virtual paths beside them or not", () => {
    fc.assert(
      fc.property(fc.array(fileCall, { minLength: 1, maxLength: 4 }), (calls) => {
        const t = new Transcript();
        t.user("go", 0);
        t.assistant(
          calls.map((c, n) =>
            c.kind === "write"
              ? call(`f${n}`, "write", { path: c.path, content: "x" })
              : call(`f${n}`, "edit", { input: c.sections.map((s) => `[${s.path}#AB12]\nPUT 1.=1:\n+x`).join("\n") }),
          ),
          10,
          { stop: "toolUse" },
        );
        const want = new Map<string, { path: string; added: number | null; removed: number | null }>();
        const count = (p: string, added: number | null, removed: number | null) => {
          if (!PROJECT.includes(p)) return;
          const had = want.get(p);
          const sum = (a: number | null, b: number | null) => (a === null || b === null ? null : a + b);
          want.set(p, had ? { path: p, added: sum(had.added, added), removed: sum(had.removed, removed) } : { path: p, added, removed });
        };
        for (const [n, c] of calls.entries()) {
          const abs = (p: string) => (PROJECT.includes(p) ? `/tmp/proj/${p}` : behind(p));
          if (c.kind === "write") {
            t.result(`f${n}`, "write", 20 + n, { details: { resolvedPath: abs(c.path) } });
            count(c.path, null, null);
          } else {
            const diff = (s: typeof c.sections[number]) =>
              [...Array.from({ length: s.removed }, (_, i) => `-${i + 1}|old`), ...Array.from({ length: s.added }, (_, i) => `+${i + 1}|new`)].join("\n");
            t.result(`f${n}`, "edit", 20 + n, { details: { perFileResults: c.sections.map((s) => ({ path: abs(s.path), diff: diff(s) })) } });
            for (const s of c.sections) count(s.path, s.added, s.removed);
          }
        }
        t.say("Done.", 100);
        const [turn] = only(parseChat(t.lines(), "", 80).entries, "turn");
        expect(turn.files ?? []).toEqual([...want.values()]);
      }),
    );
  });
});

describe("pendingCall", () => {
  const step = fc.oneof(
    fc.record({
      kind: fc.constant("calls" as const),
      calls: fc.array(
        fc.record({ name: fc.constantFrom("bash", "edit", "read", "grep", "ask"), args: fc.dictionary(fc.constantFrom("command", "path", "i"), fc.string({ maxLength: 6 }), { maxKeys: 2 }) }),
        { minLength: 1, maxLength: 3 },
      ),
    }),
    fc.record({ kind: fc.constant("result" as const), pick: fc.nat() }),
  );

  // 2e7c9df: without an id, the newest call lacking a result is the one asked about, with its arguments only when no other non-ask call lacks one too.
  test("an approval names the newest open call, with arguments only when it is the only one open", () => {
    fc.assert(
      fc.property(fc.array(step, { maxLength: 10 }), (steps) => {
        const t = new Transcript();
        t.user("go", 0);
        const open: { id: string; name: string; args: Record<string, string> }[] = [];
        const issued: string[] = [];
        let at = 1;
        for (const s of steps) {
          if (s.kind === "calls") {
            const calls = s.calls.map((c, i) => ({ id: `t${issued.length + i}`, ...c }));
            issued.push(...calls.map((c) => c.id));
            t.assistant(calls.map((c) => call(c.id, c.name, c.args)), at++, { stop: "toolUse" });
            open.push(...calls);
          } else if (open.length) {
            const [done] = open.splice(s.pick % open.length, 1);
            t.result(done.id, done.name, at++);
          }
        }
        const lines = t.lines();
        const waiting = open.filter((c) => c.name !== "ask");
        const newest = waiting.at(-1);
        expect(pendingCall(lines, "")).toEqual(newest ? { id: newest.id, name: newest.name, args: waiting.length > 1 ? null : newest.args } : null);
        for (const id of [...issued, "unknown"]) expect(pendingCall(lines, id)).toEqual(open.find((c) => c.id === id) ?? null);
      }),
    );
  });
});
