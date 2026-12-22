import { afterAll, beforeAll, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import fc from "fast-check";
import { arr, obj } from "../lib/json";
import { Sandbox, item, until } from "./server-harness";

const s = new Sandbox();
const base = arr(s.tree.sessions);
beforeAll(() => s.start(), 6000);
afterAll(() => s.close());

const plugin = (version: string) => writeFileSync(`${s.home}/plugins.json`, JSON.stringify({ plugins: [{ id: "tern-awui", status: "ready", version }] }));
/** The calls that asked Tern, or Tern's plugin, to park or unpark `block`. */
const parkCalls = (block: number) =>
  s.calls().filter((c) => (c[0] === "open" && /\/(un)?park-\d+$/.test(c[1]) && c[1].endsWith(`-${block}`)) || (/^(un)?park$/.test(c[0]) && c[1] === String(block)));
/**
 * A tree of the sandbox's own tab plus `blocks` in a tab of their own and `detached` in none; with
 * `parked`, a Tern 1.0.2 or newer that lists the session's parked blocks.
 */
const tree = (blocks: unknown[], detached: unknown[] = [], parked?: unknown[]) => ({
  sessions: [{ ...obj(base[0]), tabs: [...arr(obj(base[0]).tabs), ...(blocks.length ? [{ blocks }] : [])], ...(parked && { parked }) }],
  detached,
});
function cleanup() {
  for (const f of ["plugins.json", "decks", "open-tree.json", "requests"]) rmSync(`${s.home}/${f}`, { force: true });
}

const pane = fc.oneof(
  fc.record({ kind: fc.constant("program" as const), program: fc.constantFrom("/bin/zsh", "/bin/htop", "vim", "omp") }),
  fc.record({ kind: fc.constant("file" as const), path: fc.tuple(fc.constantFrom("/w", "/home/me/notes"), fc.stringMatching(/^[a-z][a-z0-9_-]{0,8}$/), fc.constantFrom(".md", ".txt", ".ts", "")).map(([d, n, e]) => `${d}/${n}${e}`) }),
  fc.record({ kind: fc.constant("note" as const), id: fc.stringMatching(/^[0-9a-f]{1,8}$/) }),
);

// 01a08d2: before Tern 1.0.2 a parked file or note drops out of `tern ls`, so Park on one must be
// refused before Tern is asked; a newer Tern lists it under its session's `parked`.
test("a park either leaves the pane listed as parked, or is refused before Tern is asked; only files and notes before Tern 1.0.2 are refused", async () => {
  try {
    plugin("0.2.0");
    await fc.assert(
      fc.asyncProperty(pane, fc.option(fc.constantFrom("Notes", "Build log"), { nil: undefined }), fc.boolean(), async (p, title, native) => {
        const block = { id: 20, cwd: `${s.home}/alpha`, ...(title && { title }), ...(p.kind === "program" ? { program: p.program } : { file: p.kind === "file" ? p.path : `note:${p.id}` }) };
        const doc = p.kind === "file" ? p.path : p.kind === "note" ? `${s.home}/.local/state/tern/notes/${p.id}.md` : null;
        rmSync(`${s.home}/open-tree.json`, { force: true });
        s.tree = tree([block], [], native ? [] : undefined);
        s.saveTree();
        s.signal();
        await until(async () => {
          const i = item(await s.state(), 20);
          return i.doc === doc && i.parked === false;
        }, "the pane listed in its tab");
        // What Tern does with a park: the pane moves out of its tab; before 1.0.2 a file block leaves the list altogether.
        writeFileSync(`${s.home}/open-tree.json`, JSON.stringify(native ? tree([], [], [block]) : doc ? tree([]) : tree([], [block])));
        s.clearCalls();
        const r = await s.action(20, "park");
        if (r.ok) {
          await until(async () => item(await s.state(), 20).parked, "the parked pane listed", 1500).catch(() => {
            throw new Error(`park of ${JSON.stringify(p)} answered ok, but the list lost the pane`);
          });
          expect({ pane: p, native, asked: parkCalls(20).map((c) => c[0]) }).toEqual({ pane: p, native, asked: [native ? "park" : "open"] });
        } else {
          expect({ pane: p, asked: parkCalls(20) }).toEqual({ pane: p, asked: [] });
          expect(item(await s.state(), 20)).toMatchObject({ doc, parked: false });
        }
        expect({ pane: p, native, status: r.status }).toEqual({ pane: p, native, status: doc && !native ? 409 : 200 });
      }),
      { numRuns: 40 },
    );
  } finally {
    cleanup();
    s.tree = tree([]);
    s.saveTree();
    s.signal();
  }
}, 30000);

// 23da104: a pane parked in a Tern session that has closed since (in no tab and in no deck of the window)
// must be listed apart as stranded, and its unpark refused before Tern is asked.
test("parked panes outside the window's decks are stranded and their unpark refused; the rest unpark through Tern", async () => {
  // Fresh pane ids each run: the server keeps the plugin's decks answer while the parked panes stay the same.
  let run = 0;
  try {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ inDeck: fc.boolean(), cwd: fc.constantFrom("alpha", "beta"), title: fc.constantFrom("Away", "Left behind", "htop") }), { minLength: 1, maxLength: 3 }),
        // 0.2 can't tell which panes sit in a deck: then none is stranded. Tern 1.0.2 and newer tell themselves.
        fc.constantFrom("0.2.0", "0.3.0", "0.4.1", "tern"),
        fc.boolean(),
        fc.nat(),
        async (panes, version, junk, pick) => {
          run++;
          const native = version === "tern";
          const blocks = panes.map((p, i) => ({ id: 200 + run * 4 + i, cwd: `${s.home}/${p.cwd}`, program: "/bin/zsh", title: p.title }));
          const knows = version !== "0.2.0";
          const stranded = panes.map((p) => knows && !p.inDeck);
          const decked = blocks.filter((_, i) => panes[i].inDeck);
          rmSync(`${s.home}/open-tree.json`, { force: true });
          if (native) rmSync(`${s.home}/plugins.json`, { force: true });
          else plugin(version);
          // The plugin's answer may name panes the list doesn't have; those change nothing.
          writeFileSync(`${s.home}/decks`, [...decked.map((b) => b.id), ...(junk ? [999] : [])].join("\n") + "\n");
          s.tree = native ? tree([], blocks.filter((_, i) => !panes[i].inDeck), decked) : tree([], blocks);
          s.saveTree();
          s.signal();
          const state = await until(async () => {
            const st = await s.state();
            return blocks.every((b) => item(st, b.id).block) ? st : null;
          }, "the parked panes listed");
          expect({ panes, version, listed: blocks.map((b) => [item(state, b.id).parked, item(state, b.id).stranded]) }).toEqual({
            panes,
            version,
            listed: stranded.map((x) => [true, x]),
          });

          const i = pick % blocks.length;
          const target = blocks[i];
          // What Tern or the plugin does with an unpark: the pane goes back into a tab.
          const rest = (list: typeof blocks) => list.filter((b) => b !== target);
          writeFileSync(`${s.home}/open-tree.json`, JSON.stringify(native ? tree([target], rest(blocks.filter((_, j) => !panes[j].inDeck)), rest(decked)) : tree([target], rest(blocks))));
          s.clearCalls();
          const r = await s.action(target.id, "unpark");
          expect({ panes, version, i, status: r.status, asked: parkCalls(target.id) }).toEqual({
            panes,
            version,
            i,
            status: stranded[i] ? 409 : 200,
            asked: stranded[i] ? [] : native ? [["unpark", String(target.id), "--no-focus"]] : [["open", expect.stringMatching(new RegExp(`/unpark-${target.id}$`))]],
          });
        },
      ),
      { numRuns: 40 },
    );
  } finally {
    cleanup();
    s.tree = tree([]);
    s.saveTree();
    s.signal();
  }
}, 30000);
