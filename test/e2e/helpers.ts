// Shared setup for the browser suites: a headless Chromium (playwright-core), the app built into
// a temp folder (this checkout's dist/ may be serving the live app), and a page on a Sandbox.
import { afterAll, beforeAll, expect } from "bun:test";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Browser, type BrowserContext, type Locator, type Page, type Request } from "playwright-core";
import { Transcript, call } from "../fixtures";
import { ASK_HTML, Extension, Sandbox, until } from "../server-harness";

const REPO = resolve(import.meta.dir, "../..");

/** `TERN_AWUI_CHROMIUM`, else the newest Playwright headless shell in its cache; null: the suite skips. */
function findChromium(): string | null {
  const env = process.env.TERN_AWUI_CHROMIUM;
  if (env) return existsSync(env) ? env : null;
  const cache = join(homedir(), ".cache/ms-playwright");
  if (!existsSync(cache)) return null;
  const found = [...new Bun.Glob("chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell").scanSync({ cwd: cache, onlyFiles: true })]
    .map((path) => ({ path, revision: Number(/chromium_headless_shell-(\d+)/.exec(path)?.[1] ?? 0) }))
    .sort((a, b) => b.revision - a.revision);
  return found[0] ? join(cache, found[0].path) : null;
}

export const CHROMIUM = findChromium();

/** What build.ts bundles or copies (web/ imports lib/; tests are never bundled), its dependencies' lockfile and Bun's version. */
function inputsHash(): string {
  const hash = createHash("sha256").update(Bun.version);
  const add = (rel: string) => hash.update(`${rel}\0`).update(readFileSync(join(REPO, rel))).update("\0");
  for (const f of ["build.ts", "package.json", "bun.lock", "tsconfig.json"]) add(f);
  for (const dir of ["web", "lib", "assets"])
    for (const f of [...new Bun.Glob("**").scanSync({ cwd: join(REPO, dir), dot: true })].sort()) if (!/\.test\.tsx?$/.test(f)) add(`${dir}/${f}`);
  return hash.digest("hex").slice(0, 16);
}

