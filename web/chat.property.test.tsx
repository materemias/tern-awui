import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import fc from "fast-check";
import type { Ask, ChatEntry } from "./api";
import { Net, settle, specDom } from "./fakes";
import { parseAskForm } from "../lib/ask-form";

GlobalRegistrator.register({ url: "http://localhost/" });
const restoreDom = specDom();
afterAll(async () => {
  restoreDom();
  await GlobalRegistrator.unregister();
});
// The external drawing library is a deterministic renderer; Markdown's cache and DOM updates are real.
mock.module("mermaid", () => ({
  default: {
    initialize: () => {},
    render: async (id: string) => ({ svg: `<svg data-diagram="${id}"><path d="M0 0L10 10"/></svg>` }),
  },
}));
// Dynamic on purpose: preact binds to the DOM globals present when it loads.
const { render } = await import("preact");
const { act } = await import("preact/test-utils");
const { Chat, Markdown, ANSWER_TAKEN_MS } = await import("./chat");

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

const word = fc.stringMatching(/^[a-z]{1,12}$/);
function ask(html: string): Ask {
  const fields = parseAskForm(html);
  return { role: "ask", id: "property-ask", html, fields, question: fields[0]?.question ?? "", answer: null, ts: TS };
}
const showAsk = (html: string) => act(() => render(<Chat entries={[ask(html)]} block="5" rewind />, root));

// bdaf856: a lone field's question was buried in the form instead of heading its card, or repeated when promoted.
test("every lone-field form puts its question first without hiding its control or repeating a standalone question", async () => {
  await fc.assert(
    fc.asyncProperty(word, fc.constantFrom("radio", "text", "textarea"), fc.integer({ min: 1, max: 6 }), async (name, kind, level) => {
      const question = `Which ${name}?`;
      const html = kind === "radio"
        ? `<p>Context first.</p><fieldset><legend>${question}</legend><label><input type="radio" name="answer" value="a">A</label><label><input type="radio" name="answer" value="b">B</label></fieldset>`
        : `<p>Context first.</p><h${level}>${question}</h${level}><p><label>${question}${kind === "text" ? '<input name="answer">' : '<textarea name="answer"></textarea>'}</label></p>`;
      try {
        await showAsk(html);
        const form = root.querySelector("form.ask")!;
        expect(form.firstElementChild?.textContent).toBe(question);
        expect(root.querySelector(".ask-head")?.textContent).toBe(question);
        const body = root.querySelector(".ask-body")!;
        for (const candidate of body.querySelectorAll("legend, h1, h2, h3, h4, h5, h6, p")) {
          if (candidate.querySelector("input, textarea")) expect(candidate.classList.contains("ask-dup")).toBe(false);
          else expect(candidate.classList.contains("ask-dup")).toBe(candidate.textContent === question);
        }
        expect(body.querySelector("input, textarea")?.closest(".ask-dup")).toBeNull();
      } finally {
        await act(() => render(null, root));
      }
    }),
    { numRuns: 20, seed: 856 },
  );
});

// e6d1e67: an answer with no omp result left its form locked on "Sent" forever.
test("any unaccepted answer unlocks after the wait and can be edited and resent repeatedly", async () => {
  const net = new Net();
  const realTimeout = globalThis.setTimeout;
  let expire: (() => void) | undefined;
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    if (ms === ANSWER_TAKEN_MS) expire = fn;
    return realTimeout(fn, ms);
  }) as typeof setTimeout;
  net.install();
  try {
    await fc.assert(
      fc.asyncProperty(fc.array(word, { minLength: 1, maxLength: 3 }), fc.integer({ min: 1, max: 3 }), async (values, attempts) => {
        net.calls = [];
        try {
          await showAsk(values.map((value, i) => `<label>Field ${i}<input name="f${i}" value="${value}"></label>`).join(""));
          for (let attempt = 0; attempt < attempts; attempt++) {
            const expected = Object.fromEntries(values.map((value, i) => [`f${i}`, `${value}${attempt}`]));
            await act(() => {
              for (const [i, input] of [...root.querySelectorAll<HTMLInputElement>(".ask-body input")].entries()) {
                input.value = `${values[i]}${attempt}`;
                input.dispatchEvent(new Event("input", { bubbles: true }));
              }
            });
            expire = undefined;
            await act(async () => {
              root.querySelector<HTMLButtonElement>(".ask button[type=submit]")!.click();
              await settle();
            });
            expect(net.to("/api/blocks/5/answer").at(-1)).toEqual({ id: "property-ask", values: expected, other: {} });
            expect(root.querySelector(".ask.sent")).not.toBeNull();
            await act(() => expire?.());
            expect(root.querySelector(".ask .err")?.textContent).toContain("omp hasn't taken the answer");
            expect(root.querySelector(".ask.sent")).toBeNull();
            expect(root.querySelector<HTMLFieldSetElement>(".ask-form")!.disabled).toBe(false);
            expect(root.querySelector<HTMLButtonElement>(".ask button[type=submit]")!.disabled).toBe(false);
          }
          expect(net.to("/api/blocks/5/answer")).toHaveLength(attempts);
        } finally {
          await act(() => render(null, root));
        }
      }),
      { numRuns: 15, seed: 167 },
    );
  } finally {
    globalThis.setTimeout = realTimeout;
    net.restore();
  }
});

// 4b672b7: changing the text around a cached Mermaid diagram exposed its source for a frame.
test("a drawn diagram stays drawn synchronously through every surrounding-text update", async () => {
  await fc.assert(
    fc.asyncProperty(word, fc.array(word, { minLength: 1, maxLength: 5 }), async (label, updates) => {
      const diagram = `\`\`\`mermaid\ngraph TD\nA-->B[${label}]\n\`\`\``;
      try {
        await act(async () => {
          render(<Markdown class="md" text={diagram} />, root);
          await settle();
        });
        const drawn = root.querySelector(".figure svg")?.outerHTML;
        expect(drawn).toBeDefined();
        for (const [i, update] of updates.entries()) {
          // Inspect before yielding to a promise or paint, not after Mermaid has repaired a flash.
          await act(() => {
            render(<Markdown class="md" text={`${update} ${i}\n\n${diagram}\n\nMore ${i}`} />, root);
            expect(root.querySelector(".figure svg")?.outerHTML).toBe(drawn);
            expect(root.querySelector(".mermaid-src")).toBeNull();
          });
        }
      } finally {
        await act(() => render(null, root));
      }
    }),
    { numRuns: 15, seed: 672 },
  );
});
