import { afterAll, afterEach, beforeEach, expect, jest, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import fc from "fast-check";
import type { ComponentProps } from "preact";
import { item, Net, settle, specDom } from "./fakes";

GlobalRegistrator.register({ url: "http://localhost/" });
const restoreDom = specDom();
// Dynamic on purpose: preact binds to the DOM globals present when it loads.
const { render } = await import("preact");
const { act } = await import("preact/test-utils");
const { Composer } = await import("./composer");

type Props = ComponentProps<typeof Composer>;
const net = new Net();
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
  jest.setSystemTime(new Date("2026-01-01T12:00:00Z"));
  // happy-dom's window owns separate timer methods; drive both clocks with Bun's timers.
  replace(window, "setTimeout", globalThis.setTimeout);
  replace(window, "clearTimeout", globalThis.clearTimeout);
  replace(navigator, "vibrate", () => true);
  let previews = 0;
  replace(URL, "createObjectURL", () => `blob:property-${++previews}`);
  replace(URL, "revokeObjectURL", () => {});
});
afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
  jest.useRealTimers();
  net.restore();
});
afterAll(async () => {
  restoreDom();
  await GlobalRegistrator.unregister();
});

const AGENT = item().agent;
if (!AGENT) throw new Error("Missing agent fixture");
/** A working omp in session `sessionId`: Ctrl+Enter queues a follow-up, Send steers. */
const working = (sessionId: string) => item({ status: "working", agent: { ...AGENT, sessionId } });

type Action =
  | { t: "send"; text: string; followUp: boolean; ok: boolean }
  | { t: "paste" }
  | { t: "session"; id: string }
  | { t: "block"; id: string };

// Texts that trim to the same prompt, and others; none is a `/btw` command.
const actionArb: fc.Arbitrary<Action> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ t: fc.constant("send" as const), text: fc.constantFrom("a", " a", "a ", "b", "fix it"), followUp: fc.boolean(), ok: fc.boolean() }) },
  { weight: 1, arbitrary: fc.constant({ t: "paste" as const }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant("session" as const), id: fc.constantFrom("s", "t") }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant("block" as const), id: fc.constantFrom("5", "6") }) },
);

type Sent = { url: string; sessionId: string; ok: boolean; body: { text: string; followUp?: boolean; images?: { data: string }[]; id?: unknown } };

/** Drives one Composer through `actions`; returns every prompt send with the session it went to and whether it failed. */
async function drive(actions: Action[]): Promise<Sent[]> {
  const root = document.createElement("div");
  document.body.append(root);
  net.install();
  let props: Props = {
    block: "5",
    item: working("s"),
    draft: { live: true, text: "" },
    roles: [],
    btw: null,
    call: { state: "idle", flowing: false, muted: false, hungUp: null, voiceable: false, error: null, toggleMute() {}, start: async () => {}, hangup() {}, setError() {}, cancelAnswer() {} },
    setBtw: () => {},
  };
  const flush = () => act(() => settle());
  const show = async (over: Partial<Props>) => {
    props = { ...props, ...over };
    await act(() => render(<Composer {...props} />, root));
    await flush();
  };
  const area = () => root.querySelector("textarea") ?? fail("Missing composer textarea");
  const sendButton = () => [...root.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "Send") ?? fail("Missing Send");
  const outcomes: { sessionId: string; ok: boolean }[] = [];
  let images = 0;
  let sessionId = "s";
  try {
    await show({});
    for (const a of actions) {
      if (a.t === "session") {
        sessionId = a.id;
        await show({ item: working(a.id) });
      } else if (a.t === "block") await show({ block: a.id });
      else if (a.t === "paste") {
        // Every paste is its own image: unique bytes, so the body names which ones rode along.
        const data = new DataTransfer();
        data.items.add(new File([`img-${++images}`], "paste", { type: "image/png" }));
        await act(() => void area().dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true })));
        await flush();
      } else {
        net.reply = (c) => (c.url.endsWith("/submit") && !a.ok ? Response.json({ error: "omp did not take the message" }, { status: 502 }) : Response.json({ ok: true }));
        await act(() => {
          area().value = a.text;
          area().dispatchEvent(new Event("input", { bubbles: true }));
        });
        await flush();
        if (a.followUp) await act(() => void area().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true })));
        else await act(() => sendButton().click());
        await flush();
        outcomes.push({ sessionId, ok: a.ok });
      }
    }
  } finally {
    await act(() => render(null, root));
    root.remove();
  }
  const submits = net.calls.filter((c) => /^\/api\/blocks\/[^/]+\/submit$/.test(c.url));
  // Every send reached the server: the property below is about real sends, not skipped ones.
  expect(submits).toHaveLength(outcomes.length);
  return submits.map((c, i) => ({ url: c.url, ...outcomes[i], body: c.body as Sent["body"] }));
}

function fail(message: string): never {
  throw new Error(message);
}

// 657ecfc, 3de7a50, 17b47d3: a prompt send reuses the id of the last send of its kind (steer or
// follow-up) only when that send failed and the prompt is unchanged (text, the same pasted images,
// block, omp session); anything else, including a steer sent in between, gets a never-seen id.
test("a resend id is reused exactly for an unchanged retry of the same kind's failed send", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(actionArb, { minLength: 1, maxLength: 12 }), async (actions) => {
      const sent = await drive(actions);
      const seen = new Set<unknown>();
      const last = new Map<boolean, { prompt: string; id: unknown; ok: boolean }>();
      for (const s of sent) {
        const followUp = s.body.followUp === true;
        const prompt = JSON.stringify([s.url, s.sessionId, s.body.text, (s.body.images ?? []).map((i) => i.data)]);
        const id = s.body.id;
        expect(typeof id).toBe("string");
        const prev = last.get(followUp);
        if (prev && !prev.ok && prev.prompt === prompt) expect(id).toBe(prev.id);
        else expect(seen.has(id)).toBe(false);
        seen.add(id);
        last.set(followUp, { prompt, id, ok: s.ok });
      }
    }),
    { numRuns: 200 },
  );
});
