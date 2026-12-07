// Whether GitHub has a newer tern-awui release than the running one, for the web app's dock and
// About. Asked as the server starts, then twice a day; a failed ask logs, retries in an hour and
// keeps the last answer. The Tern plugin checks on its own for the desktop (tern-plugin/window.luau).
import { obj, str } from "./json";

const REPO_URL = "https://github.com/materemias/tern-awui";
const RELEASES = "https://api.github.com/repos/materemias/tern-awui/releases/latest";
const CHECK_EVERY_MS = 12 * 3600_000;
const RETRY_MS = 3600_000;
const TIMEOUT_MS = 10_000;

/** A release: its version without the `v`, and its GitHub page. */
export type Release = { latest: string; url: string };
/** A release newer than `version`, the one running. */
export type Update = Release & { version: string };

/** `x.y.z` as numbers, null for anything else (a prerelease tag included). */
function semver(v: string): number[] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(v);
  return m ? m.slice(1).map(Number) : null;
}

export function newer(latest: string, current: string): boolean {
  const l = semver(latest);
  const c = semver(current);
  if (!l || !c) return false;
  for (let i = 0; i < 3; i++) if (l[i] !== c[i]) return l[i]! > c[i]!;
  return false;
}

/** GitHub's `releases/latest` answer; null without an `x.y.z` tag. The page is the tag's, whatever `html_url` says. */
export function parseRelease(body: unknown): Release | null {
  const tag = str(obj(body).tag_name);
  return semver(tag) ? { latest: tag.replace(/^v/, ""), url: `${REPO_URL}/releases/tag/${tag}` } : null;
}

/** Asks GitHub, unauthenticated (60 requests an hour per IP); throws unless it answers with a release. */
export async function githubRelease(): Promise<Release> {
  const res = await fetch(RELEASES, {
    headers: { accept: "application/vnd.github+json", "user-agent": "tern-awui" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  const release = parseRelease(await res.json());
  if (!release) throw new Error("the latest release has no x.y.z tag");
  return release;
}

export class UpdateCheck {
  private release: Release | null = null;
  /** When the next ask is due (wall clock): a suspended machine's timers don't run, its clock does. */
  private due = 0;
  private timer: Timer | undefined;
  private stopped = false;

  constructor(
    private readonly o: {
      version: string;
      latest: () => Promise<Release>;
      /** The known release changed. */
      changed: () => void;
      everyMs?: number;
      retryMs?: number;
    },
  ) {}

  start() {
    void this.tick();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  /** The newer release, null while none is known. */
  get update(): Update | null {
    const r = this.release;
    return r && newer(r.latest, this.o.version) ? { ...r, version: this.o.version } : null;
  }

  private async tick() {
    const retry = this.o.retryMs ?? RETRY_MS;
    let r: Release | null = null;
    try {
      r = await this.o.latest();
    } catch (error) {
      console.error("update check failed", error);
    }
    if (this.stopped) return;
    if (r && (r.latest !== this.release?.latest || r.url !== this.release.url)) {
      this.release = r;
      this.o.changed();
    }
    this.due = Date.now() + (r ? (this.o.everyMs ?? CHECK_EVERY_MS) : retry);
    // Woken at least every retry period, so time slept through still counts toward `due`.
    const wait = () => {
      this.timer = setTimeout(() => (Date.now() >= this.due ? void this.tick() : wait()), Math.min(Math.max(this.due - Date.now(), 0), retry));
    };
    wait();
  }
}
