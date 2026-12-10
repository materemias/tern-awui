import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import fc from "fast-check";
import { Extension, Sandbox, item, until } from "./server-harness";
import { call } from "./fixtures";

const s = new Sandbox();
const extension = new Extension(s);
beforeAll(async () => {
  // call1 and call2 have their arguments in the transcript; call9 does not, so it can only be denied.
  s.transcript.assistant([call("call1", "bash", { command: "ls" }), call("call2", "edit", { input: "x" })], 5000, { stop: "toolUse" });
  writeFileSync(s.transcriptPath, s.transcript.text());
  await s.start();
  await extension.connect();
  await until(async () => item(await s.state(), 1).agent, "bridged session");
}, 6000);
afterAll(() => {
  setSystemTime();
  s.close();
});

const DEDUP_MS = 5000;
// Mostly one call, so repeated answers to the same dialog are common.
const id = fc.oneof({ arbitrary: fc.constant("call1"), weight: 4 }, fc.constantFrom("call2", "call9"));
const step = fc.oneof(
  // omp opens a dialog and reports it.
  { arbitrary: fc.record({ t: fc.constant("open" as const), id }), weight: 2 },
  // The dialog closes on the desktop; `reported` false leaves the server's last report stale.
  { arbitrary: fc.record({ t: fc.constant("close" as const), reported: fc.boolean() }), weight: 1 },
  { arbitrary: fc.record({ t: fc.constant("wait" as const), ms: fc.constantFrom(0, 1000, DEDUP_MS - 1, DEDUP_MS, DEDUP_MS + 1000) }), weight: 1 },
  // A phone answers; `fails` makes tern refuse the key.
  { arbitrary: fc.record({ t: fc.constant("answer" as const), id, allow: fc.boolean(), fails: fc.boolean() }), weight: 4 },
);

// 2e7c9df: an approval key is typed only while omp's fresh snapshot still asks about that call, at most once
// per call within the duplicate window, and a key tern failed to type leaves the call answerable.
test("approval keys follow the fresh snapshot and a 5 s duplicate window, over any sequence of reports, closes and answers", async () => {
  let now = Date.now();
  setSystemTime(new Date(now));
  await fc.assert(
    fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 12 }), async (steps) => {
      // Each run starts past the previous run's duplicate window, with no dialog open.
      now += 2 * DEDUP_MS;
      setSystemTime(new Date(now));
      extension.report({ protocol: 5, status: "working", approval: null });
      let open: string | null = null;
      let mark: { id: string; at: number } | null = null;
      for (const st of steps) {
        if (st.t === "open") {
          open = st.id;
          extension.report({ status: "blocked", approval: { id: st.id, tool: "bash", reason: "" } });
        } else if (st.t === "close") {
          open = null;
          if (st.reported) extension.report({ status: "working", approval: null });
          else Object.assign(extension.snapshot, { status: "working", approval: null });
        } else if (st.t === "wait") {
          now += st.ms;
          setSystemTime(new Date(now));
        } else {
          s.clearCalls();
          if (st.fails) writeFileSync(`${s.home}/exit`, "1");
          let status: number;
          try {
            status = (await s.action(1, "approve", { id: st.id, allow: st.allow })).status;
          } finally {
            if (st.fails) rmSync(`${s.home}/exit`);
          }
          const asked = open === st.id && !(mark?.id === st.id && now - mark.at < DEDUP_MS) && !(st.allow && st.id === "call9");
          expect({ step: st, status, keys: s.calls().filter((c) => c[0] === "send") }).toEqual({
            step: st,
            status: asked ? (st.fails ? 502 : 200) : 409,
            keys: asked ? [["send", "1", "keys", st.allow ? "ctrl+q" : "Escape"]] : [],
          });
          if (asked) mark = st.fails ? null : { id: st.id, at: now };
        }
      }
    }),
    { numRuns: 150 },
  );
}, 30000);
