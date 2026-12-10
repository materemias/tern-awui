import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import fc from "fast-check";
import ternMobile from "./tern-mobile";
import { bridgeFixture } from "./bridge-fixture";

type Handler = (...args: unknown[]) => unknown;
type Model = { provider: string; id: string; name: string; reasoning: boolean; contextWindow: number; input: string[]; cost: { input: number; output: number } };
const MODEL: Model = { provider: "openai", id: "reasoner", reasoning: true, name: "Reasoner", contextWindow: 100000, input: ["text", "image"], cost: { input: 2, output: 8 } };
/** How long and how many of the phone's prompt ids the extension remembers. */
const TAKEN_MS = 10 * 60_000;
const TAKEN_MAX = 100;

const ENV = ["TERN_PANE", "TERN_AWUI_BRIDGE", "TERN_AWUI_TOKEN_FILE", "TERN_AWUI_CONFIG"] as const;
const originalEnv = Object.fromEntries(ENV.map((key) => [key, process.env[key]]));
let now: number;
beforeEach(() => {
  now = 2_000_000_000_000;
  setSystemTime(now);
});
afterEach(() => {
  setSystemTime();
  for (const key of ENV) {
    const value = originalEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** The extension in a stub omp, connected to a fake server bridge; `sends` counts the prompts omp ran. */
async function connected() {
  const bridge = bridgeFixture();
  process.env.TERN_PANE = "test-pane";
  process.env.TERN_AWUI_BRIDGE = bridge.url;
  process.env.TERN_AWUI_TOKEN_FILE = bridge.tokenFile;
  delete process.env.TERN_AWUI_CONFIG;
  const handlers = new Map<string, Handler>();
  const state = { text: "", model: MODEL as Model | undefined, sends: 0 };
  const provider = { getSuggestions: async () => null, applyCompletion: () => ({ lines: [""] }) };
  const ctx = {
    hasUI: true,
    agent: { kind: "main" },
    ui: {
      getEditorText: () => state.text,
      setEditorText(text: string) {
        state.text = text;
      },
      addAutocompleteProvider(factory: (p: typeof provider) => typeof provider) {
        factory(provider);
      },
    },
    get model() {
      return state.model;
    },
    isIdle: () => true,
    abort() {},
    hasPendingMessages: () => false,
    getContextUsage: () => undefined,
    getAsyncJobSnapshot: () => ({ running: [] }),
    sessionManager: { getSessionId: () => "session-123", getLeafId: () => "entry-1" },
    modelRegistry: { find: () => MODEL, getAvailable: () => [MODEL] },
    setInterval() {},
    runEphemeralTurn: async () => ({ replyText: "" }),
  };
  const pi = {
    on(event: string, handler: Handler) {
      handlers.set(event, handler);
    },
    registerCommand() {},
    registerTool() {},
    typebox: { Type: { Object: (properties: Record<string, unknown>) => ({ type: "object", properties }), String: (o: object = {}) => ({ type: "string", ...o }) } },
    setModel: async () => true,
    getThinkingLevel: () => "medium",
    setThinkingLevel() {},
    getServiceTiers: () => ({}),
    setServiceTier() {},
    sendUserMessage() {
      state.sends++;
    },
  };
  // Event names determine handler argument types in omp; the stub stores them uniformly.
  ternMobile(pi as unknown as Parameters<typeof ternMobile>[0]);
  handlers.get("session_start")?.({}, ctx);
  await bridge.inbox.next((m) => m.t === "state");
  const send = (id: string) => bridge.request({ t: "send", text: "look", images: [], followUp: true, id }) as Promise<{ error?: string }>;
  return {
    state,
    send,
    close() {
      handlers.get("session_shutdown")?.({}, ctx);
      bridge.close();
    },
  };
}

type Op = { t: "send"; id: string } | { t: "flood"; n: number } | { t: "wait"; ms: number } | { t: "model"; on: boolean };
const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 5, arbitrary: fc.record({ t: fc.constant("send" as const), id: fc.constantFrom("a", "b", "c") }) },
  // Fresh ids around the memory's size, so a remembered id is pushed out or just stays.
  { weight: 1, arbitrary: fc.record({ t: fc.constant("flood" as const), n: fc.constantFrom(1, TAKEN_MAX - 2, TAKEN_MAX - 1, TAKEN_MAX) }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant("wait" as const), ms: fc.constantFrom(1, 60_000, TAKEN_MS - 1, TAKEN_MS) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("model" as const), on: fc.boolean() }) },
);

// 657ecfc: a phone prompt id omp took runs again only once it is 10 minutes old or 100 other ids
// were taken since; until then a resend succeeds without reaching omp, even with no model selected.
test("a resent prompt id reaches omp once while the extension remembers it", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 12 }), async (ops) => {
      now = 2_000_000_000_000;
      setSystemTime(now);
      const ext = await connected();
      // The ids omp took, in order: the model the extension's memory must match.
      const taken: { id: string; at: number }[] = [];
      const remembered = (id: string) => {
        const last = taken.findLastIndex((t) => t.id === id);
        return last >= 0 && now - taken[last].at < TAKEN_MS && new Set(taken.slice(last + 1).map((t) => t.id)).size < TAKEN_MAX;
      };
      let fresh = 0;
      try {
        for (const op of ops) {
          if (op.t === "wait") {
            now += op.ms;
            setSystemTime(now);
          } else if (op.t === "model") ext.state.model = op.on ? MODEL : undefined;
          else {
            const ids = op.t === "send" ? [op.id] : Array.from({ length: op.n }, () => `fresh-${++fresh}`);
            const expected = ids.map((id) => {
              if (remembered(id)) return { ran: false, error: undefined };
              if (!ext.state.model) return { ran: false, error: "no model selected" };
              taken.push({ id, at: now });
              return { ran: true, error: undefined };
            });
            const before = ext.state.sends;
            const replies = await Promise.all(ids.map((id) => ext.send(id)));
            expect(replies.map((r) => r.error)).toEqual(expected.map((e) => e.error));
            expect(ext.state.sends - before).toBe(expected.filter((e) => e.ran).length);
          }
        }
      } finally {
        ext.close();
      }
    }),
    { numRuns: 60 },
  );
});
