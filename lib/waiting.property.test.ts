import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import fc from "fast-check";
import { join } from "node:path";
import { WaitingWatch } from "./waiting";
import { groupRows, parseView, rowId, snoozeTarget } from "./waiting-view";

/** The CLI's groups, in its rank order. */
const BALLS = ["on_me", "on_machine", "on_timer", "on_someone", "on_my_time"] as const;
const LABEL: Record<string, string> = {
  on_me: "On me",
  on_machine: "Machine watching",
  on_timer: "On a timer",
  on_someone: "Waiting on something",
  on_my_time: "When I have time",
};
const known = (ball: unknown) => (BALLS as readonly unknown[]).includes(ball);

/** Mostly a ball the CLI writes, now and then one it doesn't. */
const ballArb = fc.oneof({ weight: 5, arbitrary: fc.constantFrom<unknown>(...BALLS) }, { weight: 1, arbitrary: fc.constantFrom<unknown>("nobody", "", "ON_TIMER", undefined, 3) });
const dueArb = fc.option(fc.constantFrom("2026-11-13T10:00:00Z", "2026-11-13T09:00:00Z", "2026-11-20T10:00:00Z", "2026-12-01T00:00:00+01:00", "soon"), { nil: undefined });
const waitArb = fc.record({
  id: fc.constantFrom<unknown>("w1", "w2", "w3", "w4", "", 5),
  ball: ballArb,
  kind: fc.constantFrom("time", "pr", "job", "command", "later", "something"),
  state: fc.constantFrom("waiting", "pending", "done", "acting", "review", "fired"),
  overdue: fc.boolean(),
  due_at: dueArb,
  snoozable: fc.oneof({ weight: 4, arbitrary: fc.boolean() }, { weight: 1, arbitrary: fc.constantFrom<unknown>("true", 1, null) }),
  repeat: fc.option(fc.constant({ every_s: 60 }), { nil: undefined }),
});
const rowFields = fc.record({
  ball: ballArb,
  outcome: fc.constantFrom<unknown>("fulfilled", "attention", "overdue", null),
  waits: fc.array(waitArb, { maxLength: 4 }),
});
/** A `list` answer; ids follow the index so every row is its own. */
const listArb = fc.record({ sessions: fc.array(rowFields, { maxLength: 8 }), panes: fc.array(rowFields, { maxLength: 4 }) }).map(({ sessions, panes }) => ({
  ok: true,
  counts: { on_me: 0 },
  sessions: sessions.map((s, i) => ({ session_id: `s${i}`, title: `Session ${i}`, line: "", ...s })),
  panes: panes.map((p, i) => ({ pane: i, label: `pane ${i}`, line: "", ...p })),
}));

describe("parseView and groupRows", () => {
  // dcdc4f6: every row the CLI ranks into a group is listed, a session only the clock holds (on_timer) included.
  test("every session and pane with a CLI ball is kept, in order, with every readable wait", () => {
    fc.assert(
      fc.property(listArb, (list) => {
        const parsed = parseView(list)!;
        const expected = [...list.sessions.filter((s) => known(s.ball)).map((s) => s.session_id), ...list.panes.filter((p) => known(p.ball)).map((p) => `pane:${p.pane}`)];
        expect(parsed.rows.map(rowId)).toEqual(expected);
        const raw = [...list.sessions, ...list.panes].filter((r) => known(r.ball));
        parsed.rows.forEach((row, i) => {
          expect(row.ball).toBe(raw[i].ball as (typeof BALLS)[number]);
          expect(row.waits.map((w) => w.id)).toEqual(raw[i].waits.flatMap((w) => (typeof w.id === "string" && w.id && known(w.ball) ? [w.id] : [])));
        });
      }),
    );
  });

  // dcdc4f6: the groups partition the listed rows by ball, in the CLI's rank order, On a timer among them.
  test("each listed row sits in exactly the group of its ball, groups in the CLI's rank order", () => {
    fc.assert(
      fc.property(listArb, (list) => {
        const groups = groupRows(parseView(list)!.rows);
        const raw = [...list.sessions.map((s) => ({ id: s.session_id, ball: s.ball })), ...list.panes.map((p) => ({ id: `pane:${p.pane}`, ball: p.ball }))].filter((r) => known(r.ball));
        // Only the balls that have rows, each once, in rank order.
        expect(groups.map((g) => g.ball)).toEqual(BALLS.filter((b) => raw.some((r) => r.ball === b)));
        for (const g of groups) {
          expect(g.label).toBe(LABEL[g.ball]);
          const ids = raw.filter((r) => r.ball === g.ball).map((r) => r.id);
          // On me sorts by outcome; every other group keeps the CLI's order, sessions before panes.
          if (g.ball === "on_me") expect(g.rows.map(rowId).sort()).toEqual(ids.sort());
          else expect(g.rows.map(rowId)).toEqual(ids);
        }
      }),
    );
  });
});

