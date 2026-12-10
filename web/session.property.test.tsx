import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import fc from "fast-check";
import { FakeEventSource, Net, item, settle, specDom, state } from "./fakes";

GlobalRegistrator.register({ url: "http://localhost/" });
const restoreDom = specDom();
// Preact and DOMPurify must bind to the DOM registered above, not the pre-test environment.
const { render } = await import("preact");
const { act } = await import("preact/test-utils");
const { Session } = await import("./session");
const { origins } = await import("./hooks");

// happy-dom has no layout engine: deliver browser resize notifications only for observed elements.
class SizeChanges {
  static active = new Set<SizeChanges>();
  targets = new Set<Element>();
  constructor(private callback: ResizeObserverCallback) { SizeChanges.active.add(this); }
  observe(target: Element) { this.targets.add(target); }
  unobserve(target: Element) { this.targets.delete(target); }
  disconnect() { this.targets.clear(); }
  static deliver(target: Element) {
    for (const observer of SizeChanges.active) {
      if (observer.targets.has(target)) observer.callback([{ target } as ResizeObserverEntry], observer as unknown as ResizeObserver);
    }
  }
}

const net = new Net();
const originalSource = globalThis.EventSource;
const originalResize = globalThis.ResizeObserver;
beforeEach(() => {
  net.install();
  origins.clear();
  FakeEventSource.all = [];
  globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
  globalThis.ResizeObserver = SizeChanges as unknown as typeof ResizeObserver;
  history.replaceState(null, "", "#/b/5");
});
afterEach(() => {
  net.restore();
  globalThis.EventSource = originalSource;
  globalThis.ResizeObserver = originalResize;
  SizeChanges.active.clear();
});
afterAll(() => {
  restoreDom();
  GlobalRegistrator.unregister();
});

async function open() {
  const root = document.createElement("div");
  document.body.append(root);
  await act(() => render(<Session block="5" />, root));
  await act(() => FakeEventSource.last.emit("state", state([item({ status: "working", since: Date.now() })])));
  await act(async () => {
    FakeEventSource.last.emit("chat", { entries: [{ role: "user", id: "u1", text: "go", images: [], ts: 1 }, { role: "assistant", text: "Answer", ts: 2 }] });
    await settle();
  });
  return { root, scroll: root.querySelector<HTMLElement>(".scroll")! };
}

/** A browser-clamped scroll range: programmatic scrollHeight assignments land at its bottom. */
function geometry(scroll: HTMLElement, height: number, content: number) {
  let top = 0;
  let total = content;
  Object.defineProperties(scroll, {
    clientHeight: { configurable: true, get: () => height },
    scrollHeight: { configurable: true, get: () => total },
    scrollTop: { configurable: true, get: () => top, set: (value: number) => { top = Math.max(0, Math.min(total - height, value)); } },
  });
  return { grow: (by: number) => { total += by; } };
}

const viewport = fc.record({ height: fc.integer({ min: 240, max: 900 }), overflow: fc.integer({ min: 200, max: 2500 }) });

// f2dbc01: prompt navigation is hidden at the end and appears only after scrolling up out of the end's slack.
test("prompt navigation follows distance from the end across scroll sequences", async () => {
  await fc.assert(
    fc.asyncProperty(viewport, fc.array(fc.integer({ min: 0, max: 180 }), { minLength: 2, maxLength: 8 }), async ({ height, overflow }, gaps) => {
      const { root, scroll } = await open();
      try {
        geometry(scroll, height, height + overflow);
        // Always traverse both sides of the boundary, then vary the reader's sequence around it.
        for (const gap of [0, 79, 80, 81, ...gaps, 0]) {
          scroll.scrollTop = overflow - gap;
          await act(() => void scroll.dispatchEvent(new Event("scroll")));
          expect(root.querySelector("[aria-label='Previous prompt']") !== null).toBe(gap >= 80);
          expect(root.querySelector(".jump-latest") !== null).toBe(gap >= 80);
        }
      } finally {
        await act(() => render(null, root));
        root.remove();
      }
    }),
    { numRuns: 30, seed: 0xf2dbc0 },
  );
});

// 503f1ba: growth of any child below the chat follows the bottom only while the reader is pinned there.
test("resizing or adding content below the chat preserves bottom pinning without moving a scrolled-up reader", async () => {
  await fc.assert(
    fc.asyncProperty(
      viewport,
      fc.array(fc.record({ pinned: fc.boolean(), growth: fc.integer({ min: 1, max: 600 }), newChild: fc.boolean() }), { minLength: 2, maxLength: 6 }),
      async ({ height, overflow }, events) => {
        const { root, scroll } = await open();
        try {
          const box = geometry(scroll, height, height + overflow);
          let target = root.querySelector<HTMLElement>(".working-row")!;
          // Both reader states see generated growth amounts before the arbitrary event sequence.
          for (const [index, event] of events.entries()) {
            const pinned = index < 2 ? index === 0 : event.pinned;
            scroll.scrollTop = scroll.scrollHeight - height - (pinned ? 0 : 150);
            await act(() => void scroll.dispatchEvent(new Event("scroll")));
            const before = scroll.scrollTop;
            if (event.newChild) {
              target = document.createElement("div");
              await act(async () => {
                scroll.append(target);
                await settle();
              });
            }
            box.grow(event.growth);
            await act(() => SizeChanges.deliver(target));
            expect(scroll.scrollTop).toBe(pinned ? scroll.scrollHeight - height : before);
          }
        } finally {
          await act(() => render(null, root));
          root.remove();
        }
      },
    ),
    { numRuns: 30, seed: 0x503f1b },
  );
});
