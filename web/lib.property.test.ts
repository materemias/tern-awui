import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import type { Item, Project } from "./api";
import { item } from "./fakes";
import { listProjects, swipeOrder } from "./lib";

const NOW = 2_000_000_000_000;
const PROJECTS = ["app", "web", "ops"];
const SESSIONS = ["Default", "pi-durable", "spare"];

/** A row as the server lists it: an omp or a shell, in a tab of one Tern session or parked (in none). */
const rowArb = fc.record({
  project: fc.constantFrom(...PROJECTS),
  omp: fc.boolean(),
  parked: fc.boolean(),
  status: fc.constantFrom("idle", "working", "blocked", null),
  unseen: fc.constantFrom(null, "done" as const, "blocked" as const),
  ternSession: fc.constantFrom(...SESSIONS),
  // Hours since the last touch, around the one-day line; null: no time (shells, notes).
  ageHours: fc.constantFrom(null, 1, 23, 25, 100),
});
const projectsArb = fc.array(rowArb, { maxLength: 14 }).map((rows): Project[] => {
  const byName = new Map<string, Item[]>();
  rows.forEach((r, i) => {
    const row = item({
      block: String(i + 1),
      project: r.project,
      ...(!r.omp && { agent: null, live: null }),
      parked: r.parked,
      status: r.status,
      unseen: r.unseen,
      ternSession: r.parked ? null : r.ternSession,
      since: r.ageHours === null ? 0 : NOW - r.ageHours * 3600_000,
    });
    byName.set(r.project, [...(byName.get(r.project) ?? []), row]);
  });
  return [...byName].map(([name, items]) => ({ name, items }));
});
const optionsArb = fc.record({
  hideOld: fc.boolean(),
  collapsed: fc.subarray(PROJECTS).map((names) => new Set(names)),
  // Blocks the run of swipes passed; some may not be listed at all.
  keep: fc.subarray(Array.from({ length: 16 }, (_, i) => String(i + 1))).map((blocks) => new Set(blocks)),
  session: fc.constantFrom(null, ...SESSIONS, "closed since"),
});
const blocks = (items: Item[]) => items.map((i) => i.block);

describe("swipeOrder within a picked Tern session", () => {
  // 2d9f94e: without kept blocks, a swipe steps through exactly the list's omp rows, in its order,
  // in the picked Tern session as in All: never a row the list leaves out.
  test("steps through the omp rows the list shows, collapsed projects aside", () => {
    fc.assert(
      fc.property(projectsArb, optionsArb, (projects, o) => {
        const listed = listProjects(projects, "", o.hideOld, NOW, null, o.session)
          .filter((p) => !o.collapsed.has(p.name))
          .flatMap((p) => p.items)
          .filter((i) => i.agent);
        expect(blocks(swipeOrder(projects, { ...o, now: NOW, keep: new Set() }))).toEqual(blocks(listed));
      }),
    );
  });

  // 2d9f94e: picking a Tern session only drops other sessions' rows: its own, parked ones (in none)
  // and kept blocks stay, in the same order as under All.
  test("a picked session is All without other sessions' unkept rows", () => {
    fc.assert(
      fc.property(projectsArb, optionsArb, (projects, o) => {
        const all = swipeOrder(projects, { ...o, now: NOW, session: null });
        const picked = swipeOrder(projects, { ...o, now: NOW });
        const own = (i: Item) => o.keep.has(i.block) || i.ternSession === null || i.ternSession === o.session;
        expect(blocks(picked)).toEqual(blocks(o.session === null ? all : all.filter(own)));
        const present = new Set(projects.flatMap((p) => blocks(p.items)));
        for (const block of o.keep) if (present.has(block)) expect(blocks(picked)).toContain(block);
      }),
    );
  });
});