describe("snoozeTarget", () => {
  // f62178f: Snooze 1d targets only a wait the CLI marks snoozable, the earliest due (no time last, the first on a tie).
  test("picks the first earliest-due snoozable wait, and none without one", () => {
    fc.assert(
      fc.property(fc.array(waitArb, { maxLength: 6 }), (raw) => {
        const waits = raw.map((w, i) => ({ ...w, id: `w${i}`, ball: known(w.ball) ? w.ball : "on_me" }));
        const [row] = parseView({ ok: true, sessions: [{ session_id: "a", ball: "on_me", waits }] })!.rows;
        const target = snoozeTarget(row);
        const snoozable = waits.filter((w) => w.snoozable === true);
        if (!snoozable.length) return expect(target).toBeUndefined();
        // No time sorts last; on a tie the first in the CLI's order.
        const dues = snoozable.map((w) => Date.parse(w.due_at ?? "") || Infinity);
        expect(target?.id).toBe(snoozable[dues.indexOf(Math.min(...dues))].id);
        expect(target?.snoozable).toBe(true);
      }),
    );
  });
});

/** A path under a file: it can never exist, so the view file never changes and no folder is watched. */
const NOWHERE = join(import.meta.path, "state");
const T0 = Date.parse("2026-11-14T10:00:00Z");
const RETRY_MS = 60_000;
const HEALTH_STEP_MS = 5 * 60_000;

type Tick = { checkedAt: number; failed: boolean };
type Good = { ok: true; tag: string; health?: Tick };
type Answer = Good | { ok: false; out: string | null };

const view = (tag: string, health?: Tick) => ({
  ok: true,
  counts: { on_me: 0 },
  sessions: [{ session_id: tag, title: tag, ball: "on_machine", line: "", waits: [{ id: "w1", ball: "on_machine" }] }],
  panes: [],
  ...(health && { health: { checked_at: new Date(health.checkedAt).toISOString(), ...(health.failed && { error: "tick failed" }) } }),
});
const out = (a: Answer) => (a.ok ? JSON.stringify(view(a.tag, a.health)) : a.out);

const tickArb = fc.record({ checkedAt: fc.integer({ min: T0 - 30 * 60_000, max: T0 + 30 * 60_000 }), failed: fc.boolean() });
const answerArb: fc.Arbitrary<Answer> = fc.oneof(
  fc.record({ ok: fc.constant(true as const), tag: fc.constantFrom("a", "b", "c"), health: fc.option(tickArb, { nil: undefined }) }),
  fc.record({ ok: fc.constant(false as const), out: fc.constantFrom<string | null>(null, "", "not json", '{"ok":false,"error":"x"}', '{"ok":true}') }),
);
type Op = { kind: "advance"; ms: number } | { kind: "answer"; answer: Answer } | { kind: "check"; watched: boolean } | { kind: "refresh" };
const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant("advance" as const), ms: fc.oneof(fc.integer({ min: 0, max: 120_000 }), fc.constantFrom(RETRY_MS - 1, RETRY_MS, RETRY_MS + 1)) }),
  fc.record({ kind: fc.constant("answer" as const), answer: answerArb }),
  fc.record({ kind: fc.constant("check" as const), watched: fc.boolean() }),
  fc.constant({ kind: "refresh" as const }),
);

