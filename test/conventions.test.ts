// Repo conventions as checks: each failure message says what to do instead.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { buildApp } from "./e2e/helpers";

const REPO = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(REPO, path), "utf8");

/** Non-test .ts/.tsx files under `dir` (repo-relative paths). */
function sources(dir: string): string[] {
  const out: string[] = [];
  const walk = (abs: string) => {
    for (const name of readdirSync(abs)) {
      const p = join(abs, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(relative(REPO, p));
    }
  };
  walk(join(REPO, dir));
  return out.sort();
}

/** The text of each `name(...)` call in `src`, parentheses balanced. */
function calls(src: string, name: RegExp): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(new RegExp(`${name.source}\\(`, "g"))) {
    let depth = 0;
    let i = m.index! + m[0].length - 1;
    for (; i < src.length; i++) {
      if (src[i] === "(") depth++;
      else if (src[i] === ")" && --depth === 0) break;
    }
    out.push(src.slice(m.index!, i + 1));
  }
  return out;
}

/** Count of `re` matches per file, files without a match left out. */
function countPerFile(files: string[], re: RegExp): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const f of files) {
    const n = read(f).match(new RegExp(re.source, "g"))?.length ?? 0;
    if (n) counts[f] = n;
  }
  return counts;
}

describe("server external calls", () => {
  test("every spawned process has a timeout", () => {
    // Long-lived streams that end with the server, not per request.
    const streams = [/\["tern", "events"\]/];
    const missing = ["server.ts", ...sources("lib")].flatMap((f) =>
      calls(read(f), /Bun\.spawn(?:Sync)?/)
        .filter((c) => !/\btimeout\s*:/.test(c) && !streams.some((s) => s.test(c)))
        .map((c) => `${f}: ${c.split("\n")[0]}`),
    );
    expect(missing, "pass `timeout:` to Bun.spawn: tern, git and other external calls can hang").toEqual([]);
  });
});

describe("web client", () => {
  test("no new polling timers", () => {
    // Each is not polling the server: an animation frame, the relative-time clock, the reload after a restart.
    const allowed = { "web/chat.tsx": 1, "web/hooks.ts": 2 };
    expect(
      countPerFile(sources("web"), /\bsetInterval\(/),
      "push updates over the events/SSE stream (server.ts `/api/stream`) instead of polling from the client",
    ).toEqual(allowed);
  });

  test("confirmation only before destructive actions", () => {
    // Close (list, session), rewind, restarting omp over its draft, a duplicate agent launch.
    const allowed = { "web/api.ts": 1, "web/extension.tsx": 1, "web/home.tsx": 1, "web/parts.tsx": 1, "web/session.tsx": 1 };
    expect(
      countPerFile(sources("web"), /\bconfirm\(/),
      "keep taps to a minimum: routine actions run without a confirm(); add one only for a destructive action",
    ).toEqual(allowed);
  });

  test("heavy libraries load on first use, as their own chunk", () => {
    const heavy = /^\s*import\s+(?!type\b)[^;]*from\s+["'](mermaid|highlight\.js)[^"']*["']/m;
    const static_ = sources("web").filter((f) => heavy.test(read(f)));
    expect(static_, 'import mermaid and highlight.js with `await import(...)` (see web/chat.tsx), types with `import type`').toEqual([]);
  });

  test("dist/app.js stays within its size budget", async () => {
    // Raise only for a growth worth its bytes, and say so in the reply.
    const BUDGET = 276_000;
    const size = statSync(join(await buildApp(), "app.js")).size;
    expect(size, `app.js is ${size} bytes, budget ${BUDGET}`).toBeLessThanOrEqual(BUDGET);
  });
});

test("runtime dependencies are the reviewed set", () => {
  const deps = Object.keys(JSON.parse(read("package.json")).dependencies).sort();
  expect(
    deps,
    "a new runtime dependency only when no small alternative exists; load a heavy one on first use. Then add it here",
  ).toEqual(["dompurify", "entities", "highlight.js", "marked", "mermaid", "omp-stretch", "preact", "web-push"]);
});

test("omp-stretch is pinned to a release tag", () => {
  // Parser changes are made in omp-stretch, released there, then this pin moves.
  expect(JSON.parse(read("package.json")).dependencies["omp-stretch"]).toMatch(/^github:materemias\/omp-stretch#v\d+\.\d+\.\d+$/);
});

describe("CHANGELOG.md", () => {
  const MAX_CHARS = 100;
  const unreleased = () => {
    const lines = read("CHANGELOG.md").split("\n");
    const start = lines.findIndex((l) => l.trim().toLowerCase() === "## unreleased");
    const end = lines.findIndex((l, i) => i > start && l.startsWith("## "));
    return { start, entries: lines.slice(start + 1, end < 0 ? undefined : end).filter((l) => l.startsWith("- ")) };
  };

  test("has an Unreleased section on top", () => {
    expect(unreleased().start, "new entries go under `## Unreleased`, the first `## ` heading").toBe(
      read("CHANGELOG.md").split("\n").findIndex((l) => l.startsWith("## ")),
    );
  });

  test("Unreleased entries are one short sentence about behavior now", () => {
    const problems = unreleased().entries.flatMap((line) => {
      const text = line.slice(2).replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
      const found: string[] = [];
      if (text.length > MAX_CHARS) found.push(`${text.length} chars, max ${MAX_CHARS}`);
      if (/[a-z0-9)`'"]\. +[A-Z`]|; /.test(text)) found.push("more than one sentence");
      const story = /\b(no longer|instead of|used to|anymore|which could|which caused)\b/i.exec(text);
      if (story) found.push(`before/after story ("${story[0]}"): state the behavior as it is now`);
      return found.map((p) => `${p}: ${text.slice(0, 60)}`);
    });
    expect(problems, "what the user sees, in one line; details go in docs/architecture.md").toEqual([]);
  });
});
