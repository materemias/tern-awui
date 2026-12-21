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

/**
 * Builds `key`'s inputs into `<CACHE>/<key>/dist`, which appears whole by one rename. False: an input
 * changed during the build, which then bundled files that `key` does not name, so nothing is published.
 */
async function build(key: string, final: string): Promise<boolean> {
  const root = mkdtempSync(join(CACHE, "build-"));
  try {
    // build.ts writes next to itself: give it a checkout whose dist/ is this temp folder.
    copyFileSync(join(REPO, "build.ts"), join(root, "build.ts"));
    for (const f of ["web", "assets", "node_modules", "tsconfig.json", "package.json"]) symlinkSync(join(REPO, f), join(root, f));
    const proc = Bun.spawn([process.execPath, join(root, "build.ts")], { stdout: "ignore", stderr: "pipe" });
    if ((await proc.exited) !== 0) throw new Error(`build failed: ${await new Response(proc.stderr).text()}`);
    if (inputsHash() !== key) return false;
    mkdirSync(resolve(final, ".."), { recursive: true });
    try {
      renameSync(join(root, "dist"), final);
    } catch (error) {
      // A builder that took a dead owner's lock may have published the same inputs first.
      if (!existsSync(final)) throw error;
    }
    return true;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const CACHE = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "tern-awui", "e2e-dist");
const DAY = 86_400_000;

const code = (error: unknown) => (error as NodeJS.ErrnoException).code;

/** Whether the process whose pid `lock` holds still runs; a missing lock has none. */
function ownerAlive(lock: string): boolean {
  let pid: number;
  try {
    pid = Number(readFileSync(join(lock, "pid"), "utf8"));
  } catch (error) {
    if (code(error) === "ENOENT") return false;
    throw error;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return code(error) !== "ESRCH";
  }
}

/**
 * Takes `lock`, a folder that appears by one rename already holding its owner's pid; a lock whose
 * owner died (a builder killed mid-build) moves aside first. Two takers racing over a dead owner's
 * lock can both win: they then build the same inputs, and the second rename into place yields.
 */
function takeLock(lock: string): boolean {
  if (ownerAlive(lock)) return false;
  const mine = mkdtempSync(join(CACHE, "lock-"));
  writeFileSync(join(mine, "pid"), String(process.pid));
  try {
    renameSync(lock, `${mine}.dead`);
    rmSync(`${mine}.dead`, { recursive: true, force: true });
  } catch (error) {
    if (code(error) !== "ENOENT") throw error;
  }
  try {
    renameSync(mine, lock);
    return true;
  } catch (error) {
    rmSync(mine, { recursive: true, force: true });
    if (code(error) === "EEXIST" || code(error) === "ENOTEMPTY") return false;
    throw error;
  }
}

/** Waits for `key`'s build, making it behind its lock when no live process is; false: the inputs changed meanwhile. */
async function settle(key: string, final: string, end: number): Promise<boolean> {
  const lock = join(CACHE, `${key}.lock`);
  while (!existsSync(final)) {
    if (Date.now() > end) throw new Error(`timed out waiting for the e2e build behind ${lock}`);
    if (!takeLock(lock)) {
      await Bun.sleep(20);
      continue;
    }
    try {
      if (!existsSync(final) && !(await build(key, final))) return false;
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  }
  return true;
}

let built: Promise<string> | undefined;
/**
 * The app built by this checkout's build.ts into a cache folder shared by every test process (each
 * e2e file is its own under --parallel) and run: keyed by a hash of the build's inputs, so a change
 * to web/ rebuilds. One process builds behind a lock folder while the others wait for its result.
 */
export function buildApp(): Promise<string> {
  built ??= (async () => {
    mkdirSync(CACHE, { recursive: true });
    const end = Date.now() + 180_000;
    let key: string;
    do key = inputsHash();
    while (!(await settle(key, join(CACHE, key, "dist"), end)));
    // Builds of other inputs, and leftovers of killed builders, unused for a day go; this one counts as used now.
    const now = new Date();
    utimesSync(join(CACHE, key), now, now);
    for (const entry of readdirSync(CACHE)) {
      if (entry === key) continue;
      try { if (now.getTime() - statSync(join(CACHE, entry)).mtimeMs > DAY) rmSync(join(CACHE, entry), { recursive: true, force: true }); } catch {}
    }
    return join(CACHE, key, "dist");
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
  // Awaited later by whoever needs the browser; until then a failed launch must not count as unhandled.
  if (CHROMIUM) launch().catch(() => {});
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

  /** Makes the first test's fixture, for a beforeAll whose budget covers a cold build and start. */
  async prefetch() {
    this.next ??= this.make();
    await this.next;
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
 * Jumps the page's clock `ms` ahead, rather than sitting through a delay the app keeps (a hover's,
 * the composer's quiet window before it adopts a desktop draft). Like a laptop waking from sleep:
 * each timer due within `ms` fires at most once, and a timer one of them sets lands after the jump.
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
 * For a describe block of phone-session tests: registers its hooks and returns what each test wraps
 * its body in, which runs it on its own fixture from `make` (by default the session above) after
 * `reset`; the page must throw nothing.
 */
export function sessionTests(): (body: (f: SessionPhone) => Promise<void>) => () => Promise<void>;
export function sessionTests<F extends SessionPhone>(make: () => Promise<F>, reset: (f: F) => void): (body: (f: F) => Promise<void>) => () => Promise<void>;
export function sessionTests(make: () => Promise<SessionPhone> = openSession, reset?: (f: SessionPhone) => void) {
  const phones = new Prepared(make, async ({ s, app }) => {
    await app.context.close();
    await s.close();
  });
  beforeAll(() => Promise.all([launch(), phones.prefetch()]), 20_000);
  afterAll(async () => {
    await phones.drain();
    await closeBrowser();
  });
  return (body: (f: SessionPhone) => Promise<void>) => phones.test(async (f) => {
    reset?.(f);
    await body(f);
    expect(f.app.errors).toEqual([]);
  });
}
