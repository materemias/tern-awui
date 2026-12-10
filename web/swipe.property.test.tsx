import { afterAll, afterEach, beforeEach, expect, jest, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import fc from "fast-check";

GlobalRegistrator.register({ url: "http://localhost/", width: 412, height: 800 });
// Dynamic on purpose: preact binds to the DOM globals present when it loads.
const { render } = await import("preact");
const { act } = await import("preact/test-utils");
const { SwipeNav } = await import("./swipe");

/** swipe.tsx's geometry on an 800 px screen: hold zones are the top and bottom 64 px, a row is 48 px of travel. */
const HEIGHT = 800;
const ZONE = 64;
const ROW = 48;
const HOLD_FIRST_MS = 220;
const STEP_BUZZ_MS = 8;
const OPEN_BUZZ_MS = 20;
/** The y range of each hold zone: -1 top, 0 neither, 1 bottom. */
const ZONES = { [-1]: [0, ZONE - 1], 0: [ZONE, HEIGHT - ZONE], 1: [HEIGHT - ZONE + 1, HEIGHT] } as const;
const zoneOf = (y: number): -1 | 0 | 1 => (y < ZONE ? -1 : y > HEIGHT - ZONE ? 1 : 0);

const buzzes: number[] = [];
const restores: (() => void)[] = [];
function replace(target: object, key: PropertyKey, value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, writable: true, value });
  restores.push(() => {
    if (previous) Object.defineProperty(target, key, previous);
    else Reflect.deleteProperty(target, key);
  });
}
beforeEach(() => {
  jest.useFakeTimers();
  // happy-dom's window owns separate timer methods; the hold timer runs on Bun's fake clock.
  replace(window, "setTimeout", globalThis.setTimeout);
  replace(window, "clearTimeout", globalThis.clearTimeout);
  replace(navigator, "vibrate", (ms: number) => buzzes.push(ms));
});
afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
  jest.useRealTimers();
});
afterAll(() => GlobalRegistrator.unregister());

/** Runs the fake clock forward: the wheel's hold timer fires on it. */
const advance = (ms: number) =>
  act(() => {
    jest.advanceTimersByTime(ms);
  });

/**
 * Mounts a SwipeNav among `n` siblings at `index` and opens its wheel: a sideways drag along `fromY`
 * toward a sibling that exists, then a turn to `openY`. Returns the finger's x and the event helpers.
 */
async function openWheel(n: number, index: number, fromY: number, openY: number, towardNext: boolean) {
  const root = document.createElement("div");
  document.body.append(root);
  const items = Array.from({ length: n }, (_, i) => ({ href: `#/s${i}`, label: `s${i}` }));
  await act(() => render(<SwipeNav siblings={() => ({ items, index })}><p>page</p></SwipeNav>, root));
  const box = root.querySelector<HTMLElement>(".swipe");
  if (!box) throw new Error("Missing .swipe");
  // happy-dom lays nothing out: the wrapper fills the 800 px screen, as `100dvh` does on a phone.
  box.getBoundingClientRect = () => ({ top: 0, bottom: HEIGHT, left: 0, right: 412, width: 412, height: HEIGHT, x: 0, y: 0, toJSON() {} }) as DOMRect;
  let stamp = 0;
  const touch = (type: string, x: number, y: number) =>
    act(() => {
      const e = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(e, { touches: { value: type === "touchcancel" ? [] : [{ clientX: x, clientY: y }] }, timeStamp: { value: (stamp += 16) } });
      root.querySelector("p")?.dispatchEvent(e);
    });
  const count = () => root.querySelector(".swipe-count")?.textContent;
  const close = async () => {
    await touch("touchcancel", 0, 0);
    await act(() => render(null, root));
    root.remove();
  };
  // Finger to the left opens the next sibling's side, to the right the previous one's.
  const sign = towardNext ? -1 : 1;
  const startX = towardNext ? 360 : 50;
  await touch("touchstart", startX, fromY);
  for (const dx of [20, 60, 100, 120]) await touch("touchmove", startX + sign * dx, fromY);
  const x = startX + sign * 120;
  await touch("touchmove", x, openY);
  expect(root.querySelector(".swipe-wheel")).not.toBeNull();
  expect(count()).toBe(`${index + 1} / ${n}`);
  return { root, x, touch, count, close };
}

