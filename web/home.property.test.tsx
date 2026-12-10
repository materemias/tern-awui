import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import fc from "fast-check";
import type { Closed } from "./api";
import { FakeEventSource, item, Net, settle, state } from "./fakes";

GlobalRegistrator.register({ url: "http://localhost/" });
afterAll(() => GlobalRegistrator.unregister());
// Preact and Home must bind to the registered browser globals, so static imports cannot work here.
const { render } = await import("preact");
const { act } = await import("preact/test-utils");
const { Home } = await import("./home");
const { usePush } = await import("./push");
function HomeHost() {
  return <Home wide={false} push={usePush()} />;
}

const net = new Net();
const realEventSource = Object.getOwnPropertyDescriptor(globalThis, "EventSource");
let root: HTMLElement;
beforeEach(() => {
  root = document.createElement("div");
  document.body.append(root);
  Object.defineProperty(globalThis, "EventSource", { configurable: true, writable: true, value: FakeEventSource });
  net.install();
});
afterEach(() => {
  render(null, root);
  root.remove();
  net.restore();
  if (realEventSource) Object.defineProperty(globalThis, "EventSource", realEventSource);
  else Reflect.deleteProperty(globalThis, "EventSource");
});
async function click(el: Element | null | undefined) {
  if (!el) throw new Error("nothing to click");
  await act(async () => {
    (el as HTMLElement).click();
    await settle();
  });
}
const word = fc.stringMatching(/^[a-z]{1,10}$/);
const rowData = fc.record({
  project: word,
  title: word,
  titled: fc.boolean(),
  tag: fc.option(word, { nil: null }),
  icon: fc.constantFrom(null, "★", "◇"),
});

// 10a0afb: Parked and Closed rows led with a title instead of identifying their project first.
test("every Parked and Closed row leads with its own project through arbitrary tab switches", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(rowData, { minLength: 1, maxLength: 4 }), fc.array(fc.constantFrom("Parked", "Closed"), { maxLength: 5 }), async (rows, switches) => {
      localStorage.clear();
      localStorage.setItem("tern-mobile:new-sheet-tab", "parked");
      history.replaceState(null, "", "/");
      FakeEventSource.all = [];
      const parked = rows.map((r, i) => item({
        block: String(i + 10), project: `${r.project}-${i}`, title: `${r.title} session ${i}`,
        cwd: `/w/${r.project}-${i}`, tag: r.tag, icon: r.icon, parked: true, since: i + 1,
      }));
      const closed: Closed[] = rows.map((r, i) => ({
        agent: "omp", id: `closed-${i}`, cwd: `/w/${r.project}-${i}`, title: r.titled ? `${r.title} session ${i}` : "",
        prompt: `Prompt ${i}`, recap: "", icon: r.icon, tag: r.tag, at: i + 1,
      }));
      net.reply = (call) => Response.json(call.url === "/api/closed" ? { sessions: closed, home: "/w" } : { projects: [], home: "/w" });
      try {
        await act(() => render(<HomeHost />, root));
        await act(() => {
          FakeEventSource.last.open();
          FakeEventSource.last.emit("state", state(parked));
        });
        await click(root.querySelector('[aria-label="New omp in a project"]'));
        for (const tab of ["Parked", "Closed", ...switches]) {
          await click([...root.querySelectorAll('[role="tab"]')].find((el) => el.textContent === tab));
          await act(() => settle());
          const visible = [...root.querySelectorAll(".sheet-list .closed-main, .sheet-list .row")];
          const expected = tab === "Parked" ? [...parked].reverse() : closed;
          expect(visible).toHaveLength(expected.length);
          for (const [i, el] of visible.entries()) {
            const project = tab === "Parked" ? parked[parked.length - 1 - i].project : `${rows[i].project}-${i}`;
            const title = expected[i].title || closed[i].prompt;
            expect(el.textContent?.startsWith(project)).toBe(true);
            expect(el.textContent).toContain(title);
          }
        }
      } finally {
        await act(() => render(null, root));
      }
    }),
    { numRuns: 20, seed: 100 },
  );
});
