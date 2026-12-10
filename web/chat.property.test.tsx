import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import fc from "fast-check";
import type { ChatEntry } from "./api";
import { specDom } from "./fakes";

GlobalRegistrator.register({ url: "http://localhost/" });
const restoreDom = specDom();
afterAll(async () => {
  restoreDom();
  await GlobalRegistrator.unregister();
});
// Dynamic on purpose: preact binds to the DOM globals present when it loads.
const { render } = await import("preact");
const { act } = await import("preact/test-utils");
const { Chat } = await import("./chat");

let root: HTMLElement;
beforeEach(() => {
  root = document.createElement("div");
  document.body.append(root);
});
afterEach(() => {
  render(null, root);
  root.remove();
});

const TS = new Date(2026, 0, 1, 14, 3).getTime();
/** What a finished turn's body may hold before its last words: tool groups, interim text, rule and cache-miss markers. */
const work = fc.array(fc.constantFrom("tools", "said", "rule", "cacheMiss"), { maxLength: 6 });

describe("turns", () => {
  // d28978c: a finished turn shows every text block after its last tool group, a final reply written in several blocks whole; earlier text folds.
  test("a finished turn shows exactly the text after its last tool group", async () => {
    await fc.assert(
      fc.asyncProperty(work, fc.integer({ min: 1, max: 4 }), async (before, blocks) => {
        const body: ChatEntry[] = [...before, ...Array<string>(blocks).fill("said")].map((kind, n): ChatEntry => {
          if (kind === "tools") return { role: "tools", calls: [{ name: "bash", intent: `Step ${n}` }], images: [], todo: null, ts: TS };
          if (kind === "rule") return { role: "rule", rules: [{ name: "no-cast", text: "" }], ts: TS };
          if (kind === "cacheMiss") return { role: "cacheMiss", tokens: 40_000, ts: TS };
          return { role: "assistant", text: `Reply ${n}.`, ts: TS };
        });
        const lastTools = body.findLastIndex((e) => e.role === "tools");
        const want = body.flatMap((e, i) => (e.role === "assistant" && i > lastTools ? [e.text] : []));
        const entries: ChatEntry[] = [{ role: "user", id: "u1", text: "ship it", images: [], ts: TS }, ...body, { role: "turn", ms: 60_000, model: "anthropic/claude-opus-5-5", ts: TS + 60_000 }];
        await act(() => render(<Chat entries={entries} block="5" rewind />, root));
        expect([...root.querySelectorAll(".msg.assistant")].map((e) => e.textContent?.trim())).toEqual(want);
        await act(() => render(null, root));
      }),
      { numRuns: 30 },
    );
  });
});
