import { expect, test } from "bun:test";
import fc from "fast-check";
import { DemoServer, type Clock } from "./demo-backend";

/** A clock the test moves by hand: timers run in time order as `advance` passes them. */
class ManualClock implements Clock {
  private t = 1_800_000_000_000;
  private timers: { at: number; seq: number; fn: () => void }[] = [];
  private seq = 0;
  now() {
    return this.t;
  }
  after(ms: number, fn: () => void) {
    const timer = { at: this.t + ms, seq: this.seq++, fn };
    this.timers.push(timer);
    return () => void (this.timers = this.timers.filter((x) => x !== timer));
  }
  advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      const next = this.timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
      if (!next) break;
      this.timers = this.timers.filter((x) => x !== next);
      this.t = next.at;
      next.fn();
    }
    this.t = end;
  }
}

// 12 waits on its open ask; 14's ask was answered long ago; 22 has none.
const BLOCKS = ["12", "14", "22"] as const;
const image = fc.record({ data: fc.constantFrom("AAAA", "iVBORw0K"), mimeType: fc.constantFrom("image/png", "image/jpeg") });
const step = fc.oneof(
  {
    arbitrary: fc.record({
      t: fc.constant("submit" as const),
      block: fc.constantFrom(...BLOCKS),
      text: fc.oneof(fc.constantFrom("", "  ", "never mind", "use web-push", "/restart"), fc.string({ maxLength: 12 })),
      images: fc.array(image, { maxLength: 2 }),
      followUp: fc.boolean(),
    }),
    weight: 4,
  },
  { arbitrary: fc.record({ t: fc.constant("answer" as const), pick: fc.constantFrom("web-push", "hand-rolled", "skip") }), weight: 1 },
  { arbitrary: fc.record({ t: fc.constant("wait" as const), ms: fc.constantFrom(0, 1000, 60_000) }), weight: 1 },
);

// 764a8ac: a prompt sent while omp waits on an open ask must be refused and leave the chat as it was.
test("over any sequence of prompts, answers and waits, a prompt is taken exactly when no ask is open", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 10 }), async (steps) => {
      const clock = new ManualClock();
      const server = new DemoServer(clock);
      // What each session's open chat stream last delivered.
      const chats = new Map<string, unknown>();
      const queued = new Map<string, unknown>();
      for (const block of BLOCKS)
        server.connect({
          block,
          view: "chat",
          sub: null,
          send: (event, data) => {
            if (event === "chat") chats.set(block, data);
            if (event === "queued") queued.set(block, data);
          },
        });
      const post = (path: string, body: unknown) => server.fetch(new URL(path, "http://demo.test"), { method: "POST", body: JSON.stringify(body) });
      let open = true;
      for (const st of steps) {
        if (st.t === "wait") clock.advance(st.ms);
        else if (st.t === "answer") {
          const r = await post("/api/blocks/12/answer", { id: "ask-12", values: { push: st.pick }, other: {} });
          expect({ step: st, status: r.status }).toEqual({ step: st, status: open ? 200 : 409 });
          open = false;
        } else {
          const before = { chat: chats.get(st.block), queued: queued.get(st.block) };
          const r = await post(`/api/blocks/${st.block}/submit`, { text: st.text, images: st.images, followUp: st.followUp });
          const empty = !st.text.trim() && !st.images.length;
          const asked = st.block === "12" && open;
          expect({ step: st, status: r.status }).toEqual({ step: st, status: empty ? 400 : asked ? 409 : 200 });
          if (empty || asked) expect({ chat: chats.get(st.block), queued: queued.get(st.block) }).toEqual(before);
          if (!empty && asked) expect(await r.json()).toEqual({ error: "Answer the question first" });
        }
      }
    }),
    { numRuns: 200 },
  );
});
