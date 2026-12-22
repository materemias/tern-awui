import { afterAll, afterEach, beforeEach, expect, jest, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { Item } from "./api";
import { FakeEventSource, Net, item, live, settle, sleep, specDom, state } from "./fakes";

GlobalRegistrator.register({ url: "http://localhost/" });
const restoreDom = specDom();
afterAll(async () => {
  restoreDom();
  await GlobalRegistrator.unregister();
});
// Preact and DOMPurify must bind to the DOM installed above, not the environment before it.
const { render } = await import("preact");
const { act } = await import("preact/test-utils");
const { Session, SubagentScreen } = await import("./session");
const { origins, useRoute } = await import("./hooks");

const net = new Net();
const originalSource = globalThis.EventSource;
const originalMatch = globalThis.matchMedia;
/** Whether the screen counts as the wide desktop layout; the phone's unless a test says so. */
let wide = false;
let root: HTMLElement;
let confirmed = true;
const alerts: string[] = [];
beforeEach(() => {
  root = document.createElement("div");
  document.body.append(root);
  origins.clear();
  FakeEventSource.all = [];
  // Only the EventSource surface the stream hook uses is needed in this browser double.
  globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
  net.install();
  alerts.length = 0;
  confirmed = true;
  window.confirm = () => confirmed;
  window.alert = (message) => alerts.push(String(message));
  history.replaceState(null, "", "#/b/5");
  wide = false;
  globalThis.matchMedia = ((query: string) => ({ ...originalMatch(query), matches: query === "(min-width: 1000px)" ? wide : originalMatch(query).matches, addEventListener() {}, removeEventListener() {} })) as typeof matchMedia;
});
afterEach(() => {
  render(null, root);
  root.remove();
  net.restore();
  globalThis.EventSource = originalSource;
  globalThis.matchMedia = originalMatch;
});

const click = async (selector: string) => {
  const el = root.querySelector<HTMLElement>(selector);
  if (!el) throw new Error(`missing ${selector}`);
  await act(async () => {
    el.click();
    await settle();
  });
};
async function emit(type: string, data: unknown) {
  await act(() => FakeEventSource.last.emit(type, data));
}
async function open(row?: Item) {
  await act(() => render(<Session block="5" />, root));
  if (row) await emit("state", state([row]));
}

test("session header, transcript, live text and queued steer/follow-up marks", async () => {
  await open(item({ tag: "APP", branch: "fix", status: "working", since: Date.now() - 20_000 }));
  expect(FakeEventSource.last.url).toBe("/api/stream?block=5&view=chat");
  expect(root.querySelector(".session-title .title")!.textContent).toBe("Fix login");
  expect(root.querySelector(".branch")!.textContent).toContain("fix");
  expect(root.querySelector(".row-meta")!.textContent).toContain("offline");
  await act(() => FakeEventSource.last.open());
  expect(root.querySelector(".row-meta")!.textContent).not.toContain("offline");
  await emit("chat", { entries: [{ role: "assistant", text: "Earlier answer", ts: 1 }] });
  await emit("live", { text: "**Writing now**", done: false });
  await emit("queued", [{ text: "steer this", followUp: false }, { text: "next turn", followUp: true }]);
  expect(root.querySelector(".live strong")!.textContent).toBe("Writing now");
  expect([...root.querySelectorAll(".queued-mark")].map((e) => e.textContent)).toEqual(["↳", "→"]);
  expect([...root.querySelectorAll(".queued")].map((e) => e.getAttribute("title"))).toEqual(["Steers the running turn", "Sent once the running turn ends"]);
  // Without the turn's report (older extension) it counts from the status change.
  expect(root.querySelector(".working-row")!.textContent).toMatch(/^2\d\.\ds·Working…$/);
  await emit("run", { since: Date.now() - 125_000, intent: "Running full suite" });
  expect(root.querySelector(".working-time")!.textContent).toMatch(/^2m 0\ds$/);
  expect(root.querySelector(".working-intent")!.textContent).toBe("Running full suite");
  await emit("run", { since: Date.now() - 3_000, intent: "" });
  expect(root.querySelector(".working-intent")!.textContent).toBe("Working…");
  await emit("live", { text: "Writing now", done: true });
  expect(root.querySelector(".live")).not.toBeNull();
  await emit("chat", { entries: [{ role: "assistant", text: "Writing now", ts: 2 }] });
  expect(root.querySelector(".live")).toBeNull();
  expect(root.querySelectorAll(".msg.assistant").length).toBe(1);
});

test("the working row shows the newest todo list's progress, and a tap leads to that list", async () => {
  const list = (ts: number, ...phases: [string, string][][]) => ({
    role: "tools",
    calls: [{ name: "todo", intent: "Planning" }],
    images: [],
    todo: phases.map((tasks, i) => ({ name: `Phase ${i}`, tasks: tasks.map(([content, status]) => ({ content, status })) })),
    ts,
  });
  const chip = () => root.querySelector<HTMLElement>(".working-todo");
  await open(item({ status: "working" }));
  await emit("chat", { entries: [{ role: "assistant", text: "No plan yet", ts: 1 }] });
  expect(chip()).toBeNull();
  const old = list(2, [["Old step", "in_progress"]]);
  const newest = list(3, [["Done one", "completed"], ["Later", "pending"]], [["Now this", "in_progress"], ["Last", "pending"]]);
  await emit("chat", { entries: [old, newest] });
  expect(chip()!.textContent).toBe("1/4·Now this");
  expect(root.querySelector(".working-intent")!.textContent).toBe("Working…");

  // Folded by hand, the newest list opens again, and the chat glides to it.
  const target = root.querySelector<HTMLElement>(".todo[data-newest]")!;
  await click(".todo[data-newest]");
  expect(target.querySelector(".todo-task")).toBeNull();
  const scroll = root.querySelector<HTMLElement>(".scroll")!;
  Object.defineProperties(scroll, { scrollHeight: { configurable: true, value: 2000 }, clientHeight: { configurable: true, value: 400 } });
  target.getBoundingClientRect = () => ({ top: 300 }) as DOMRect;
  const glides: ScrollToOptions[] = [];
  scroll.scrollTo = ((options: ScrollToOptions) => void glides.push(options)) as typeof scroll.scrollTo;
  await click(".working-todo");
  expect(glides).toEqual([{ top: 292, behavior: "smooth" }]);
  expect(target.querySelectorAll(".todo-task").length).toBe(4);
  expect(root.querySelectorAll(".todo")[0].querySelector(".todo-task")).toBeNull();

  // Without a task in progress the next pending one shows; once all are done, the chip goes.
  await emit("chat", { entries: [list(4, [["Done one", "completed"], ["Next", "pending"]])] });
  expect(chip()!.textContent).toBe("1/2·Next");
  await emit("chat", { entries: [list(5, [["Done one", "completed"], ["Done two", "completed"]])] });
  expect(chip()).toBeNull();
});

test("unknown block loads, then reports it disappeared", async () => {
  await open();
  expect(root.querySelector(".row-title")!.textContent).toBe("5");
  expect(root.querySelector(".empty")!.textContent).toBe("Loading…");
  await emit("state", state([]));
  expect(root.textContent).toContain("This block is gone.");
});

test("a note has no composer and shows loading, markdown, plain text, clipping and missing states", async () => {
  await open(item({ agent: null, live: null, status: null, doc: "/w/.local/state/tern/notes/note.md" }));
  expect(root.querySelector("textarea")).toBeNull();
  expect(root.querySelector(".row-meta")!.textContent).toContain("note");
  expect(root.querySelector(".empty")!.textContent).toBe("Loading…");
  await emit("doc", { text: "# Notes", markdown: true, missing: false, clipped: true });
  expect(root.querySelector(".doc h1")!.textContent).toBe("Notes");
  expect(root.textContent).toContain("Showing the first 512 KB.");
  await emit("doc", { text: "literal <tag>", markdown: false, missing: false, clipped: false });
  expect(root.querySelector("pre.term")!.textContent).toBe("literal <tag>");
  expect(root.querySelector("pre.term tag")).toBeNull();
  expect(root.textContent).not.toContain("Showing the first");
  await emit("doc", { text: "", markdown: false, missing: true, clipped: false });
  expect(root.querySelector(".empty")!.textContent).toBe("The file is gone.");
});

/** Lets the highlighter's lazy import resolve and its result render. */
const highlighted = () => act(() => new Promise<void>((r) => setTimeout(r, 50)));

test("an opened file is colored by its extension, as are fences in an opened markdown file", async () => {
  await open(item({ agent: null, live: null, status: null, doc: "/w/src/app.ts" }));
  await emit("doc", { text: "const a = 1; // <x>", markdown: false, missing: false, clipped: false });
  await highlighted();
  expect(root.querySelector("pre.term .hljs-keyword")!.textContent).toBe("const");
  expect(root.querySelector("pre.term .hljs-comment")!.textContent).toBe("// <x>");
  expect(root.querySelector("pre.term")!.textContent).toBe("const a = 1; // <x>");
  // An unknown extension stays plain.
  await emit("state", state([item({ agent: null, live: null, status: null, doc: "/w/notes.xyz" })]));
  await emit("doc", { text: "const b", markdown: false, missing: false, clipped: false });
  await highlighted();
  expect(root.querySelector("pre.term")!.textContent).toBe("const b");
  expect(root.querySelector("pre.term span")).toBeNull();
  await emit("doc", { text: "```py\ndef f(): pass\n```\n\n```nolang\ndef g\n```", markdown: true, missing: false, clipped: false });
  await highlighted();
  const [py, unknown] = root.querySelectorAll(".doc pre code");
  expect(py.querySelector(".hljs-keyword")!.textContent).toBe("def");
  expect(unknown.querySelector("span")).toBeNull();
});

test("shell screen supports plain and sanitized colored capture", async () => {
  await open(item({ agent: null, live: null, status: null }));
  await emit("screen", { text: "prompt $", html: false });
  expect(root.querySelector("pre.term")!.textContent).toBe("prompt $");
  expect(root.querySelector(".row-meta")!.textContent).toContain("shell");
  await emit("screen", { text: '<pre><span style="color:red">red</span><a href="/bad">no link</a><script>alert(1)</script></pre>', html: true });
  expect(root.querySelector(".term span")!.getAttribute("style")).toBe("color:red");
  expect(root.querySelector(".term a, .term script")).toBeNull();
});

test("Raw switches the stream, and its banner returns to chat", async () => {
  await open(item());
  const initial = FakeEventSource.last;
  await click('[aria-label="Keys"]');
  const raw = [...root.querySelectorAll<HTMLButtonElement>(".keys button")].find((b) => b.textContent === "Raw")!;
  await act(() => raw.click());
  expect(initial.readyState).toBe(FakeEventSource.CLOSED);
  expect(FakeEventSource.last.url).toBe("/api/stream?block=5&view=screen");
  expect(root.querySelector(".raw-note")!.textContent).toContain("back to chat");
  await emit("screen", { text: "raw capture", html: false });
  expect(root.querySelector(".term")!.textContent).toBe("raw capture");
  await click(".raw-note");
  expect(FakeEventSource.last.url).toBe("/api/stream?block=5&view=chat");
});

/** The ⋯ menu's rows, opening it first. */
async function menuRows() {
  if (!root.querySelector(".session-menu")) await click('[aria-label="More actions"]');
  return [...root.querySelectorAll<HTMLElement>('.session-menu [role="menuitem"]')];
}
/** Opens the ⋯ menu and picks the row reading `label`. */
async function pick(label: string) {
  const row = (await menuRows()).find((r) => r.textContent === label);
  if (!row) throw new Error(`no menu row ${label}`);
  await act(async () => {
    row.click();
    await settle();
  });
}

test("the header holds back, the title, ⋯ and Close; the menu closes on a tap outside or Escape", async () => {
  await open(item({ status: "working" }));
  const bar = root.querySelector(".session-bar")!;
  expect([...bar.children].map((c) => c.className)).toEqual(["back", "session-title", "session-more", "icon-btn danger"]);
  const more = root.querySelector<HTMLElement>('[aria-label="More actions"]')!;
  expect(more.getAttribute("aria-expanded")).toBe("false");
  expect((await menuRows()).map((r) => r.textContent)).toEqual(["Park", "Show on desktop"]);
  expect(more.getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement?.textContent).toBe("Park");
  await act(() => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown" })));
  expect(document.activeElement?.textContent).toBe("Show on desktop");
  await act(() => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown" })));
  expect(document.activeElement?.textContent).toBe("Park");
  await act(() => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
  expect(root.querySelector(".session-menu")).toBeNull();
  expect(document.activeElement).toBe(more);
  await menuRows();
  await click(".menu-scrim");
  expect(root.querySelector(".session-menu")).toBeNull();
  expect(net.to("/api/blocks/5/park")).toEqual([]);
  expect(net.to("/api/blocks/5/focus")).toEqual([]);
});

test("Show on desktop posts the pane action; cancel close does nothing and failed close reports the reason", async () => {
  await open(item({ status: "working", tag: "APP" }));
  await pick("Show on desktop");
  expect(net.to("/api/blocks/5/focus")).toEqual([{}]);
  expect(root.querySelector(".session-menu")).toBeNull();
  confirmed = false;
  await click('[aria-label="Close this block"]');
  expect(net.to("/api/blocks/5/close")).toEqual([]);
  const prompts: string[] = [];
  window.confirm = (message) => { prompts.push(String(message)); return true; };
  net.reply = () => Response.json({ error: "pane is busy" }, { status: 409 });
  await click('[aria-label="Close this block"]');
  expect(prompts[0]).toContain("APP: Fix login");
  expect(prompts[0]).toContain("running turn stops");
  expect(alerts).toEqual(["Close failed: pane is busy"]);
  expect(location.hash).toBe("#/b/5");
});

test("closing a waiting block warns and returns to the list on success", async () => {
  await open(item({ status: "blocked" }));
  const prompts: string[] = [];
  window.confirm = (message) => { prompts.push(String(message)); return true; };
  await click('[aria-label="Close this block"]');
  expect(prompts[0]).toContain("waiting on you");
  expect(net.to("/api/blocks/5/close")).toEqual([{}]);
  expect(location.hash).toBe("#/");
});

test("Park asks nothing and returns to the list; a parked pane offers Unpark instead of Show on desktop and stays", async () => {
  const prompts: string[] = [];
  window.confirm = (message) => { prompts.push(String(message)); return true; };
  await open(item({ status: "working" }));
  await pick("Park");
  expect(prompts).toEqual([]);
  expect(net.to("/api/blocks/5/park")).toEqual([{}]);
  expect(location.hash).toBe("#/");
  history.replaceState(null, "", "#/b/5");
  await emit("state", state([item({ status: "working", parked: true })]));
  expect(root.querySelector(".row-meta")!.textContent).toContain("parked");
  expect((await menuRows()).map((r) => r.textContent)).toEqual(["Unpark"]);
  await pick("Unpark");
  expect(net.to("/api/blocks/5/unpark")).toEqual([{}]);
  expect(location.hash).toBe("#/b/5");
});

test("on the wide desktop layout Park and Show on desktop are buttons beside Close, with no ⋯", async () => {
  wide = true;
  await open(item({ status: "idle" }));
  expect(root.querySelector('[aria-label="More actions"]')).toBeNull();
  await click('[aria-label="Show on desktop"]');
  expect(net.to("/api/blocks/5/focus")).toEqual([{}]);
  expect(root.querySelector('[aria-label="Park"]')).not.toBeNull();
});

test("a failed Park says why and stays", async () => {
  await open(item({ status: "idle" }));
  net.reply = () => Response.json({ error: "no such pane" }, { status: 404 });
  await pick("Park");
  expect(alerts).toEqual(["Park failed: no such pane"]);
  expect(location.hash).toBe("#/b/5");
});

test("an opened file offers Park only on a Tern that keeps it listed; a page only Unpark once parked", async () => {
  await open(item({ agent: null, live: null, status: null, doc: "/w/README.md" }));
  expect((await menuRows()).map((r) => r.textContent)).toEqual(["Park", "Show on desktop"]);
  await emit("state", state([item({ agent: null, live: null, status: null, doc: "/w/README.md" })], { parkFiles: false }));
  expect((await menuRows()).map((r) => r.textContent)).toEqual(["Show on desktop"]);
  await open(item({ agent: null, live: null, status: null, page: "https://example.com/" }));
  expect((await menuRows()).map((r) => r.textContent)).toEqual(["Show on desktop"]);
  await open(item({ agent: null, live: null, status: null, page: "https://example.com/", parked: true }));
  expect((await menuRows()).map((r) => r.textContent)).toEqual(["Unpark"]);
});

test("a delayed close reply does not leave a different session opened in the meantime", async () => {
  await open(item());
  const pending = Promise.withResolvers<Response>();
  net.reply = () => pending.promise;
  await click('[aria-label="Close this block"]');
  expect(net.to("/api/blocks/5/close")).toEqual([{}]);
  history.replaceState(null, "", "#/b/6");
  await act(() => render(<Session key="6" block="6" />, root));
  await emit("state", state([item({ block: "6", title: "Second session" })]));
  await act(async () => { pending.resolve(Response.json({ ok: true })); await settle(); });
  expect(location.hash).toBe("#/b/6");
  expect(root.querySelector(".session-title .title")?.textContent).toBe("Second session");
  expect(alerts).toEqual([]);
});

test("back leaves the session and the jobs strip links its running subagents", async () => {
  await open(item({ live: live({ jobs: [{ id: "j1", type: "task", agent: "Fixer", label: "fixing", since: Date.now() }] }) }));
  expect(root.querySelector("a.job")!.getAttribute("href")).toBe("#/b/5/sub/Fixer");
  await click("a.back");
  expect(location.hash).toBe("#/");
});

test("scrolling away preserves position when a transcript update arrives", async () => {
  await open(item());
  await emit("chat", { entries: [] });
  const scroll = root.querySelector<HTMLElement>(".scroll")!;
  Object.defineProperties(scroll, { scrollHeight: { configurable: true, value: 1000 }, clientHeight: { configurable: true, value: 200 } });
  scroll.scrollTop = 100;
  await act(() => void scroll.dispatchEvent(new Event("scroll")));
  await emit("chat", { entries: [{ role: "assistant", text: "do not jump", ts: 1 }] });
  expect(scroll.scrollTop).toBe(100);
  scroll.scrollTop = 790;
  await act(() => void scroll.dispatchEvent(new Event("scroll")));
  await emit("chat", { entries: [{ role: "assistant", text: "keep bottom pinned", ts: 2 }] });
  expect(scroll.scrollTop).toBe(1000);
});

test("Jump to latest shows only away from the end, marks output that arrived meanwhile, and glides back down", async () => {
  const prompt = (id: string, ts: number) => ({ role: "user", id, text: id, images: [], ts });
  await open(item({ status: "working" }));
  await emit("chat", { entries: [prompt("u1", 1), prompt("u2", 2)] });
  const scroll = root.querySelector<HTMLElement>(".scroll")!;
  Object.defineProperties(scroll, { scrollHeight: { configurable: true, value: 2000 }, clientHeight: { configurable: true, value: 400 } });
  const glides: ScrollToOptions[] = [];
  scroll.scrollTo = ((options: ScrollToOptions) => void glides.push(options)) as typeof scroll.scrollTo;
  const scrollTo = (top: number) => {
    scroll.scrollTop = top;
    return act(() => void scroll.dispatchEvent(new Event("scroll")));
  };
  const jump = () => root.querySelector<HTMLElement>(".jump-latest");
  await scrollTo(1600);
  expect(jump()).toBeNull();
  expect(root.querySelector(".jump-prev")).toBeNull();
  await scrollTo(1000);
  expect(root.querySelectorAll(".jump-latest").length).toBe(1);
  expect(root.querySelectorAll(".jump-prev").length).toBe(1);
  expect(jump()!.getAttribute("aria-label")).toBe("Jump to latest");
  expect(root.querySelector(".jump-dot")).toBeNull();
  // A reconnect's same snapshot brings nothing new.
  await emit("chat", { entries: [prompt("u1", 1), prompt("u2", 2)] });
  expect(root.querySelector(".jump-dot")).toBeNull();

  await emit("chat", { entries: [prompt("u1", 1), prompt("u2", 2), { role: "assistant", text: "new below", ts: 3 }] });
  expect(root.querySelector(".jump-dot")).not.toBeNull();
  expect(jump()!.getAttribute("aria-label")).toBe("Jump to latest, new output below");

  // ↑ steps back to the previous prompt.
  const [u1, u2] = root.querySelectorAll<HTMLElement>(".msg.user");
  u1.getBoundingClientRect = () => ({ top: 200 - 1000 }) as DOMRect;
  u2.getBoundingClientRect = () => ({ top: 900 - 1000 }) as DOMRect;
  await click(".jump-prev");
  expect(glides).toEqual([{ top: 892, behavior: "smooth" }]);

  // A tap glides to the end; arriving there hides the button and clears its dot.
  await click(".jump-latest");
  expect(glides.at(-1)).toEqual({ top: 1600, behavior: "smooth" });
  await scrollTo(1600);
  expect(jump()).toBeNull();
  await scrollTo(1000);
  expect(root.querySelector(".jump-dot")).toBeNull();
});

test("an idle session's last turn counts as over though omp never ended it", async () => {
  await open(item({ status: "idle" }));
  const tools = { role: "tools", calls: [{ name: "read", intent: "Reading" }], images: [], todo: null, ts: 2 };
  await emit("chat", { entries: [{ role: "user", id: "u1", text: "look", images: [], ts: 1 }, tools, { role: "assistant", text: "Stopped.", ts: 3 }] });
  expect(root.querySelector(".turn-work-sum")!.textContent).toBe("Worked 0s · 1 tool");
});

test("an approval omp doesn't take within 10 s says so and unlocks the card", async () => {
  // Run the card's 10 s wait at once; shorter timers keep their delay.
  const realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number) => realTimeout(fn, ms === 10_000 ? 0 : ms)) as typeof setTimeout;
  try {
    await open(item({ status: "blocked" }));
    await emit("chat", { entries: [] });
    await emit("approval", { id: "c1", tool: "bash", reason: "", args: [{ key: "command", value: "ls" }] });
    await click(".approval-allow");
    expect(net.to("/api/blocks/5/approve")).toEqual([{ id: "c1", allow: true }]);
    await act(() => sleep(20));
    expect(root.querySelector(".approval .err")!.textContent).toBe("omp hasn't taken the answer: check the Tern pane.");
    expect(root.querySelector<HTMLButtonElement>(".approval-allow")!.disabled).toBe(false);
  } finally {
    globalThis.setTimeout = realTimeout;
  }
});

test("Deny with a reason sends it trimmed; once omp's dialog closes, a line above the composer confirms it", async () => {
  await open(item({ status: "blocked" }));
  await emit("chat", { entries: [] });
  await emit("approval", { id: "c2", tool: "edit", reason: "", args: [{ key: "path", value: "a.ts" }] });
  expect(root.querySelector(".approval-why-text")).toBeNull();
  await click(".approval-why");
  const box = root.querySelector<HTMLTextAreaElement>(".approval-why-text")!;
  await act(() => {
    box.value = "  use staging  ";
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(root.querySelector(".approval-deny")!.textContent).toBe("Deny, send reason");
  await click(".approval-deny");
  expect(net.to("/api/blocks/5/approve")).toEqual([{ id: "c2", allow: false, reason: "use staging" }]);
  // Not confirmed until omp closes its dialog.
  expect(root.querySelector(".answered")).toBeNull();
  await emit("approval", null);
  expect(root.querySelector(".answered")!.textContent).toBe("✕ Denied: edit · reason sent");
});

test("the confirmation shows when omp closes its dialog before the reply comes, and never for the next call", async () => {
  await open(item({ status: "blocked" }));
  await emit("chat", { entries: [] });
  await emit("approval", { id: "c5", tool: "edit", reason: "", args: [{ key: "path", value: "a.ts" }] });
  const reply = Promise.withResolvers<Response>();
  net.reply = () => reply.promise;
  await click(".approval-deny");
  // The deny landed and omp moved on to the next call before the server replied.
  await emit("approval", null);
  expect(root.querySelector(".answered")).toBeNull();
  await act(async () => {
    reply.resolve(Response.json({ ok: true }));
    await settle();
  });
  expect(root.querySelector(".answered")!.textContent).toBe("✕ Denied: edit");
  // A failed answer confirms nothing, though its call's dialog closes later.
  await emit("approval", { id: "c6", tool: "bash", reason: "", args: [{ key: "command", value: "ls" }] });
  net.reply = () => Response.json({ error: "omp did not answer" }, { status: 502 });
  await click(".approval-allow");
  await emit("approval", { id: "c7", tool: "write", reason: "", args: [{ key: "path", value: "b.ts" }] });
  expect(root.querySelector(".answered")!.textContent).toBe("✕ Denied: edit");
});

test("a deny whose reason didn't reach omp keeps the reason above the composer until dismissed", async () => {
  await open(item({ status: "blocked" }));
  await emit("chat", { entries: [] });
  await emit("approval", { id: "c3", tool: "bash", reason: "", args: [{ key: "command", value: "ls" }] });
  net.reply = () => Response.json({ error: "Denied, but the reason didn't reach omp (editor busy): send it as a message.", denied: true }, { status: 502 });
  await click(".approval-why");
  const box = root.querySelector<HTMLTextAreaElement>(".approval-why-text")!;
  await act(() => {
    box.value = "not on prod";
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(".approval-deny");
  expect(root.querySelector(".answered.err .answered-reason")!.textContent).toBe("not on prod");
  await emit("approval", null);
  expect(root.querySelector(".answered.err")).not.toBeNull();
  await click(".answered-close");
  expect(root.querySelector(".answered")).toBeNull();
});

test("Jump to latest stays off the raw screen", async () => {
  await open(item({ status: "idle" }));
  await emit("chat", { entries: [] });
  const scroll = root.querySelector<HTMLElement>(".scroll")!;
  Object.defineProperties(scroll, { scrollHeight: { configurable: true, value: 2000 }, clientHeight: { configurable: true, value: 400 } });
  scroll.scrollTop = 0;
  await act(() => void scroll.dispatchEvent(new Event("scroll")));
  expect(root.querySelector(".jump-latest")).not.toBeNull();
  await click('[aria-label="Keys"]');
  const raw = [...root.querySelectorAll<HTMLButtonElement>(".keys button")].find((b) => b.textContent === "Raw")!;
  await act(() => raw.click());
  expect(root.querySelector(".jump-latest")).toBeNull();
  expect(root.querySelector(".jump-prev")).toBeNull();
});

test("omp's welcome mark heads the chat, with the first turn right below it", async () => {
  await open(item({ status: "idle" }));
  await emit("chat", { entries: [] });
  expect(root.querySelector(".welcome")!.textContent).toBe("omp");
  expect(root.querySelector(".welcome .omp-foot")).not.toBeNull();
  await emit("chat", { entries: [{ role: "user", id: "u1", text: "hi", images: [], ts: 1 }] });
  const welcome = root.querySelector(".welcome")!;
  const first = root.querySelector(".msg.user")!;
  expect(first.textContent).toContain("hi");
  expect(welcome.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test("subagent list and read-only transcript subscribe to their distinct streams", async () => {
  await act(() => render(<SubagentScreen route={{ view: "subagents", block: "5" }} />, root));
  expect(FakeEventSource.last.url).toBe("/api/stream?block=5&view=subagents");
  await emit("state", state([item()]));
  await emit("subagents", [{ name: "Fixer", started: 1, lastActivity: 2, running: false, summary: "fixed", messages: 2 }]);
  expect(root.querySelector('a[href="#/b/5/sub/Fixer"]')!.textContent).toContain("fixed");
  history.replaceState(null, "", "#/b/5/sub/Fixer");
  await act(() => render(<SubagentScreen route={{ view: "subagent", block: "5", name: "Fixer" }} />, root));
  expect(FakeEventSource.last.url).toBe("/api/stream?block=5&view=chat&sub=Fixer");
  await emit("chat", { entries: [{ role: "user", id: "u1", text: "fix this", images: [], ts: 1 }] });
  expect(root.querySelector(".user-text p")!.textContent).toBe("fix this");
  expect(root.querySelector("textarea, .user-acts")).toBeNull();
  await click("a.back");
  // No list-to-chat navigation happened: a deep link returns to its parent session.
  expect(location.hash).toBe("#/b/5");
});

test("a child opened from the subagent list returns there through real hash navigation", async () => {
  function RoutedSubagent() {
    const route = useRoute();
    return route.view === "subagent" || route.view === "subagents" ? <SubagentScreen route={route} /> : <div>Outside subagents</div>;
  }
  async function follow(selector: string) {
    const { promise, resolve } = Promise.withResolvers<void>();
    addEventListener("hashchange", () => resolve(), { once: true });
    await click(selector);
    await act(() => promise);
  }
  history.replaceState(null, "", "#/b/5/sub");
  await act(() => render(<RoutedSubagent />, root));
  await emit("state", state([item()]));
  await emit("subagents", [{ name: "Fixer", started: 1, lastActivity: 2, running: false, summary: "fixed", messages: 2 }]);
  await follow('a[href="#/b/5/sub/Fixer"]');
  expect(location.hash).toBe("#/b/5/sub/Fixer");
  expect(origins.get("#/b/5/sub/Fixer")).toBe("#/b/5/sub");
  expect(FakeEventSource.last.url).toBe("/api/stream?block=5&view=chat&sub=Fixer");
  await follow("a.back");
  expect(location.hash).toBe("#/b/5/sub");
  expect(FakeEventSource.last.url).toBe("/api/stream?block=5&view=subagents");
});

test("stretches: the pane's open ones show; once the pane stops reporting them they close, but local taps stay", async () => {
  await open(item());
  const reply = { role: "assistant", text: "A {{b|b long}} c.", block: "9.0", ts: 1 };
  await emit("chat", { entries: [reply] });
  const closes = () => root.querySelectorAll("a[href^='#stretch/close/']").length;
  await emit("stretch", { off: false, open: { "9.0": ["b"] } });
  expect(closes()).toBe(1);
  // Reconnected after omp restarted without stretch.ts: the server's snapshot is null.
  await emit("stretch", null);
  expect(closes()).toBe(0);
  // With no pane state, a tap opens it on this page only.
  await click("a[href='#stretch/open/0']");
  expect(closes()).toBe(1);
  await emit("stretch", null);
  expect(closes()).toBe(1);
  expect(net.calls.filter((c) => c.url.endsWith("/stretch"))).toEqual([]);
});

const { useCallOnly } = await import("./voice");

test("call-only: a call with no audio after 30 s is given up, and Close hands the phone back to the lock screen", async () => {
  history.replaceState(null, "", "/?callonly=1#/b/5");
  let closes = 0;
  window.TernAwuiAndroid = { callState() {}, setSpeaker() {}, isSpeaker: () => false, unlock() {}, close: () => void closes++ };
  jest.useFakeTimers();
  try {
    await act(() => render(<CallOnlyHost />, root));
    await emit("state", state([item()]));
    await emit("voice", { phase: "connecting", user: "", assistant: "", ended: false, error: "", attempt: "a1" });
    expect(root.querySelector(".call-only-close")).toBeNull();
    await act(() => void jest.advanceTimersByTime(30_000));
    expect(root.querySelector(".call-only .error")!.textContent).toBe("The call didn't connect within 30 seconds");
    await emit("voice", { phase: "connecting", user: "", assistant: "", ended: true, error: "", attempt: "a1" });
    await click(".call-only-close");
    expect(closes).toBe(1);
  } finally {
    jest.useRealTimers();
    delete window.TernAwuiAndroid;
    history.replaceState(null, "", "/#/b/5");
  }
});
function CallOnlyHost() {
  const block = useCallOnly();
  return <Session block="5" callOnly={block !== null} />;
}

test("call-only: given up before omp reported voice, a later report doesn't start the answered call", async () => {
  history.replaceState(null, "", "/?callonly=1&call=c1#/b/5");
  window.TernAwuiAndroid = { callState() {}, setSpeaker() {}, isSpeaker: () => false };
  jest.useFakeTimers();
  try {
    await act(() => render(<CallOnlyHost />, root));
    await emit("state", state([item()]));
    // An older Call app: no Open session or Close to offer.
    expect(root.querySelector(".call-only-open")).toBeNull();
    await act(() => void jest.advanceTimersByTime(30_000));
    expect(location.search).toBe("?callonly=1");
    await emit("draft", { live: true, text: "" });
    await emit("state", state([item({ live: live({ caps: { voice: true } as NonNullable<Item["live"]>["caps"] }) })]));
    expect(root.querySelector(".call-only .error")!.textContent).toBe("The call didn't connect within 30 seconds");
    expect(root.querySelector(".call-only-close")).toBeNull();
  } finally {
    jest.useRealTimers();
    delete window.TernAwuiAndroid;
    history.replaceState(null, "", "/#/b/5");
  }
});

test("answered over the lock screen: only the call shows until the phone unlocks, then the same screen opens in full", async () => {
  history.replaceState(null, "", "/?callonly=1#/b/5");
  // A browser has no lock screen: the parameter changes nothing there.
  await act(() => render(<CallOnlyHost />, root));
  expect(root.querySelector(".call-only")).toBeNull();
  expect(root.querySelector(".composer")).not.toBeNull();
  await act(() => render(null, root));

  let unlocks = 0;
  window.TernAwuiAndroid = {
    callState() {},
    setSpeaker() {},
    isSpeaker: () => false,
    unlock: () => {
      unlocks++;
      window.ternAwuiUnlocked?.();
    },
    close() {},
  };
  try {
    await act(() => render(<CallOnlyHost />, root));
    await emit("state", state([item()]));
    await emit("voice", { phase: "listening", user: "Halló?", assistant: "The deploy is down.", ended: false, error: "", attempt: "a1" });
    expect(root.querySelector(".session-title .title")!.textContent).toBe("Fix login");
    expect(root.querySelector(".voice .voice-user")!.textContent).toContain("Halló?");
    expect(root.querySelector(".voice-end")).not.toBeNull();
    expect(root.querySelector(".composer")).toBeNull();
    expect(root.querySelector(".back")).toBeNull();
    expect(root.querySelectorAll("a[href]")).toHaveLength(0);
    const streams = FakeEventSource.all.length;

    await click(".call-only-open");
    expect(unlocks).toBe(1);
    expect(root.querySelector(".call-only")).toBeNull();
    expect(root.querySelector(".composer")).not.toBeNull();
    expect(root.querySelector(".voice .voice-user")!.textContent).toContain("Halló?");
    expect(location.search).toBe("");
    expect(location.hash).toBe("#/b/5");
    // The same session screen: its stream, and the call it owns, go on.
    expect(FakeEventSource.all).toHaveLength(streams);
    // The full session follows its chat to the end again: what grows its bottom keeps the reader there.
    const scroll = root.querySelector<HTMLElement>(".scroll")!;
    Object.defineProperties(scroll, { scrollHeight: { configurable: true, value: 2000 }, clientHeight: { configurable: true, value: 400 } });
    scroll.scrollTop = 0;
    await act(async () => {
      scroll.append(document.createElement("div"));
      await settle();
    });
    expect(scroll.scrollTop).toBe(2000);
    // The Call app leaving call-only again after the call is harmless.
    await act(() => window.ternAwuiUnlocked?.());
    expect(root.querySelector(".composer")).not.toBeNull();
  } finally {
    delete window.TernAwuiAndroid;
    history.replaceState(null, "", "/#/b/5");
  }
});
