import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { Item } from "./api";
import { fakeClock, FakeEventSource, item, live, Net, settle, state } from "./fakes";

GlobalRegistrator.register({ url: "http://localhost/" });
afterAll(() => GlobalRegistrator.unregister());
// Preact and the component must bind to the registered browser globals, not Bun's initial globals.
const { render } = await import("preact");
const { act } = await import("preact/test-utils");
const { Home, railGlyph } = await import("./home");
const { usePush } = await import("./push");
const { GuideHost, OPTIONAL_WAIT_MS } = await import("./guide");
const { useRoute } = await import("./hooks");
/** Home as the app renders it: the bell runs on the real push hook. */
function HomeHost(props: Omit<Parameters<typeof Home>[0], "push">) {
  return <Home push={usePush()} {...props} />;
}
/** The guide as the app hosts it, over Home; a phone's session screen is a bare composer. */
function GuideApp({ wide }: { wide: boolean }) {
  const route = useRoute();
  return (
    <>
      {!wide && route.view === "session" ? <form class="composer" /> : <HomeHost wide={wide} />}
      <GuideHost route={route} wide={wide} rail={false} />
    </>
  );
}

const net = new Net();
let root: HTMLElement;
let confirmed: boolean;
let prompts: string[];
let alerts: string[];
const restore: (() => void)[] = [];
function property(target: object, key: string, value: unknown) {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, writable: true, value });
  restore.push(() => { if (descriptor) Object.defineProperty(target, key, descriptor); else Reflect.deleteProperty(target, key); });
}
beforeEach(() => {
  root = document.createElement("div");
  document.body.append(root);
  localStorage.clear();
  history.replaceState(null, "", "/");
  confirmed = true;
  prompts = [];
  alerts = [];
  net.install();
  FakeEventSource.all = [];
  property(globalThis, "EventSource", FakeEventSource);
  property(globalThis, "confirm", (message: string) => { prompts.push(message); return confirmed; });
  property(globalThis, "alert", (message: string) => alerts.push(message));
});
afterEach(() => {
  render(null, root);
  root.remove();
  net.restore();
  for (const undo of restore.splice(0).reverse()) undo();
});
async function mount(items?: Item[], selected: string | null = null, wide = true) {
  await act(() => render(<HomeHost wide={wide} selected={selected} />, root));
  if (items) await act(() => { FakeEventSource.last.open(); FakeEventSource.last.emit("state", state(items)); });
  await act(() => settle());
}
async function click(el: Element | null | undefined) {
  if (!el) throw new Error("nothing to click");
  await act(async () => { (el as HTMLElement).click(); await settle(); });
}
async function input(selector: string, value: string) {
  await act(() => {
    const el = root.querySelector<HTMLInputElement>(selector)!;
    el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function row(block: string) { return root.querySelector<HTMLAnchorElement>(`.row[href="#/b/${block}"]`); }
function pushBrowser(permission: NotificationPermission = "default") {
  const subscription = {
    options: { applicationServerKey: new Uint8Array([1, 2, 3]).buffer },
    toJSON: () => ({ endpoint: "https://push.invalid/device" }),
    unsubscribe: async () => true,
  };
  let subscribed = false;
  property(window, "PushManager", class {});
  property(globalThis, "Notification", { permission, requestPermission: async () => "granted" });
  property(navigator, "serviceWorker", Object.assign(new EventTarget(), { ready: Promise.resolve({ pushManager: {
    getSubscription: async () => subscribed ? subscription : null,
    subscribe: async () => { subscribed = true; return subscription; },
  } }) }));
}

describe("Home", () => {
  test("connects to the list stream, renders counts and updates connectivity", async () => {
    await mount();
    expect(root.textContent).toContain("Connecting…");
    expect(FakeEventSource.last.url).toBe("/api/stream");
    expect(root.querySelector(".net.off")).not.toBeNull();
    await act(() => {
      FakeEventSource.last.open();
      FakeEventSource.last.emit("state", state([item()], { counts: { blocked: 2, working: 3, idle: 4 } }));
    });
    expect(root.querySelector(".net.on")).not.toBeNull();
    expect([...root.querySelectorAll(".counts > span")].map((c) => [c.textContent, c.getAttribute("title")])).toEqual([["2", "2 blocked"], ["3", "3 working"], ["4", "4 idle"]]);
    expect(row("5")?.querySelector(".pi")?.textContent).toBe("π");
    await act(() => FakeEventSource.last.fail());
    expect(root.querySelector(".net.off")).not.toBeNull();
  });

  test("persists collapse state, shows active counts and temporarily opens filter matches", async () => {
    localStorage.setItem("tern-mobile:collapsed-projects", '["app"]');
    await mount([item({ status: "working" }), item({ block: "6", status: "blocked" })]);
    expect(root.querySelector("section.shut .group-hot")?.textContent).toBe("2 active");
    expect(row("5")).toBeNull();
    await input(".search input", "login");
    expect(root.querySelector("section.shut")).toBeNull();
    expect(row("5")).not.toBeNull();
    expect(localStorage.getItem("tern-mobile:collapsed-projects")).toBe('["app"]');
    await input(".search input", "");
    expect(row("5")).toBeNull();
    await click(root.querySelector("h2"));
    expect(row("5")).not.toBeNull();
    expect(localStorage.getItem("tern-mobile:collapsed-projects")).toBe("[]");
    await click(root.querySelector("h2"));
    expect(localStorage.getItem("tern-mobile:collapsed-projects")).toBe('["app"]');
    await act(() => render(null, root));
    await mount([item()]);
    expect(root.querySelector("section.shut")).not.toBeNull();
  });

  test("hide-old persists, exempts active, unseen, selected and timeless rows, and filtering restores old matches", async () => {
    const since = Date.now() - 2 * 86400000;
    await mount([
      item({ block: "old", title: "Ancient entry", since }),
      item({ block: "working", status: "working", since }),
      item({ block: "blocked", status: "blocked", since }),
      item({ block: "unseen", unseen: "done", since }),
      item({ block: "selected", since }),
      item({ block: "shell", agent: null, live: null, status: null, since: 0 }),
      item({ block: "recent", since: Date.now() }),
    ], "selected");
    expect(root.querySelectorAll(".row").length).toBe(7);
    await click(root.querySelector(".dock .hide-old"));
    expect(row("old")).toBeNull();
    expect(root.querySelectorAll(".row").length).toBe(6);
    expect(row("selected")?.classList.contains("selected")).toBe(true);
    expect(root.querySelector(".dock .hide-old .dock-label")?.textContent).toBe("1 old hidden");
    expect(localStorage.getItem("tern-mobile:hide-old")).toBe("on");
    await input(".search input", "Ancient entry");
    expect(root.querySelectorAll(".row").length).toBe(1);
    expect(row("old")).not.toBeNull();
    await input(".search input", "");
    await click(root.querySelector(".dock .hide-old"));
    expect(row("old")).not.toBeNull();
    expect(localStorage.getItem("tern-mobile:hide-old")).toBe("off");
    await act(() => render(null, root));
    localStorage.setItem("tern-mobile:hide-old", "on");
    await mount([item({ since })]);
    expect(root.querySelector(".row")).toBeNull();
  });

  test("unseen states color icon rows, iconless shells get dots, and jobs and mismatches remain visible", async () => {
    await mount([
      item({ block: "glyph", icon: "★", tag: "review", unseen: "done", live: live({ mismatch: "older", jobs: [
        { id: "a", type: "task", label: "Review", agent: "review", since: 0 },
        { id: "b", type: "eval", label: "Check", agent: "check", since: 0 },
        { id: "c", type: "bash", label: "Build", agent: "", since: 0 },
      ] }) }),
      item({ block: "pi", unseen: "blocked", status: "blocked", live: live({ mismatch: "newer" }) }),
      item({ block: "plain", unseen: "done", agent: null, live: null, status: null }),
      item({ block: "hot", status: "working" }),
    ]);
    expect(row("glyph")?.classList.contains("unseen-done")).toBe(true);
    expect(row("glyph")?.querySelector(".nf")?.textContent).toBe("★");
    expect(row("glyph")?.querySelector(".tag")?.textContent).toBe("review");
    expect(row("glyph")?.querySelector(".new-dot")).toBeNull();
    expect(row("glyph")?.querySelector(".row-jobs")?.textContent).toBe("2 subagents · 1 background job");
    expect(row("glyph")?.querySelector(".ext-mark")?.getAttribute("title")).toContain("an older");
    expect(row("pi")?.classList.contains("unseen-blocked")).toBe(true);
    expect(row("pi")?.querySelector(".nf.pi")?.textContent).toBe("π");
    expect(row("pi")?.querySelector(".age-blocked")).not.toBeNull();
    expect(row("pi")?.querySelector(".ext-mark")?.getAttribute("title")).toContain("a newer");
    expect(row("plain")?.querySelector(".new-dot.new-done")?.getAttribute("title")).toBe("New since you last looked");
    expect(row("plain")?.querySelector(".nf")).toBeNull();
    expect(row("plain")?.querySelector(".age")?.textContent).toBe("");
    expect(row("hot")?.querySelector(".age-hot")).not.toBeNull();
    expect(root.querySelector(".ext-chip")?.getAttribute("title")).toStartWith("2 sessions run");
    await act(() => FakeEventSource.last.emit("state", state([item({ live: live({ mismatch: "older" }) })])));
    expect(root.querySelector(".ext-chip")?.getAttribute("title")).toStartWith("1 session runs");
  });

  test("project creation starts without asking, disables while pending, navigates on success and reports server errors", async () => {
    await mount([item()]);
    const add = root.querySelector("h2 button")!;
    const pending = Promise.withResolvers<Response>();
    net.reply = () => pending.promise;
    await click(add);
    expect(prompts).toEqual([]);
    expect((add as HTMLButtonElement).disabled).toBe(true);
    expect(net.calls.at(-1)).toEqual({ url: "/api/new", method: "POST", body: { cwd: "/w/app" }, headers: { "content-type": "application/json", "x-tern-mobile": "1" } });
    await act(async () => { pending.resolve(Response.json({ block: "new" })); await settle(); });
    expect(location.hash).toBe("#/b/new");
    expect((add as HTMLButtonElement).disabled).toBe(false);
    net.reply = () => Response.json({ error: "Could not start omp" }, { status: 500 });
    await click(add);
    expect(alerts).toEqual(["Could not start omp"]);
    net.reply = () => new Response("not json", { status: 502 });
    await click(add);
    expect((add as HTMLButtonElement).disabled).toBe(false);
    expect(alerts.length).toBe(1);
  });

  test("a failed new-session request reports the error and re-enables creation", async () => {
    await mount([item()]);
    const add = root.querySelector<HTMLButtonElement>("h2 button")!;
    net.reply = () => Promise.reject(new TypeError("Failed to fetch"));
    await click(add);
    expect(add.disabled).toBe(false);
    expect(alerts).toEqual(["TypeError: Failed to fetch"]);
    expect(location.hash).toBe("");
    net.reply = () => Response.json({ block: "6" });
    await click(add);
    expect(net.to("/api/new")).toEqual([{ cwd: "/w/app" }, { cwd: "/w/app" }]);
    expect(location.hash).toBe("#/b/6");
  });

  test("new-project sheet loads and filters folders, marks open folders and creates without confirmation", async () => {
    const pending = Promise.withResolvers<Response>();
    net.reply = (c) => c.url === "/api/projects" ? pending.promise : Response.json({ block: "picked" });
    await mount([item({ cwd: "/home/u/code/app" })]);
    await click(root.querySelector('[aria-label="New omp in a project"]'));
    expect(root.querySelector(".sheet-head")?.textContent).toContain("loading");
    await act(async () => { pending.resolve(Response.json({ projects: ["/home/u/code/app", "/home/u/code/other"], home: "/home/u" })); await settle(); });
    expect(root.querySelector(".sheet-head")?.textContent).toContain("2 projects");
    expect(root.querySelector(".sheet-row .c-working")?.textContent).toBe("open · ");
    expect(root.querySelector(".sheet-row")?.textContent).toContain("~/code");
    await click(root.querySelector(".sheet-head"));
    expect(root.querySelector(".sheet")).not.toBeNull();
    await input(".sheet-filter", "other code");
    expect(root.querySelectorAll(".sheet-row").length).toBe(1);
    await click(root.querySelector(".sheet-row"));
    expect(root.querySelector(".sheet")).toBeNull();
    expect(net.to("/api/new")).toEqual([{ cwd: "/home/u/code/other" }]);
    expect(prompts).toEqual([]);
    expect(location.hash).toBe("#/b/picked");
  });

  test("project-list failures and missing fields leave an empty closable sheet", async () => {
    await mount([]);
    net.reply = () => Promise.reject(new Error("offline"));
    await click(root.querySelector('[aria-label="New omp in a project"]'));
    await act(() => settle());
    expect(root.querySelector(".sheet-head")?.textContent).toContain("0 projects");
    await click(root.querySelector(".sheet-backdrop"));
    expect(root.querySelector(".sheet")).toBeNull();
    net.reply = () => Response.json({});
    await click(root.querySelector('[aria-label="New omp in a project"]'));
    await act(() => settle());
    expect(root.querySelector(".sheet-head")?.textContent).toContain("0 projects");
  });

  test("Closed tab lists closed sessions, resumes on tap, dismisses with × and is remembered", async () => {
    const closed = [
      { agent: "omp", id: "a", icon: null, tag: "FIX", title: "Fix the build", cwd: "/home/u/code/app", prompt: "run it", recap: "Build is green again.", at: Date.now() - 2 * 3600_000 },
      { agent: "omp", id: "b", icon: null, tag: null, title: "", cwd: "/home/u/code/other", prompt: "check the logs", recap: "", at: Date.now() - 86400_000 },
    ];
    net.reply = (c) =>
      c.url === "/api/closed" ? Response.json({ sessions: closed, home: "/home/u" })
      : c.url === "/api/projects" ? Response.json({ projects: [], home: "/home/u" })
      : c.url === "/api/closed/resume" ? Response.json({ block: "resumed" })
      : Response.json({ ok: true });
    await mount([]);
    await click(root.querySelector('[aria-label="New omp in a project"]'));
    expect(net.calls.some((c) => c.url === "/api/closed")).toBe(false);
    await click([...root.querySelectorAll('[role="tab"]')].find((t) => t.textContent === "Closed"));
    await act(() => settle());
    expect(root.querySelector(".sheet-head")?.textContent).toContain("2 closed");
    const rows = root.querySelectorAll(".closed-row");
    expect(rows[0].textContent).toContain("FIXFix the build");
    expect(rows[0].textContent).toContain("Build is green again.");
    expect(rows[0].querySelector(".wname-project")?.textContent).toBe("app");
    expect(rows[0].querySelector(".age")?.textContent).toBe("2h");
    // An untitled session goes by its prompt, under omp's π.
    expect(rows[1].querySelector(".wname-title")?.textContent).toBe("check the logs");
    expect(rows[1].querySelector(".nf.pi")).not.toBeNull();
    await input(".sheet-filter", "green");
    expect(root.querySelectorAll(".closed-row").length).toBe(1);
    await input(".sheet-filter", "");
    await click(root.querySelectorAll('.closed-row [aria-label="Dismiss"]')[1]);
    expect(net.to("/api/closed/dismiss")).toEqual([{ id: "b" }]);
    expect(root.querySelectorAll(".closed-row").length).toBe(1);
    await click(root.querySelector(".closed-main"));
    expect(root.querySelector(".sheet")).toBeNull();
    expect(net.to("/api/closed/resume")).toEqual([{ id: "a", agent: "omp" }]);
    expect(prompts).toEqual([]);
    expect(location.hash).toBe("#/b/resumed");
    // The sheet opens on the tab last used.
    await click(root.querySelector('[aria-label="New omp in a project"]'));
    expect(root.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("Closed");
  });

  test("parked panes leave the list for the Parked tab unless they need you; a tap there unparks and opens one; a failure says so", async () => {
    net.reply = (c) => (c.url === "/api/blocks/7/unpark" ? Response.json({ error: "Tern didn't unpark it" }, { status: 502 }) : Response.json({ ok: true, projects: [] }));
    await mount([
      item({ block: "5", title: "Visible" }),
      item({ block: "6", title: "Put away", parked: true }),
      item({ block: "7", title: "Stuck", parked: true }),
      item({ block: "8", title: "Asks you", parked: true, status: "blocked" }),
    ]);
    const list = root.querySelector(".list")!;
    expect(list.textContent).toContain("Visible");
    expect(list.textContent).not.toContain("Put away");
    // Waiting on you, it stays on the list, marked as parked.
    expect(list.querySelector('a[href="#/b/8"] .parked-mark')).not.toBeNull();
    expect(list.querySelector('a[href="#/b/5"] .parked-mark')).toBeNull();
    await click(root.querySelector('[aria-label="New omp in a project"]'));
    await click([...root.querySelectorAll('[role="tab"]')].find((t) => t.textContent === "Parked"));
    expect(root.querySelector(".sheet-head")?.textContent).toContain("3 parked");
    await input(".sheet-filter", "put");
    const rows = root.querySelectorAll(".sheet-list .parked-row .closed-main");
    expect([...rows].map((r) => r.textContent)).toEqual([expect.stringContaining("Put away")]);
    await click(rows[0]);
    expect(net.to("/api/blocks/6/unpark")).toEqual([{}]);
    expect(location.hash).toBe("#/b/6");
    location.hash = "";
    await click(root.querySelector('[aria-label="New omp in a project"]'));
    expect(root.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("Parked");
    await click([...root.querySelectorAll(".sheet-list .parked-row .closed-main")].find((r) => r.textContent?.includes("Stuck")));
    expect(alerts).toEqual(["Unpark failed: Tern didn't unpark it"]);
    expect(location.hash).toBe("");
  });

  test("panes left from a closed Tern session sit apart in the Parked tab: a tap opens one here, × closes it after asking", async () => {
    confirmed = false;
    await mount([item({ block: "6", title: "Put away", project: "alpha", parked: true }), item({ block: "9", title: "Left behind", project: "beta", parked: true, stranded: true })]);
    await click(root.querySelector('[aria-label="New omp in a project"]'));
    await click([...root.querySelectorAll('[role="tab"]')].find((t) => t.textContent === "Parked"));
    // The count matches what Tern's own deck shows.
    expect(root.querySelector(".sheet-head")?.textContent).toContain("1 parked");
    const rows = [...root.querySelectorAll(".sheet-list .parked-row")];
    expect(rows.map((r) => r.querySelector(".wname-project")?.textContent)).toEqual(["alpha", "beta"]);
    expect(root.querySelector(".sheet-sec")?.textContent).toBe("From a closed Tern session");
    expect(rows[0].querySelector('[aria-label="Close"]')).toBeNull();
    await click(rows[1].querySelector('[aria-label="Close"]')!);
    expect(net.to("/api/blocks/9/close")).toEqual([]);
    expect(prompts.at(-1)).toContain("Left behind");
    confirmed = true;
    await click(rows[1].querySelector('[aria-label="Close"]')!);
    expect(net.to("/api/blocks/9/close")).toEqual([{}]);
    await click(rows[1].querySelector(".closed-main")!);
    expect(net.to("/api/blocks/9/unpark")).toEqual([]);
    expect(location.hash).toBe("#/b/9");
  });

  test("Closed tab says when it can't load and retries; a failed dismissal puts the row back; a resume the server doubts asks first", async () => {
    localStorage.setItem("tern-mobile:new-sheet-tab", "closed");
    let down = true;
    const session = { agent: "omp", id: "a", icon: null, tag: null, title: "Fix it", cwd: "/w/app", prompt: "", recap: "", at: Date.now() };
    net.reply = (c) => {
      const force = (c.body as { force?: boolean } | undefined)?.force;
      if (c.url === "/api/closed") return down ? Response.json({ error: "boom" }, { status: 500 }) : Response.json({ sessions: [session], home: "/w" });
      if (c.url === "/api/closed/dismiss") return Response.json({ error: "disk full" }, { status: 502 });
      if (c.url === "/api/closed/resume") return force ? Response.json({ block: "r" }) : Response.json({ error: "An omp in /w/app isn't connected.", confirm: true }, { status: 409 });
      return Response.json({});
    };
    await mount([]);
    await click(root.querySelector('[aria-label="New omp in a project"]'));
    await act(() => settle());
    // Opened on Closed: the folder list isn't fetched.
    expect(net.calls.some((c) => c.url === "/api/projects")).toBe(false);
    expect(root.querySelector(".sheet-list")?.textContent).toContain("Couldn't load closed sessions (boom)");
    expect(root.querySelector(".sheet-list")?.textContent).not.toContain("No closed sessions.");
    down = false;
    await click([...root.querySelectorAll('[role="tab"]')].find((t) => t.textContent === "Closed"));
    await act(() => settle());
    expect(root.querySelectorAll(".closed-row").length).toBe(1);
    await click(root.querySelector('.closed-row [aria-label="Dismiss"]'));
    await act(() => settle());
    expect(alerts).toEqual(["disk full"]);
    expect(root.querySelectorAll(".closed-row").length).toBe(1);
    await click(root.querySelector(".closed-main"));
    await act(() => settle());
    expect(prompts).toEqual(["An omp in /w/app isn't connected. Open it anyway?"]);
    expect(net.to("/api/closed/resume")).toEqual([{ id: "a", agent: "omp" }, { id: "a", agent: "omp", force: true }]);
    expect(location.hash).toBe("#/b/r");
  });

  test("typing in Closed searches on the server, which adds Claude Code and Codex sessions that resume in their tool", async () => {
    localStorage.setItem("tern-mobile:new-sheet-tab", "closed");
    const omp = { agent: "omp", id: "o", icon: null, tag: null, title: "Ask claude about the parser", cwd: "/w/app", prompt: "", recap: "", at: Date.now() };
    const claude = { agent: "claude", id: "c", icon: null, tag: null, title: "Parser walkthrough", cwd: "/w/lib", prompt: "now add tests", recap: "", at: Date.now() };
    net.reply = (c) =>
      c.url === "/api/closed" ? Response.json({ sessions: [omp], home: "/w" })
      : c.url === "/api/closed?q=claude%20parser" ? Response.json({ sessions: [claude], home: "/w" })
      : c.url === "/api/closed/dismiss" ? Response.json({ error: "disk full" }, { status: 502 })
      : c.url === "/api/closed/resume" ? Response.json({ block: "c1" })
      : Response.json({});
    await mount([]);
    await click(root.querySelector('[aria-label="New omp in a project"]'));
    await act(() => settle());
    const clock = fakeClock();
    restore.push(() => clock.restore());
    await input(".sheet-filter", "claude parser");
    // Until the server answers, the loaded rows filter, `claude` naming the tool as the server reads it: the omp row that mentions it stays out.
    expect(root.querySelector(".sheet-head")?.textContent).toContain("searching");
    expect(root.querySelectorAll(".closed-row").length).toBe(0);
    await act(async () => {
      await clock.advance(350);
      await settle();
    });
    expect(net.calls.filter((c) => c.url.startsWith("/api/closed?q=")).map((c) => c.url)).toEqual(["/api/closed?q=claude%20parser"]);
    expect(root.querySelector(".sheet-head")?.textContent).toContain("1 found");
    const row = () => root.querySelector(".closed-row");
    expect(row()?.querySelector(".nf.agent-claude")).not.toBeNull();
    expect(row()?.querySelector(".wname-project")?.textContent).toBe("lib");
    expect(row()?.querySelector(".nf.agent-claude")?.getAttribute("title")).toBe("Claude Code");
    // A failed dismissal puts the found row back in the search only, not in the loaded list.
    await click(row()?.querySelector('[aria-label="Dismiss"]') ?? null);
    await act(() => settle());
    expect(alerts).toEqual(["disk full"]);
    expect(root.querySelectorAll(".closed-row").length).toBe(1);
    await input(".sheet-filter", "");
    expect([...root.querySelectorAll(".closed-row .wname-title")].map((t) => t.textContent)).toEqual(["Ask claude about the parser"]);
    await input(".sheet-filter", "claude parser");
    await click(row()?.querySelector(".closed-main") ?? null);
    expect(net.to("/api/closed/resume")).toEqual([{ id: "c", agent: "claude" }]);
    expect(location.hash).toBe("#/b/c1");
  });

  test("bell renders off, pending and on states and submits subscriptions through its real hook", async () => {
    pushBrowser();
    const pending = Promise.withResolvers<Response>();
    net.reply = (c) => c.url === "/api/push/key" ? Response.json({ key: "AQID" }) : c.url === "/api/push/subscribe" ? pending.promise : Response.json({ ok: true });
    await mount([]);
    const off = root.querySelector<HTMLButtonElement>('[aria-label="Notifications off"]');
    expect(off?.querySelectorAll("path").length).toBe(2);
    await click(off);
    expect(root.querySelector<HTMLButtonElement>(".push-pending")?.disabled).toBe(true);
    await act(async () => { pending.resolve(Response.json({ ok: true })); await settle(); });
    expect(root.querySelector(".push-on.on circle")).not.toBeNull();
    expect(net.to("/api/push/subscribe")).toEqual([{ endpoint: "https://push.invalid/device" }]);
    await click(root.querySelector('[aria-label="Notifications on"]'));
    expect(root.querySelector(".push-off")).not.toBeNull();
    expect(net.to("/api/push/unsubscribe")).toEqual([{ endpoint: "https://push.invalid/device" }]);
  });

  test("denied bell explains browser settings without attempting to subscribe", async () => {
    pushBrowser("denied");
    await mount([]);
    await click(root.querySelector('[aria-label="Notifications blocked in site settings"]'));
    expect(alerts).toEqual(["Notifications are blocked: allow them in the site settings, then tap the bell again."]);
    expect(net.calls).toEqual([]);
  });

  test("phone back guard displays its exit hint", async () => {
    await mount([], null, false);
    history.replaceState(null, "", "/");
    await act(() => { window.dispatchEvent(new PopStateEvent("popstate")); });
    expect(root.querySelector(".toast")?.textContent).toBe("Press back again to exit");
  });

  test("the phone's back guard isn't pushed under the Waiting popup: back from a card must leave it", async () => {
    const entries = history.length;
    await act(() => render(<HomeHost wide={false} waitingOpen waitingCard="s1" />, root));
    await act(() => settle());
    expect(history.length).toBe(entries);
    expect(history.state?.guard).toBeUndefined();
  });

  async function mountGuide(items: Item[], wide = true) {
    await act(() => render(<GuideApp wide={wide} />, root));
    await act(() => { FakeEventSource.last.open(); FakeEventSource.last.emit("state", state(items)); });
    await act(() => settle());
  }
  const title = () => root.querySelector("#guide-title")?.textContent;
  const counter = () => root.querySelector(".guide-step")?.textContent?.replace(/\s/g, "");

  test("the guide's keys stay its own: Ctrl+\\ and Alt+→ don't reach the app behind it", async () => {
    await mountGuide([item()]);
    expect(root.querySelector(".guide-card")).not.toBeNull();
    const behind: string[] = [];
    const spy = (e: KeyboardEvent) => behind.push(e.key);
    document.addEventListener("keydown", spy);
    try {
      const press = (init: KeyboardEventInit) => act(() => void document.body.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init })));
      await press({ key: "\\", ctrlKey: true });
      await press({ key: "ArrowRight", altKey: true });
      await press({ key: "a" });
    } finally {
      document.removeEventListener("keydown", spy);
    }
    expect(behind).toEqual(["a"]);
    expect(root.querySelector(".guide-step")?.textContent).toStartWith("2 /");
  });

  test("the guide opens once per device; the dock's Guide button opens it again", async () => {
    await mountGuide([item()]);
    await click(root.querySelector(".guide-skip"));
    expect(root.querySelector(".guide")).toBeNull();
    render(null, root);
    await mountGuide([item()]);
    expect(root.querySelector(".guide")).toBeNull();
    await click(root.querySelector(".dock .guide-btn"));
    expect(title()).toBe("Your Tern sessions, in your pocket");
  });

  test("the dock's About button opens the About window; Back closes it, and × takes its history entry off", async () => {
    const back = spyOn(history, "back").mockImplementation(() => {});
    try {
      await mount([item()]);
      expect(root.querySelector(".about-sheet")).toBeNull();
      await click(root.querySelector(".dock .about-btn"));
      expect(root.querySelector(".about-sheet")).not.toBeNull();
      expect(net.calls.some((c) => c.url === "/api/companions")).toBe(true);
      expect(history.state).toEqual({ about: true });
      // A phone's Back leaves the sheet's entry: it closes, and the exit guard stays quiet.
      history.replaceState({ guard: true }, "");
      await act(() => { window.dispatchEvent(new PopStateEvent("popstate")); });
      expect(root.querySelector(".about-sheet")).toBeNull();
      expect(root.querySelector(".toast")).toBeNull();
      expect(back).toHaveBeenCalledTimes(0);
      await click(root.querySelector(".dock .about-btn"));
      await click(root.querySelector(".about-close"));
      expect(root.querySelector(".about-sheet")).toBeNull();
      expect(back).toHaveBeenCalledTimes(1);
    } finally {
      back.mockRestore();
    }
  });

  test("a newer release puts a dot on the dock's About, and About says what is out and how to update", async () => {
    await mount([item()]);
    expect(root.querySelector(".dock .about-btn .dock-dot")).toBeNull();
    const update = { version: "0.15.1", latest: "0.16.0", url: "https://github.com/materemias/tern-awui/releases/tag/v0.16.0" };
    await act(() => FakeEventSource.last.emit("state", state([item()], { update })));
    expect(root.querySelector(".dock .about-btn .dock-dot")).not.toBeNull();
    expect(root.querySelector(".dock .about-btn")?.getAttribute("title")).toContain("0.16.0 is out");
    await click(root.querySelector(".dock .about-btn"));
    expect(root.querySelector(".about-update")?.textContent).toContain("0.16.0 is out (this desktop runs 0.15.1)");
    expect(root.querySelector<HTMLAnchorElement>(".about-update a")?.href).toBe(update.url);
    expect(root.querySelector(".about-update code")?.textContent).toBe("cd /r && git pull --ff-only && bun install && bun install.ts");
    // Windows PowerShell 5.1 has no `&&`: each step runs only after the one before succeeded.
    const windows = { status: "ok" as const, path: "/x", target: "", repo: "C:\\code\\tern-awui", windows: true };
    await act(() => FakeEventSource.last.emit("state", state([item()], { update, extension: windows })));
    expect(root.querySelector(".about-update code")?.textContent).toBe("cd C:\\code\\tern-awui; if ($?) { git pull --ff-only; if ($?) { bun install; if ($?) { bun install.ts } } }");
    await act(() => FakeEventSource.last.emit("state", state([item()])));
    expect(root.querySelector(".dock .about-btn .dock-dot")).toBeNull();
    expect(root.querySelector(".about-update")).toBeNull();
  });

  test("on a phone, a session step opens a session; an optional step with nothing to show is skipped", async () => {
    const clock = fakeClock();
    restore.push(() => clock.restore());
    await mountGuide([item({ block: "5" }), item({ block: "7", status: "blocked" })], false);
    const next = () => click(root.querySelector(".guide-card .primary"));
    await next();
    await next();
    expect(title()).toBe("Everything at a glance");
    expect(counter()).toBe("3/11");
    // No Waiting strip and no bell here (no Sterna, no push support): both pass on, uncounted.
    await next();
    await act(() => clock.advance(OPTIONAL_WAIT_MS + 100));
    expect(title()).toBe("Start or resume a session");
    expect(counter()).toBe("4/10");
    await next();
    await act(() => clock.advance(OPTIONAL_WAIT_MS + 100));
    expect(title()).toBe("Keep the list short");
    expect(counter()).toBe("5/9");
    // The composer is a session's: the guide opens the red row's session.
    const moved = Promise.withResolvers<void>();
    addEventListener("hashchange", () => moved.resolve(), { once: true });
    await next();
    await act(() => moved.promise);
    expect(location.hash).toBe("#/b/7");
    expect(title()).toBe("Reply or steer");
    expect(root.querySelector(".composer")).not.toBeNull();
  });
});

describe("sidebar rail", () => {
  async function mountRail(items: Item[], selected: string | null = null, onRail = () => {}) {
    await act(() => render(<HomeHost wide rail onRail={onRail} selected={selected} />, root));
    await act(() => { FakeEventSource.last.open(); FakeEventSource.last.emit("state", state(items)); });
    await act(() => settle());
  }
  const railItem = (block: string) => root.querySelector<HTMLAnchorElement>(`.rail-item[href="#/b/${block}"]`);

  test("a session shows its own icon, else its tag, else two letters of its title", () => {
    expect(railGlyph(item({ icon: "\uf121", tag: "PR" }))).toEqual({ text: "\uf121", nf: true });
    expect(railGlyph(item({ tag: "REVIEW" }))).toEqual({ text: "REV", nf: false });
    expect(railGlyph(item({ title: "fix the login" }))).toEqual({ text: "FT", nf: false });
    expect(railGlyph(item({ title: "— deploy —" }))).toEqual({ text: "DE", nf: false });
    expect(railGlyph(item({ title: "" }))).toEqual({ text: "?", nf: false });
  });

  test("each session links to itself with its status, unseen mark, selection and full text as tooltip", async () => {
    await mountRail([item({ status: "blocked", unseen: "blocked" }), item({ block: "6", title: "Other", status: "working" })], "6");
    expect(railItem("5")?.className).toContain("st-blocked");
    expect(railItem("5")?.querySelector(".new-dot.new-blocked")).not.toBeNull();
    expect(railItem("5")?.title).toStartWith("Fix login\n");
    expect(railItem("6")?.className).toContain("selected");
    expect(railItem("5")?.className).not.toContain("selected");
    expect(row("5")).toBeNull();
  });

  test("a filter typed in the full list doesn't hide sessions on the rail", async () => {
    const items = [item(), item({ block: "6", title: "Other", agent: null, live: null })];
    await mount(items);
    await input(".search input", "login");
    expect(row("6")).toBeNull();
    await act(() => render(<HomeHost wide rail selected={null} />, root));
    expect(railItem("6")).not.toBeNull();
  });

  test("collapsed projects keep only their label with the active count; the label toggles them", async () => {
    localStorage.setItem("tern-mobile:collapsed-projects", '["app"]');
    await mountRail([item({ status: "working" })]);
    expect(railItem("5")).toBeNull();
    expect(root.querySelector(".rail-project .group-hot")?.textContent).toBe("1");
    await click(root.querySelector(".rail-project"));
    expect(railItem("5")).not.toBeNull();
    expect(localStorage.getItem("tern-mobile:collapsed-projects")).toBe("[]");
  });

  test("the toggle in either layout asks to switch", async () => {
    let toggles = 0;
    await mountRail([item()], null, () => toggles++);
    await click(root.querySelector('[aria-label="Expand the session list"]'));
    await act(() => render(<HomeHost wide onRail={() => toggles++} selected={null} />, root));
    await click(root.querySelector('[aria-label="Minimize the session list"]'));
    expect(toggles).toBe(2);
  });
});

describe("Tern session chips", () => {
  const sessions = [{ id: "4", name: "Default", shown: true }, { id: "77", name: "pi-durable", shown: false }];
  const items = () => [
    item({ block: "5", title: "Home tab", ternSession: "Default", status: "working" }),
    item({ block: "6", title: "Durable tab", ternSession: "pi-durable" }),
    item({ block: "7", title: "Parked asks", ternSession: null, parked: true, status: "blocked" }),
    item({ block: "8", title: "Parked quiet", ternSession: null, parked: true }),
  ];
  async function mountSessions(list = items(), ternSessions = sessions, wide = true) {
    await act(() => render(<HomeHost wide={wide} selected={null} />, root));
    await act(() => { FakeEventSource.last.open(); FakeEventSource.last.emit("state", state(list, { ternSessions, counts: { working: 1, blocked: 1 } })); });
    await act(() => settle());
  }
  const chips = () => [...root.querySelectorAll<HTMLButtonElement>(".tern-session")];
  const chip = (name: string) => chips().find((c) => c.textContent === name);
  const rows = () => [...root.querySelectorAll(".list .row")].map((r) => r.getAttribute("href"));

  test("one session: no chips, every row, launches name no session", async () => {
    await mountSessions(items(), [sessions[0]]);
    expect(root.querySelector(".tern-sessions")).toBeNull();
    expect(rows()).toEqual(["#/b/5", "#/b/6", "#/b/7"]);
    await click(root.querySelector('[aria-label="New omp in app"]'));
    expect(net.to("/api/new")).toEqual([{ cwd: "/w/app" }]);
  });

  test("a picked session filters the list to its rows and parked ones that need you, is remembered, and is where launches and unparks open", async () => {
    await mountSessions();
    expect(chips().map((c) => [c.textContent, c.getAttribute("aria-pressed"), c.classList.contains("shown")])).toEqual([
      ["All", "true", false],
      ["Default", "false", true],
      ["pi-durable", "false", false],
    ]);
    await click(chip("pi-durable"));
    expect(localStorage.getItem("tern-mobile:tern-session")).toBe("pi-durable");
    expect(chip("pi-durable")?.getAttribute("aria-pressed")).toBe("true");
    expect(rows()).toEqual(["#/b/6", "#/b/7"]);
    // The header still counts every session.
    expect(root.querySelector(".counts")?.textContent).toBe("110");

    await click(root.querySelector('[aria-label="New omp in app"]'));
    expect(net.to("/api/new")).toEqual([{ session: "pi-durable", cwd: "/w/app" }]);
    await click(root.querySelector('[aria-label="New omp in a project"]'));
    await click([...root.querySelectorAll('[role="tab"]')].find((t) => t.textContent === "Parked"));
    await click([...root.querySelectorAll(".sheet-list .parked-row .closed-main")].find((r) => r.textContent?.includes("Parked quiet")));
    expect(net.to("/api/blocks/8/unpark")).toEqual([{ session: "pi-durable" }]);

    await click(chip("All"));
    expect(localStorage.getItem("tern-mobile:tern-session")).toBeNull();
    expect(rows()).toEqual(["#/b/5", "#/b/6", "#/b/7"]);
  });

  test("a stored session Tern closed falls back to All; an unreadable (empty) session list keeps it", async () => {
    localStorage.setItem("tern-mobile:tern-session", "pi-durable");
    await mountSessions(items(), []);
    expect(localStorage.getItem("tern-mobile:tern-session")).toBe("pi-durable");
    await act(() => { FakeEventSource.last.emit("state", state(items(), { ternSessions: [sessions[0], { id: "9", name: "other", shown: false }] })); });
    await act(() => settle());
    expect(localStorage.getItem("tern-mobile:tern-session")).toBeNull();
    expect(chip("All")?.getAttribute("aria-pressed")).toBe("true");
    expect(rows()).toEqual(["#/b/5", "#/b/6", "#/b/7"]);
  });

  test("the rail shows no chips and every session", async () => {
    localStorage.setItem("tern-mobile:tern-session", "pi-durable");
    await act(() => render(<HomeHost wide rail selected={null} />, root));
    await act(() => { FakeEventSource.last.open(); FakeEventSource.last.emit("state", state(items(), { ternSessions: sessions })); });
    await act(() => settle());
    expect(root.querySelector(".tern-sessions")).toBeNull();
    expect(root.querySelector('.rail-item[href="#/b/5"]')).not.toBeNull();
  });
});