/** A watch whose `list` answers `t.next` and whose actions answer `t.action`; the CLI is this file, never run. */
function harness(first: string | null) {
  const t = { lists: 0, changes: 0, next: first, action: null as string | null };
  const watch = new WaitingWatch({
    env: { STERNA_WAITING: import.meta.path, XDG_STATE_HOME: NOWHERE },
    home: NOWHERE,
    run: async (argv) => {
      if (argv[1] !== "list") return t.action;
      t.lists++;
      return t.next;
    },
    changed: () => t.changes++,
    onMe: () => {},
  });
  return { t, watch };
}

afterEach(() => setSystemTime());

describe("WaitingWatch", () => {
  // 030ea90: a failed list is retried only while watched and at most once a minute; a failure keeps the last good rows and health.
  test("lists exactly when the retry clock allows, and a failure keeps the last good view's rows and health", async () => {
    await fc.assert(
      fc.asyncProperty(answerArb, fc.array(opArb, { maxLength: 30 }), async (first, ops) => {
        let now = T0;
        setSystemTime(now);
        const model = { lists: 1, error: !first.ok, failedAt: first.ok ? 0 : now, good: first.ok ? first : null, next: first };
        function listed() {
          model.lists++;
          if (model.next.ok) Object.assign(model, { error: false, good: model.next });
          else Object.assign(model, { error: true, failedAt: now });
        }
        const { t, watch } = harness(out(first));
        // An action whose answer carries no view has the watch list afresh.
        t.action = '{"ok":true}';
        try {
          await watch.view();
          for (const op of ops) {
            if (op.kind === "advance") setSystemTime((now += op.ms));
            else if (op.kind === "answer") {
              t.next = out(op.answer);
              model.next = op.answer;
            } else if (op.kind === "refresh") {
              // Refused without a row to act on; else it lists whatever the retry clock says.
              const { status } = await watch.act("seen", { session: model.good?.tag ?? "a" });
              // The list it starts is not awaited, and answers at once: it lands within these microtasks.
              for (let i = 0; i < 20; i++) await Promise.resolve();
              expect(status).toBe(model.good ? 200 : 404);
              if (model.good) listed();
            } else {
              await watch.check(op.watched);
              if (model.error && op.watched && now - model.failedAt >= RETRY_MS) listed();
            }
            expect(t.lists).toBe(model.lists);
            const held = watch.held;
            if (!held.available) throw new Error("a watch with its CLI went unavailable");
            expect(held.error !== undefined).toBe(model.error);
            expect(held.rows.map(rowId)).toEqual(model.good ? [model.good.tag] : []);
            expect(held.health).toEqual(model.good?.health);
          }
        } finally {
          watch.stop();
        }
      }),
    );
  });

  // 030ea90: a tick that moves health.checkedAt within a 5-minute step is no change to send; crossing a step or failing is one.
  test("changed() fires exactly when the health's step or failure moves, and the held health stays exact", async () => {
    await fc.assert(
      fc.asyncProperty(fc.option(tickArb, { nil: undefined }), fc.array(fc.option(tickArb, { nil: undefined }), { maxLength: 15 }), async (h0, ticks) => {
        setSystemTime(T0);
        const step = (h?: Tick) => (h ? `${Math.floor(h.checkedAt / HEALTH_STEP_MS)}:${h.failed}` : "none");
        const { t, watch } = harness(JSON.stringify(view("a", h0)));
        try {
          await watch.view();
          let changes = t.changes;
          let last = step(h0);
          for (const h of ticks) {
            t.action = JSON.stringify({ ok: true, view: view("a", h) });
            expect(await watch.act("seen", { session: "a" })).toEqual({ status: 200, body: { ok: true } });
            const moved = step(h) !== last;
            expect(t.changes - changes).toBe(moved ? 1 : 0);
            expect("health" in watch.held ? watch.held.health : undefined).toEqual(h);
            changes = t.changes;
            last = step(h);
          }
        } finally {
          watch.stop();
        }
      }),
    );
  });
});
