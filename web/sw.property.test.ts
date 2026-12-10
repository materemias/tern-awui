import { afterAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import fc from "fast-check";
import { FakeEventSource, item, Net, settle, state } from "./fakes";

const SOURCE = await Bun.file(new URL("./sw.js", import.meta.url)).text();
GlobalRegistrator.register({ url: "http://localhost/" });
afterAll(() => GlobalRegistrator.unregister());
// Preact must bind its DOM environment after happy-dom registration, as in hooks.test.tsx.
const { createElement, render } = await import("preact");
const { act } = await import("preact/test-utils");
const { useStream } = await import("./hooks");

function StreamHost() {
  useStream(null, "chat");
  return null;
}

function replace(target: object, key: PropertyKey, value: unknown): () => void {
  const old = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, writable: true, value });
  return () => {
    if (old) Object.defineProperty(target, key, old);
    else Reflect.deleteProperty(target, key);
  };
}

const operation = fc.record({
  kind: fc.constantFrom("push", "seen", "display"),
  block: fc.integer({ min: 1, max: 4 }).map(String),
  unseen: fc.constantFrom("done" as const, "blocked" as const),
});
type Notice = { tag: string; close: () => void };
type Pending = { block: string; display: () => void; done: Promise<unknown> };

// 627f1e7: seen notifications stayed displayed, especially when push display completed after the seen snapshot.
test("push and seen interleavings leave exactly the sessions unread since their last push", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(operation, { minLength: 1, maxLength: 24 }), async (operations) => {
      const unread = new Map<string, "done" | "blocked">();
      const expected = new Set<string>();
      const displayed = new Map<string, Notice>();
      const pending: Pending[] = [];
      const net = new Net();
      const root = document.createElement("div");
      document.body.append(root);
      const previousSources = FakeEventSource.all;
      FakeEventSource.all = [];
      const undo = [
        replace(globalThis, "EventSource", FakeEventSource),
        replace(document, "visibilityState", "visible"),
      ];
      const snapshot = () => state(
        ["1", "2", "3", "4"].map((block) => item({ block, unseen: unread.get(block) ?? null })),
        { badge: unread.size },
      );
      const browser = Object.assign(new EventTarget(), {
        getRegistration: async () => ({ getNotifications: async () => [...displayed.values()] }),
      });
      undo.push(replace(navigator, "serviceWorker", browser));
      net.install();
      net.reply = () => Response.json(snapshot());

      // The same worker entry point as sw.test.ts, connected to the page's actual useStream.
      const listeners: Record<string, (event: Record<string, unknown>) => void> = {};
      let displayGate = Promise.resolve();
      new Function("self", SOURCE)({
        navigator: {},
        addEventListener: (type: string, listener: (event: Record<string, unknown>) => void) => { listeners[type] = listener; },
        registration: {
          showNotification: async (_title: string, options: { tag: string }) => {
            await displayGate;
            const notice: Notice = {
              tag: options.tag,
              close: () => {
                // A notification handle cannot close a newer replacement with the same tag.
                if (displayed.get(notice.tag) === notice) displayed.delete(notice.tag);
              },
            };
            displayed.set(notice.tag, notice);
          },
        },
        clients: {
          matchAll: async () => [{
            postMessage: (data: unknown) => browser.dispatchEvent(new MessageEvent("message", { data })),
          }],
        },
      });

      async function publish() {
        await act(async () => {
          const source = FakeEventSource.last;
          if (source.readyState === FakeEventSource.CONNECTING) source.open();
          source.emit("state", snapshot());
          await settle();
        });
      }
      async function deliver(index: number) {
        const [push] = pending.splice(index, 1);
        if (!push) throw new Error("missing pending push");
        if (unread.has(push.block)) expected.add(`b${push.block}`);
        else expected.delete(`b${push.block}`);
        await act(async () => {
          push.display();
          await push.done;
          await settle();
        });
        // A server snapshot follows a connection, not each display: without the worker's
        // reconciliation message there is no later SSE event to rescue a late notification.
        if (FakeEventSource.last.readyState === FakeEventSource.CONNECTING) await publish();
      }
      const check = () => expect([...displayed.keys()].sort()).toEqual([...expected].sort());

      try {
        await act(() => render(createElement(StreamHost, null), root));
        await publish();
        for (const op of operations) {
          if (op.kind === "push") {
            unread.set(op.block, op.unseen);
            const gate = Promise.withResolvers<void>();
            displayGate = gate.promise;
            let done: Promise<unknown> | undefined;
            listeners.push({
              data: { json: () => ({ block: op.block, title: "Session updated", badge: unread.size }) },
              waitUntil: (promise: Promise<unknown>) => { done = promise; },
            });
            if (!done) throw new Error("push did not register its lifetime");
            pending.push({ block: op.block, display: () => gate.resolve(), done });
            await publish();
          } else if (op.kind === "seen") {
            unread.delete(op.block);
            expected.delete(`b${op.block}`);
            await publish();
          } else if (pending.length) {
            await deliver((Number(op.block) - 1) % pending.length);
          }
          check();
        }
        while (pending.length) {
          await deliver(0);
          check();
        }
        expect([...displayed.keys()].sort()).toEqual([...unread.keys()].map((block) => `b${block}`).sort());
      } finally {
        await act(() => render(null, root));
        // Resolve outstanding browser work even when a shrunk counterexample fails midway.
        for (const push of pending) push.display();
        await Promise.all(pending.map((push) => push.done));
        root.remove();
        net.restore();
        for (const restore of undo.reverse()) restore();
        FakeEventSource.all = previousSources;
      }
    }),
    { seed: 627_017, numRuns: 50 },
  );
});