/** Siblings, the open one, and a drag direction with a sibling on that side. */
const placeArb = fc
  .integer({ min: 2, max: 9 })
  .chain((n) => fc.record({ n: fc.constant(n), index: fc.integer({ min: 0, max: n - 1 }), next: fc.boolean() }))
  .map(({ n, index, next }) => ({ n, index, towardNext: index === 0 || (index < n - 1 && next) }));
const zoneYArb = (zone: -1 | 0 | 1) => fc.integer({ min: ZONES[zone][0], max: ZONES[zone][1] });
/** Where the wheel opens, and the approach: a sideways drag 25-80 px above or below it, so the turn opens the wheel. */
const openArb = fc
  .record({ openY: fc.oneof(zoneYArb(-1), zoneYArb(0), zoneYArb(1)), turn: fc.integer({ min: 25, max: 80 }), up: fc.boolean() })
  .map(({ openY, turn, up }) => {
    const fromY = up ? openY - turn : openY + turn;
    return { openY, fromY: fromY < 0 || fromY > HEIGHT ? (up ? openY + turn : openY - turn) : fromY };
  });

// 6ed8ea6: a wheel opened with the finger in a hold zone never steps by itself while the finger stays
// in that zone and travels less than a row, however long it is held.
test("the wheel never steps from the edge it opened at until the finger leaves it", async () => {
  await fc.assert(
    fc.asyncProperty(
      placeArb,
      openArb,
      fc.array(fc.record({ dy: fc.integer({ min: -(ROW - 1), max: ROW - 1 }), ms: fc.integer({ min: 0, max: 1500 }) }), { maxLength: 4 }),
      fc.integer({ min: 0, max: 3000 }),
      async ({ n, index, towardNext }, { openY, fromY }, jitter, hold) => {
        buzzes.length = 0;
        const wheel = await openWheel(n, index, fromY, openY, towardNext);
        const [low, high] = ZONES[zoneOf(openY)];
        try {
          for (const { dy, ms } of jitter) {
            await wheel.touch("touchmove", wheel.x, Math.min(Math.max(openY + dy, low), high));
            await advance(ms);
          }
          await advance(hold);
          expect(buzzes).toEqual([OPEN_BUZZ_MS]);
          expect(wheel.count()).toBe(`${index + 1} / ${n}`);
          expect(wheel.root.querySelector(".swipe-edge.on")).toBeNull();
        } finally {
          await wheel.close();
        }
      },
    ),
    { numRuns: 100 },
  );
});

// 6ed8ea6, the other half: leaving the zone the wheel opened at and coming back holds there again,
// stepping toward that edge within the first hold interval whenever there is a sibling that way.
test("a finger that leaves the opening edge and returns steps toward it again", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom(-1 as const, 1 as const),
      fc.integer({ min: 4, max: 15 }),
      fc.boolean(),
      fc.integer({ min: 25, max: 80 }),
      zoneYArb(0),
      async (zone, index, towardNext, turn, awayY) => {
        buzzes.length = 0;
        const n = 20;
        const openY = zone < 0 ? ZONE - 10 : HEIGHT - ZONE + 10;
        const wheel = await openWheel(n, index, openY - zone * turn, openY, towardNext);
        try {
          await wheel.touch("touchmove", wheel.x, awayY);
          await wheel.touch("touchmove", wheel.x, openY);
          const at = Number(wheel.count()?.split(" / ")[0]);
          // Row travel on the way out and back may have reached the end of the list: nothing left to step to.
          if (zone > 0 ? at === n : at === 1) return;
          expect(wheel.root.querySelector(`.swipe-edge.${zone > 0 ? "down" : "up"}.on`)).not.toBeNull();
          const before = buzzes.length;
          await advance(HOLD_FIRST_MS);
          expect(buzzes.slice(before)).toEqual([STEP_BUZZ_MS]);
          expect(wheel.count()).toBe(`${at + zone} / ${n}`);
        } finally {
          await wheel.close();
        }
      },
    ),
    { numRuns: 60 },
  );
});
