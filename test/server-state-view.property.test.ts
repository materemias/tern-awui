import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import fc from "fast-check";
import { isDeepStrictEqual } from "node:util";
import { arr, obj } from "../lib/json";
import { Events, Sandbox, until } from "./server-harness";

const s = new Sandbox();
s.dist = `${s.home}/dist/`;
// Each run waits on one change's batch: a short one keeps the 16 runs quick.
s.timings = { stateBatchMs: 10 };
const events = new Events();
const config = `${s.home}/.config/tern-awui`;
const installed = `${s.home}/.omp/agent/extensions/tern-mobile.ts`;
const source = `${import.meta.dir}/../omp-extension/tern-mobile.ts`;
// Links to another checkout's file; the names differ in length so each link differs on disk too.
const FOREIGN = { a: `${s.home}/other/a.ts`, b: `${s.home}/other/bb.ts` } as const;
const base = s.tree.sessions;

beforeAll(async () => {
  mkdirSync(s.dist!, { recursive: true });
  mkdirSync(`${s.home}/.omp/agent/extensions`, { recursive: true });
  mkdirSync(`${s.home}/other`, { recursive: true });
  for (const path of Object.values(FOREIGN)) writeFileSync(path, "// another checkout\n");
  await s.start();
  await events.open(s);
  await events.take("state");
}, 6000);
afterAll(() => s.close());

/** Replaces `path` at once, as a new file, so no reader sees it half written or keeps a stale stat. */
function replace(path: string, text: string) {
  writeFileSync(`${path}.tmp`, text);
  renameSync(`${path}.tmp`, path);
}

const change = fc.oneof(
  // Tern's sessions: renamed, added, closed, shown elsewhere. None holds a pane, so no row changes with them.
  fc.record({
    field: fc.constant("ternSessions" as const),
    sessions: fc.array(fc.record({ name: fc.constantFrom("Default", "pi-durable", "work", "Ünnep"), shown: fc.boolean() }), { maxLength: 3 }),
  }),
  // A new build of the app.
  fc.record({ field: fc.constant("app" as const), id: fc.stringMatching(/^[0-9a-f]{0,10}$/) }),
  // Calls that didn't reach the user, kept or dismissed.
  fc.record({
    field: fc.constant("missedCalls" as const),
    calls: fc.array(
      fc.record({
        reason: fc.constantFrom("Need a decision", "Build broke", "Done"),
        outcome: fc.constantFrom("refused", "missed", "declined", "failed"),
        block: fc.constantFrom("1", "2"),
      }),
      { maxLength: 3 },
    ),
  }),
  // The installed omp extension: gone, a stale copy, a link to another checkout, or this one's file.
  fc.record({ field: fc.constant("extension" as const), kind: fc.constantFrom("missing", "stale", "foreign-a", "foreign-b", "ok") }),
);
type Change = typeof change extends fc.Arbitrary<infer C> ? C : never;

/** Makes the change on disk; returns the field as the list must carry it afterwards. */
function apply(c: Change): unknown {
  switch (c.field) {
    case "ternSessions": {
      const extra = c.sessions.map((t, i) => ({ id: 50 + i, name: t.name, shown: t.shown, tabs: [] }));
      s.tree = { ...s.tree, sessions: [...arr(base), ...extra] };
      s.saveTree();
      return extra.map((t) => ({ id: String(t.id), name: t.name, shown: t.shown }));
    }
    case "app":
      replace(`${s.dist}build-id`, c.id);
      return c.id;
    case "missedCalls": {
      const now = Date.now();
      const calls = c.calls.map((m, i) => ({ id: `m${i}`, block: m.block, sessionId: "", title: `Pane ${m.block}`, reason: m.reason, at: now - (c.calls.length - i) * 60_000, outcome: m.outcome, detail: "" }));
      replace(`${config}/call-missed.json`, JSON.stringify(calls));
      // Newest first, without the session id; no session is bridged, so none can be called back.
      return calls.toReversed().map(({ sessionId: _, ...m }) => ({ ...m, callable: false }));
    }
    case "extension": {
      rmSync(installed, { force: true });
      if (c.kind === "stale") writeFileSync(installed, "// an older copy\n");
      if (c.kind === "ok") symlinkSync(source, installed);
      if (c.kind === "foreign-a" || c.kind === "foreign-b") symlinkSync(FOREIGN[c.kind === "foreign-a" ? "a" : "b"], installed);
      return { status: c.kind.replace(/-.*/, ""), target: c.kind === "foreign-a" ? FOREIGN.a : c.kind === "foreign-b" ? FOREIGN.b : "" };
    }
  }
}

/** The field as the stream's list last left it. */
function shown(field: Change["field"]): unknown {
  const value = obj(events.list)[field];
  if (field !== "extension") return value;
  const { status, target } = obj(value);
  return { status, target };
}

// fb74958: the stream's state view key must cover every top-level field (once it missed `missedCalls`),
// else a change to that field alone never reaches the phone.
test("a change to any one top-level field of the list reaches an open stream", async () => {
  await fc.assert(
    fc.asyncProperty(change, async (c) => {
      const expected = apply(c);
      s.signal();
      await until(() => isDeepStrictEqual(shown(c.field), expected), `${c.field} on the stream`, 1500).catch(() => {
        expect({ field: c.field, shown: shown(c.field) }).toEqual({ field: c.field, shown: expected });
      });
    }),
    { numRuns: 16 },
  );
}, 60000);
