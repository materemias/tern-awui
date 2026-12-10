import { expect, test } from "bun:test";
import fc, { type Arbitrary } from "fast-check";
import { toolFacts } from "./tool-facts";

type Run = { command: string; output: string; error: boolean };

const file = fc.stringMatching(/^[a-z][a-z0-9_-]{0,8}(?:\/[a-z0-9_-]{1,8}){0,2}\.tsx?$/);

/** tsc run alone: silent when clean, else its diagnostics (and a failed exit). */
const loneTsc: Arbitrary<Run> = fc
  .record({
    command: fc.constantFrom("tsc --noEmit", "bunx tsc --noEmit", "npx tsc -p .", "node_modules/.bin/tsc --noEmit", "pnpm exec tsc --noEmit", "cd web && bunx tsc --noEmit 2>&1"),
    errors: fc.array(fc.tuple(file, fc.integer({ min: 1, max: 999 }), fc.integer({ min: 1, max: 80 }), fc.integer({ min: 1000, max: 9999 })), { maxLength: 4 }),
  })
  .map(({ command, errors }) => ({
    command,
    output: errors.map(([f, line, col, code]) => `${f}(${line},${col}): error TS${code}: Type 'string' is not assignable to type 'number'.`).join("\n"),
    error: errors.length > 0,
  }));

/** A typecheck script, echoed by the runner. */
const scriptTsc: Arbitrary<Run> = fc.constantFrom(
  { command: "bun run typecheck", output: "$ tsc -p .", error: false },
  { command: "npm run typecheck", output: "\n> app@1.0.0 typecheck\n> tsc --noEmit\n", error: false },
);

/** git status in short form: its entries only, an empty output when clean. */
const gitShort: Arbitrary<Run> = fc
  .record({
    command: fc.constantFrom("git status --short", "git status -s", "git status --porcelain", "git status -sb", "cd repo && git status --porcelain=v1"),
    entries: fc.array(fc.tuple(fc.constantFrom(" M", "M ", "MM", "A ", "D ", "R ", "??", "UU"), file), { maxLength: 5 }),
  })
  .map(({ command, entries }) => ({
    command,
    output: [...(command.endsWith("-sb") ? ["## main...origin/main"] : []), ...entries.map(([xy, f]) => `${xy} ${f}`)].join("\n"),
    error: false,
  }));

/** bun test's summary block. */
const bunTest: Arbitrary<Run> = fc
  .record({ pass: fc.nat(500), fail: fc.nat(5), skip: fc.nat(3), files: fc.integer({ min: 1, max: 30 }) })
  .map(({ pass, fail, skip, files }) => ({
    command: "bun test",
    output: ["bun test v1.3.0", "", ` ${pass} pass`, ...(skip ? [` ${skip} skip`] : []), ` ${fail} fail`, ` ${pass * 2} expect() calls`, `Ran ${pass + fail + skip} tests across ${files} files. [12.00ms]`].join("\n"),
    error: fail > 0,
  }));

/** One of omp's notes after a command's output; its raw-output link as omp before 19 (`artifact://N`) and since (`local://N.log`) writes it. */
const note = fc.oneof(
  fc.integer({ min: 0, max: 30000 }).map((ms) => `Wall time: ${(ms / 100).toFixed(2)} seconds`),
  fc.nat(9999).map((n) => `[raw output: artifact://${n}]`),
  fc.nat(9999).map((n) => `[raw output: local://${n}.log]`),
  fc.nat(9999).map((n) => `[raw output: local://${n}.log:raw]`),
);

// 340bfa4: omp's notes after a command's output (its raw-output link included, artifact:// or local://N.log) never change the facts read from it
test("omp's notes after the output, raw-output link included, leave the facts as they were", () => {
  fc.assert(
    fc.property(
      fc.oneof(loneTsc, scriptTsc, gitShort, bunTest),
      fc.array(note, { minLength: 1, maxLength: 3 }),
      fc.nat(1),
      fc.integer({ min: 1, max: 2 }),
      (run, notes, blank, code) => {
        const tail = run.error ? [...notes, `Command exited with code ${code}`] : notes;
        const noted = `${run.output}${run.output ? "\n" : ""}${"\n".repeat(blank)}${tail.join("\n")}`;
        const plain = toolFacts("bash", { command: run.command }, run.output, {}, run.error);
        expect(plain).not.toBe("");
        expect(toolFacts("bash", { command: run.command }, noted, {}, run.error)).toBe(plain);
      },
    ),
  );
});
