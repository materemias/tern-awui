import { afterAll, expect, test } from "bun:test";
import fc from "fast-check";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { Transcript } from "../test/fixtures";
import { countSubagents, headsCached, subagentNames } from "./subagents";

// Physical, so a spelling relative to the (physical) working directory leads to the same folder.
const root = realpathSync(mkdtempSync(join(tmpdir(), "tern-awui-subagents-prop-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let folders = 0;
/** A new folder per run: the verdict cache is keyed by folder and file, and lives for the whole file. */
function freshFolder(): string {
  const dir = join(root, `f${folders++}`);
  mkdirSync(dir);
  return dir;
}

const SESSION_ROW = '{"type":"session"';
const TITLE_ROW = '{"type":"title"';

/** A subagent transcript as omp writes it: a title row (or none), its session row, then entries. */
function transcriptText(title: boolean): string {
  const t = new Transcript("sub", "/tmp/proj");
  t.user("Run the tests and report", 1000);
  t.say("All **12** pass.", 2000);
  const lines = t.lines();
  return `${(title ? lines : lines.slice(1)).join("\n")}\n`;
}

/** omp's file-edit log, which shares the folder. */
const EDIT_LOG = '{"type":"change","at":1796379645985,"agent":"Main","tool":"edit","path":"/w/a.yml","base":"2z-100","edit":[[3,3,["  replicas: 3"]]],"sum":"33oh"}\n';

/** What a `.jsonl` in a session's subagent folder may start with: transcripts, omp's other logs, near misses. */
const contentArb = fc.oneof(
  fc.constant(transcriptText(true)),
  fc.constant(transcriptText(false)),
  fc.constant(EDIT_LOG),
  fc.constant(`${transcriptText(true).split("\n")[0]}\n${EDIT_LOG}`),
  fc.constant(transcriptText(false).split("\n").slice(1).join("\n")),
  fc
    .tuple(fc.constantFrom('{"type":"sessions"', '{"type":"session_x"', '{ "type": "session"', '{"type":"titles"', '{"type":"title"', '{"type":"message"'), fc.string({ unit: "grapheme-ascii", maxLength: 40 }))
    .map(([head, rest]) => head + rest),
  fc.string({ unit: "grapheme-ascii", maxLength: 60 }),
);

/** The rule a whole file meets when it is a transcript: its first row, after a whole title row if any, is omp's session row. */
function startsAsTranscript(text: string): boolean {
  if (!text.startsWith(TITLE_ROW)) return text.startsWith(SESSION_ROW);
  const end = text.indexOf("\n");
  return end !== -1 && text.slice(end + 1).startsWith(SESSION_ROW);
}

const NAMES = ["A", "B", "Main", "changes", "Fix.v2-a_b"];

/** A file written in up to four appends, cut at `cuts`, as omp streams it. */
const fileArb = fc.record({ content: contentArb, cuts: fc.array(fc.nat(), { maxLength: 3 }) });
const chunks = ({ content, cuts }: { content: string; cuts: number[] }) => {
  const at = [0, ...cuts.map((c) => c % (content.length + 1)).sort((a, b) => a - b), content.length];
  return at.slice(1).map((end, i) => content.slice(at[i], end));
};

// c1bb6ee: a folder's subagents are exactly its files that start as omp transcripts, read again while still too short to tell
test("a file counts as a subagent exactly when it starts as an omp transcript, as it grows", () => {
  fc.assert(
    fc.property(fc.uniqueArray(fc.constantFrom(...NAMES), { minLength: 1, maxLength: 4 }), fc.array(fileArb, { minLength: 4, maxLength: 4 }), (names, files) => {
      const dir = freshFolder();
      writeFileSync(join(dir, "A.md"), "{}");
      writeFileSync(join(dir, "__advisor.sol61-high.jsonl"), transcriptText(true));
      const written = new Map<string, string>();
      names.forEach((name, i) => {
        for (const chunk of chunks(files[i])) {
          appendFileSync(join(dir, `${name}.jsonl`), chunk);
          written.set(name, (written.get(name) ?? "") + chunk);
          const expected = [...written].filter(([, text]) => startsAsTranscript(text)).map(([n]) => n).sort();
          expect(subagentNames(dir).sort()).toEqual(expected);
          expect(countSubagents(dir, [])).toBe(expected.length);
        }
      });
    }),
    { numRuns: 60 },
  );
});

/** One way to write a folder: relative to the working directory or not, then `/`, `/.`, `//` or a `..` back into it. */
type Spelling = { relative: boolean; tail: string[] };
const spellingArb = fc.record({ relative: fc.boolean(), tail: fc.array(fc.constantFrom("/", "/.", "//", "/./", "/../<self>"), { maxLength: 3 }) });
const spell = (dir: string, s: Spelling) => (s.relative ? relative(process.cwd(), dir) : dir) + s.tail.map((t) => t.replace("<self>", basename(dir))).join("");

const stepArb = fc.record({ add: fc.boolean(), name: fc.constantFrom(...NAMES), transcript: fc.boolean(), spelling: spellingArb });

// 5eb99a1: whatever spelling of a folder lists it, the cache keeps one verdict per file the folder still holds, and none once it is gone
test("listing a folder by any spelling keeps exactly one cached verdict per file it holds", () => {
  fc.assert(
    fc.property(fc.array(stepArb, { minLength: 1, maxLength: 8 }), spellingArb, (steps, last) => {
      const dir = freshFolder();
      writeFileSync(join(dir, "A.md"), "{}");
      writeFileSync(join(dir, "__advisor.sol61-high.jsonl"), transcriptText(true));
      const before = headsCached();
      const files = new Map<string, boolean>();
      for (const { add, name, transcript, spelling } of steps) {
        const file = join(dir, `${name}.jsonl`);
        if (add && !files.has(name)) {
          writeFileSync(file, transcript ? transcriptText(true) : EDIT_LOG);
          files.set(name, transcript);
        } else if (!add && files.has(name)) {
          rmSync(file);
          files.delete(name);
        }
        const expected = [...files].filter(([, t]) => t).map(([n]) => n).sort();
        expect(subagentNames(spell(dir, spelling)).sort()).toEqual(expected);
        expect(headsCached() - before).toBe(files.size);
      }
      rmSync(dir, { recursive: true });
      expect(subagentNames(spell(dir, last))).toEqual([]);
      expect(headsCached()).toBe(before);
    }),
    { numRuns: 60 },
  );
});