/** Builds into `<CACHE>/<hash>/dist`, which appears whole by one rename. */
async function build(final: string) {
  const root = mkdtempSync(join(CACHE, "build-"));
  try {
    // build.ts writes next to itself: give it a checkout whose dist/ is this temp folder.
    copyFileSync(join(REPO, "build.ts"), join(root, "build.ts"));
    for (const f of ["web", "assets", "node_modules", "tsconfig.json", "package.json"]) symlinkSync(join(REPO, f), join(root, f));
    const proc = Bun.spawn([process.execPath, join(root, "build.ts")], { stdout: "ignore", stderr: "pipe" });
    if ((await proc.exited) !== 0) throw new Error(`build failed: ${await new Response(proc.stderr).text()}`);
    mkdirSync(resolve(final, ".."), { recursive: true });
    renameSync(join(root, "dist"), final);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const CACHE = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "tern-awui", "e2e-dist");
const DAY = 86_400_000;
let built: Promise<string> | undefined;
/**
 * The app built by this checkout's build.ts into a cache folder shared by every test process (each
 * e2e file is its own under --parallel) and run: keyed by a hash of the build's inputs, so a change
 * to web/ rebuilds. One process builds behind a lock folder while the others wait for its result.
 */
export function buildApp(): Promise<string> {
  built ??= (async () => {
    mkdirSync(CACHE, { recursive: true });
    const key = inputsHash();
    const final = join(CACHE, key, "dist");
    const lock = join(CACHE, `${key}.lock`);
    const end = Date.now() + 180_000;
    while (!existsSync(final)) {
      if (Date.now() > end) throw new Error(`timed out waiting for the e2e build behind ${lock}`);
      try {
        mkdirSync(lock);
      } catch {
        // A builder killed mid-build leaves its lock: one older than any build is abandoned.
        try { if (Date.now() - statSync(lock).mtimeMs > 120_000) rmSync(lock, { recursive: true, force: true }); } catch {}
        await Bun.sleep(20);
        continue;
      }
      try {
        if (!existsSync(final)) await build(final);
      } finally {
        rmSync(lock, { recursive: true, force: true });
      }
    }
    // Builds of other inputs, and leftovers of killed builders, unused for a day go; this one counts as used now.
    const now = new Date();
    utimesSync(join(CACHE, key), now, now);
    for (const entry of readdirSync(CACHE)) {
      if (entry === key) continue;
      try { if (now.getTime() - statSync(join(CACHE, entry)).mtimeMs > DAY) rmSync(join(CACHE, entry), { recursive: true, force: true }); } catch {}
    }
    return final;
  })();
  return built;
}

let browser: Promise<Browser> | undefined;
export function launch(): Promise<Browser> {
  browser ??= chromium.launch({ executablePath: CHROMIUM! });
  return browser;
}
export async function closeBrowser() {
  const b = await browser;
  browser = undefined;
  await b?.close();
}

export const PHONE = { width: 412, height: 900 };
export const DESKTOP = { width: 1400, height: 900 };

/**
 * A sandboxed server serving the temp build; the browser starts meanwhile. Its batching pauses
 * (list rebuilds, an answer's key steps) are cut: they only coalesce or space work, nothing a page orders by.
 */
export async function startSandbox(setup?: (s: Sandbox) => void): Promise<Sandbox> {
  const s = new Sandbox();
  if (CHROMIUM) void launch();
  s.dist = await buildApp();
  s.timings = { stateBatchMs: 10, answerStepMs: 10, parkPollMs: 10 };
  setup?.(s);
  await s.start();
  return s;
}

/**
 * Fixtures for a file's tests, which run one at a time: each test's fixture is made while the test
 * before it runs. A test's time then holds its own work only, and at most one setup shares the CPU
 * with it. `make` closes what it opened when it fails.
 */
export class Prepared<F> {
  private registered = 0;
  private taken = 0;
  private next?: Promise<F>;
  constructor(private make: () => Promise<F>, private dispose: (f: F) => Promise<void>) {}

  /** A test function running `body` on its own fixture, closed afterwards. */
  test(body: (f: F) => Promise<void>): () => Promise<void> {
    this.registered++;
    return async () => {
      const f = await this.take();
      try {
        await body(f);
      } finally {
        await this.dispose(f);
      }
    };
  }

  private take(): Promise<F> {
    const f = this.next ?? this.make();
    this.next = ++this.taken < this.registered ? this.make() : undefined;
    // Awaited by the next test; until then a failure must not count as unhandled.
    this.next?.catch(() => {});
    return f;
  }

  /** Closes the fixture made for a next test that did not run (a `-t` filter skipped it). */
  async drain() {
    const next = this.next;
    this.next = undefined;
    const f = await next?.catch(() => undefined);
    if (f !== undefined) await this.dispose(f);
  }
}

/** `posts`: every POST the page made (path, JSON body); `errors`: its uncaught exceptions. */
export type App = { context: BrowserContext; page: Page; posts: { path: string; body: unknown }[]; errors: string[] };

/**
 * A browser context as a phone (or desktop) behind Tailscale Serve: every request carries the
 * allowed login. Block service workers so their caching cannot mask the build under test.
 */
export async function openApp(s: Sandbox, viewport = PHONE, hash = "#/"): Promise<App> {
  const phone = viewport === PHONE;
  const context = await (await launch()).newContext({
    viewport,
    hasTouch: phone,
    isMobile: phone,
    extraHTTPHeaders: s.headers,
    serviceWorkers: "block",
  });
  context.setDefaultTimeout(3500);
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === s.base ? route.continue() : route.abort(),
  );
  // The first-run guide would cover what each test taps; this device has seen it. Only the app's
  // pages: about:blank, where some tests go, has no storage and throws.
  await context.addInitScript(() => location.protocol.startsWith("http") && localStorage.setItem("tern-mobile:guide", "done"));
  // The page's clock runs at real speed until a test skips one of the app's own delays (skipAhead).
  await context.clock.install();
  const page = await context.newPage();
  const posts: App["posts"] = [];
  const errors: string[] = [];
  page.on("request", (r: Request) => {
    if (r.method() !== "POST") return;
    const path = new URL(r.url()).pathname;
    let body: unknown = null;
    try {
      body = r.postDataJSON();
    } catch {
      body = r.postData();
    }
    posts.push({ path, body });
  });
  page.on("pageerror", (err) => errors.push(String(err)));
  await page.goto(s.base + "/" + hash);
  return { context, page, posts, errors };
}

