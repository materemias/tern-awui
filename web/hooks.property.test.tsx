import { afterAll, afterEach, beforeEach, expect, jest, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import fc from "fast-check";
import type { State } from "./api";
import { FakeEventSource, item, Net, settle, state } from "./fakes";

GlobalRegistrator.register({ url: "http://localhost/" });
afterAll(() => GlobalRegistrator.unregister());
// Static imports would bind Preact to the environment before the DOM is registered.
const { render } = await import("preact");
const { act } = await import("preact/test-utils");
const { useStream } = await import("./hooks");

const net = new Net();
const restores: (() => void)[] = [];
function property(target: object, key: PropertyKey, value: unknown) {
  const old = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, writable: true, value });
  restores.push(() => {
    if (old) Object.defineProperty(target, key, old);
    else Reflect.deleteProperty(target, key);
  });
}
beforeEach(() => {
  jest.useFakeTimers({ now: 2_000_000_000_000 });
  net.install();
  property(globalThis, "EventSource", FakeEventSource);
  property(document, "visibilityState", "visible");
});
afterEach(() => {
  for (const undo of restores.splice(0).reverse()) undo();
  jest.clearAllTimers();
  jest.useRealTimers();
  net.restore();
});

function Host() {
  useStream(null, "chat");
  return null;
}

const BLOCKS = ["1", "2", "3", "4", "5"];
/** Session notifications are tagged `b<block>`; the others belong to something else. */
const tagsArb = fc.subarray([...BLOCKS.map((b) => `b${b}`), "tern", "b", "bfoo", "b-5", "other"]);
/**
 * A pane listing: rows with their unseen state, and a badge that counts the unseen rows or, for a
 * listing that lost rows (a failed pane listing), more or fewer.
 */
const listingArb = fc.record({
  rows: fc.uniqueArray(fc.record({ block: fc.constantFrom(...BLOCKS), unseen: fc.constantFrom(null, "done" as const, "blocked" as const) }), { selector: (r) => r.block }),
  badgeOff: fc.oneof({ weight: 4, arbitrary: fc.constant(0) }, { weight: 1, arbitrary: fc.constantFrom(-1, 1, 2) }),
});
type Listing = { rows: { block: string; unseen: "done" | "blocked" | null }[]; badgeOff: number };
const unseenTags = (l: Listing) => new Set(l.rows.filter((r) => r.unseen).map((r) => `b${r.block}`));
const toState = (l: Listing): State => state(l.rows.map((r) => item({ block: r.block, unseen: r.unseen })), { badge: Math.max(0, unseenTags(l).size + l.badgeOff) });
/** The unread sessions a listing proves, or null when it can't: its badge must count exactly its unseen rows. */
const proof = (l: Listing) => (toState(l).badge === unseenTags(l).size ? unseenTags(l) : null);
/** What `/api/state` answers: a listing, or a failure that proves nothing. */
const fetchedArb = fc.oneof(
  { weight: 4, arbitrary: listingArb.map((listing) => ({ t: "listing" as const, listing })) },
  { weight: 1, arbitrary: fc.constantFrom({ t: "http" as const }, { t: "network" as const }, { t: "json" as const }, { t: "shape" as const }) },
);

// 627f1e7: a session notification closes only when the fresh /api/state and the latest stream state
// (which may have arrived while the request ran) are both complete and neither lists its session as
// unseen; then every such notification closes, and nothing else ever does.
test("dismissing seen session notifications never closes an unread one", async () => {
  await fc.assert(
    fc.asyncProperty(tagsArb, listingArb, fc.option(listingArb, { nil: undefined }), fetchedArb, async (tags, first, newer, fetched) => {
      const notifications = tags.map((tag) => ({ tag, closed: 0, close() { this.closed++; } }));
      const serviceWorker = Object.assign(new EventTarget(), { getRegistration: async () => ({ getNotifications: async () => notifications }) });
      property(navigator, "serviceWorker", serviceWorker);
      FakeEventSource.all = [];
      // The first state request stays pending until the test answers it; later ones never answer.
      const reply = Promise.withResolvers<Response>();
      // Without session notifications no request is made, and nothing else would take the rejection.
      reply.promise.catch(() => {});
      let requests = 0;
      net.reply = () => (++requests === 1 ? reply.promise : new Promise<Response>(() => {}));
      const root = document.createElement("div");
      document.body.append(root);
      try {
        await act(() => render(<Host />, root));
        await act(() => FakeEventSource.last.open());
        const emit = (l: Listing) =>
          act(async () => {
            FakeEventSource.last.emit("state", toState(l));
            await settle();
          });
        await emit(first);
        if (newer) await emit(newer);
        await act(async () => {
          if (fetched.t === "network") reply.reject(new Error("offline"));
          else if (fetched.t === "http") reply.resolve(new Response("unavailable", { status: 503 }));
          else if (fetched.t === "json") reply.resolve(new Response("not json"));
          else if (fetched.t === "shape") reply.resolve(Response.json({ badge: 0, projects: [{ items: [{ block: "6" }] }] }));
          else reply.resolve(Response.json(toState(fetched.listing)));
          await settle();
        });
        const fresh = fetched.t === "listing" ? proof(fetched.listing) : null;
        const current = proof(newer ?? first);
        // A session notification is read when both snapshots are complete and neither has it unseen.
        const read = (tag: string) => !!fresh && !!current && /^b\d+$/.test(tag) && !fresh.has(tag) && !current.has(tag);
        for (const n of notifications) expect({ tag: n.tag, closed: n.closed }).toEqual({ tag: n.tag, closed: read(n.tag) ? 1 : 0 });
      } finally {
        await act(() => render(null, root));
        root.remove();
        restores.pop()?.();
      }
    }),
    { numRuns: 120 },
  );
});