/** The bodies POSTed to `path` so far. */
export function bodies(app: App, path: string): unknown[] {
  return app.posts.filter((p) => p.path === path).map((p) => p.body);
}

/**
 * Jumps the page's clock `ms` ahead, firing the timers that fall due, rather than sitting through
 * a delay the app keeps (a hover's, the composer's quiet window before it adopts a desktop draft).
 * Only the wait shortens: what was going to happen within `ms` happens, in its order.
 */
export function skipAhead(app: App, ms: number): Promise<void> {
  return app.page.clock.fastForward(ms);
}

/** Waits for all matching elements to have exactly these trimmed texts. */
export async function texts(locator: Locator, want: string[], timeout = 4000): Promise<string[]> {
  let last: string[] = [];
  try {
    await until(async () => {
      last = (await locator.allTextContents()).map((t) => t.trim());
      return last.length === want.length && last.every((text, i) => text === want[i]);
    }, "texts", timeout);
  } catch {
    throw new Error(`expected ${JSON.stringify(want)}, got ${JSON.stringify(last)}`);
  }
  return last;
}

export { until };

/** A phone on block 1, an omp mid-session: its sandbox, its bridge and the page. */
export type SessionPhone = { s: Sandbox; agent: Extension; app: App };

/**
 * The session: a prompt, a finished turn (a failed bash run, a todo list, a markdown report), then
 * an open ask; the phone opens it from the list and waits until the composer has synced.
 */
async function openSession(): Promise<SessionPhone> {
  const s = await startSandbox((s) => {
    const t = s.transcript = new Transcript(s.session, `${s.home}/alpha`);
    s.prompt = t.user("Fix the build", 1000);
    t.assistant([call("run", "bash", { i: "Running build" }), call("todo", "todo", { i: "Tracking tasks" })], 2000, { stop: "toolUse" });
    t.result("run", "bash", 3000, { isError: true, content: "Build failed" });
    t.result("todo", "todo", 4000, { details: { phases: [{ name: "Build", tasks: [
      { content: "Read config", status: "completed" },
      { content: "Fix compiler", status: "in_progress" },
      { content: "Deploy", status: "blocked", blocker: "Needs approval" },
    ] }] } });
    t.say("## Build report\n\nThe **compiler** needs a fix.\n\n- Keep the API\n- Add tests", 5000);
    t.user("Which route?", 6000);
    s.leaf = t.assistant([call("ask1", "ask", { html: ASK_HTML })], 7000, { stop: "toolUse" });
    writeFileSync(s.transcriptPath, t.text());
  });
  let app: App | undefined;
  try {
    const agent = new Extension(s);
    await agent.connect();
    app = await openApp(s);
    await app.page.locator('a.row[href="#/b/1"]').click();
    await app.page.locator("textarea").waitFor();
    await app.page.locator(".sync").waitFor();
    return { s, agent, app };
  } catch (error) {
    await app?.context.close();
    await s.close();
    throw error;
  }
}

/**
 * For a describe block of phone-session tests (the session-*.test.ts files): registers its hooks and
 * returns what each test wraps its body in, which runs it on its own SessionPhone; the page must throw nothing.
 */
export function sessionTests(): (body: (f: SessionPhone) => Promise<void>) => () => Promise<void> {
  const phones = new Prepared(openSession, async ({ s, app }) => {
    await app.context.close();
    await s.close();
  });
  beforeAll(() => Promise.all([buildApp(), launch()]), 20_000);
  afterAll(async () => {
    await phones.drain();
    await closeBrowser();
  });
  return (body) => phones.test(async (f) => {
    await body(f);
    expect(f.app.errors).toEqual([]);
  });
}
