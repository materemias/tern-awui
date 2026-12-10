// The app's pure logic: formatting, list filtering, model search, and the payloads it sends.
import type { Caps, CatalogModel, Install, Item, Job, Live, Project, Role, TernSession, TodoPhase } from "./api";

// ---------- formatting ----------

export const isAgentJob = (j: Job) => j.type === "task" || j.type === "eval";

/** What's running in the background, one line: "2 subagents · 1 background job". */
export function jobsSummary(jobs: Job[]): string {
  const agents = jobs.filter(isAgentJob).length;
  const other = jobs.length - agents;
  return [
    agents ? `${agents} subagent${agents > 1 ? "s" : ""}` : "",
    other ? `${other} background job${other > 1 ? "s" : ""}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Time since `ms` in its largest unit: "42s", "5m", "3h", "2d"; "" when there is no time. */
export function age(ms: number, now: number): string {
  if (!ms) return "";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/** A turn's length: "42s", "3m05s", "1h02m". */
export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

/** A running turn's time as omp's working row counts it: "31.6s", "3m 05s", "1h 02m". */
export function elapsed(ms: number): string {
  if (ms < 60_000) return `${(Math.floor(Math.max(0, ms) / 100) / 10).toFixed(1)}s`;
  const s = Math.floor(ms / 1000);
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

/** Time left until a usage limit resets: "2h 13m", "45m", "3d 4h"; "1m" at the least. */
export function timeLeft(ms: number): string {
  const m = Math.max(1, Math.ceil(ms / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** Wall-clock time, always 24-hour. */
export const clock = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** 1234 → "1.2k", 200000 → "200k", 1000000 → "1M". */
export function tokensShort(n: number): string {
  // 999.5k and up would round to "1000k".
  if (n >= 999_500) return `${+(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${n >= 1e4 ? Math.round(n / 1e3) : +(n / 1e3).toFixed(1)}k`;
  return String(n);
}

/** `600000` → `600k`, `1048576` → `1M`. */
export function ctxShort(n: number): string {
  return n >= 999_500 ? `${+(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n);
}

/** `$4·20` per million tokens in and out; "" when the catalog has no price. */
export function priceShort(m: CatalogModel): string {
  if (!m.in && !m.out) return "";
  const f = (n: number) => (n >= 10 ? String(Math.round(n)) : String(+n.toFixed(2)));
  return `$${f(m.in)}·${f(m.out)}`;
}

/** `anthropic/claude-opus-5-5` → `Opus 5.5`, `openai-codex/gpt-6.1-sol` → `GPT 6.1 Sol`. */
export function prettyModel(spec: string): string {
  const parts = (spec.split("/").pop() ?? "").split(":")[0].replace(/^claude-/, "").split("-");
  const words: string[] = [];
  for (const p of parts) {
    const prev = words[words.length - 1];
    if (/^\d+$/.test(p) && prev && /\d$/.test(prev)) words[words.length - 1] = `${prev}.${p}`;
    else words.push(p === "gpt" ? "GPT" : p.charAt(0).toUpperCase() + p.slice(1));
  }
  return words.join(" ");
}

/** The ⟨role⟩ whose model is the session's current one, if any. */
export function currentRole(roles: Role[], model: string, thinking: string): string | null {
  const matches = roles.filter((r) => r.spec.split(":")[0] === model || r.spec.split(":")[0].endsWith(`/${model}`));
  return (matches.find((r) => r.spec.split(":")[1] === thinking) ?? matches[0])?.role ?? null;
}

// ---------- the bridge ----------

/**
 * Whether the session's omp supports `cap`. Without a bridge nothing works; an extension from
 * before feature detection (no caps) is taken to support everything, as it did.
 */
export function can(live: Live | null | undefined, cap: keyof Caps): boolean {
  if (!live) return false;
  // A cap missing from the list is one the extension predates: unsupported.
  return live.caps === null || live.caps[cap] === true;
}

// ---------- the extension ----------

/** One argument of a POSIX shell or PowerShell command, quoted only when it needs it. */
export function shellArg(value: string, windows: boolean): string {
  // Separate sets: `\` escapes in POSIX shells; `,` builds arrays and `@` splats in PowerShell.
  if (windows ? /^[\w%+=:./\\~-]+$/.test(value) : /^[\w@%+=:,./~-]+$/.test(value)) return value;
  return windows ? `'${value.replaceAll("'", "''")}'` : `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Commands run in the checkout: `&&` in a POSIX shell; Windows PowerShell 5.1 has no `&&`, so `;` there. */
function inRepo(install: Install, ...steps: string[]): string {
  return [`cd ${shellArg(install.repo, install.windows)}`, ...steps].join(install.windows ? "; " : " && ");
}

/**
 * The README's update, run in the checkout; the Tern palette's "tern-awui: Update" runs the same.
 * PowerShell 5.1 has no `&&`, and `;` runs on after a failure, so each step there waits on `$?`.
 */
export function updateCommand(install: Install): string {
  const cd = `cd ${shellArg(install.repo, install.windows)}`;
  if (!install.windows) return [cd, "git pull --ff-only", "bun install", "bun install.ts"].join(" && ");
  return `${cd}; if ($?) { git pull --ff-only; if ($?) { bun install; if ($?) { bun install.ts } } }`;
}

/** What to tell the user, the command that fixes it, and whether a Reload button can (omp's `/restart`). */
export type Notice = { text: string; command: string | null; reload: boolean };

/** The list's banner when omp's extension file isn't this checkout's: the installer puts it right. */
export function installNotice(install: Install): Notice | null {
  if (install.status === "ok") return null;
  const problem = {
    missing: `No tern-mobile extension at ${install.path}, so omp sessions don't connect to tern-mobile.`,
    stale: `The tern-mobile extension at ${install.path} is an outdated copy.`,
    foreign: `The tern-mobile extension at ${install.path} links to ${install.target}, not this checkout.`,
  }[install.status];
  return {
    text: `${problem} Install it from the checkout (running omp sessions load it once restarted):`,
    command: inRepo(install, "bun install.ts"),
    reload: false,
  };
}

/**
 * A session's notice when its extension isn't the server's. `newer`: the server is behind, so
 * tern-awui gets updated. `older`: omp loaded the extension before the checkout changed, so omp
 * restarts: Reload (omp's `/restart`, offered when this omp has it and is idle, the installed file
 * being current), else quitting and resuming by hand. Sessions without a bridge get none.
 */
export function sessionNotice(item: Item, install: Install): Notice | null {
  const live = item.live;
  if (!live?.mismatch) return null;
  if (live.mismatch === "newer")
    return {
      text: "This omp runs a newer tern-mobile extension than the server. Update tern-awui:",
      command: inRepo(install, "git pull", "bun install.ts"),
      reload: false,
    };
  const older = "This omp loaded an older tern-mobile extension than the checkout's, so some of it may not work from here.";
  if (install.status !== "ok")
    return { text: `${older} The installed file is outdated too: reinstall it, then restart this omp.`, command: inRepo(install, "bun install.ts"), reload: false };
  if (live.restart) {
    const idle = item.status === "idle";
    return {
      text: `${older} Reload restarts omp in this pane with /restart and resumes the session${idle ? "." : " (once it is idle)."}`,
      command: null,
      reload: idle,
    };
  }
  const id = item.agent?.sessionId;
  return {
    text: `${older} Quit omp in this pane and start it again; this continues the session:`,
    command: id ? `omp --resume ${shellArg(id, install.windows)}` : "omp --continue",
    reload: false,
  };
}

// ---------- routes ----------

import { SUBAGENT_NAME } from "../lib/subagent-name";
import { matchesWords } from "../lib/search";
export { SUBAGENT_NAME };

/** The screen a URL hash shows: the list, the Waiting popup (one of its sessions with `id`), a session, its subagents, or one subagent's chat. */
export type Route =
  | { view: "list" }
  | { view: "waiting"; id?: string }
  | { view: "session"; block: string }
  | { view: "subagents"; block: string }
  | { view: "subagent"; block: string; name: string };

const WAITING_HASH = "#/waiting";
const isWaiting = (hash: string | undefined) => hash !== undefined && parseRoute(hash).view === "waiting";

/** `#/waiting`, `#/waiting/<id>`, `#/b/12`, `#/b/12/sub`, `#/b/12/sub/<name>`; anything else is the list, a bad name the subagent list. */
export function parseRoute(hash: string): Route {
  if (hash === WAITING_HASH) return { view: "waiting" };
  if (hash.startsWith(`${WAITING_HASH}/`)) {
    try {
      const id = decodeURIComponent(hash.slice(WAITING_HASH.length + 1));
      return id ? { view: "waiting", id } : { view: "waiting" };
    } catch {
      return { view: "waiting" };
    }
  }
  const m = /^#\/b\/(\d+)(\/sub(?:\/([^/]+))?)?$/.exec(hash);
  if (!m) return { view: "list" };
  const [, block, sub, raw] = m;
  if (!sub) return { view: "session", block };
  let name = "";
  try {
    name = decodeURIComponent(raw ?? "");
  } catch {
    // A malformed escape is no name.
  }
  return SUBAGENT_NAME.test(name) ? { view: "subagent", block, name } : { view: "subagents", block };
}

export function routeHash(r: Route): string {
  if (r.view === "list") return "#/";
  if (r.view === "waiting") return r.id ? `${WAITING_HASH}/${encodeURIComponent(r.id)}` : WAITING_HASH;
  const session = `#/b/${r.block}`;
  if (r.view === "session") return session;
  return r.view === "subagents" ? `${session}/sub` : `${session}/sub/${encodeURIComponent(r.name)}`;
}

/**
 * Whether `to` is a screen above `from`: the list above all, the Waiting list above one of its
 * sessions, a session above its subagent screens, the subagent list above each subagent.
 */
export function isAbove(to: Route, from: Route): boolean {
  if (to.view === "list") return from.view !== "list";
  if (to.view === "waiting" || from.view === "waiting") return to.view === "waiting" && !to.id && from.view === "waiting" && !!from.id;
  if (from.view === "list" || to.block !== from.block) return false;
  return to.view === "session" ? from.view !== "session" : to.view === "subagents" && from.view === "subagent";
}

/**
 * Records the screen `newHash` was entered from, so its ‹ can pop history. Going up (back to the
 * list, to a session from its subagents) keeps what the screen above was entered from.
 */
export function trackOrigin(origins: Map<string, string>, oldHash: string, newHash: string): void {
  const from = parseRoute(oldHash);
  const to = parseRoute(newHash);
  // Back in the Waiting popup from a session opened there: it keeps where it was entered from too.
  const returning = to.view === "waiting" && isWaiting(origins.get(routeHash(from)));
  // Closing the Waiting popup onto the screen it opened over: that screen was not entered from it.
  const closing = from.view === "waiting" && to.view !== "waiting" && origins.get(WAITING_HASH) === routeHash(to);
  if (!isAbove(to, from) && !returning && !closing) origins.set(routeHash(to), routeHash(from));
}

/**
 * A sideways move (a swipe to the next session or subagent) replaces its screen's history entry:
 * the new screen counts as entered from wherever the old one was, so ‹ still pops to it.
 */
export function inheritOrigin(origins: Map<string, string>, oldHash: string, newHash: string): void {
  const origin = origins.get(routeHash(parseRoute(oldHash)));
  const key = routeHash(parseRoute(newHash));
  if (origin === undefined) origins.delete(key);
  else origins.set(key, origin);
}

/**
 * Where ‹ leads from `r`, and whether that is a history pop (the target is the screen `r` was
 * entered from) rather than a replace (a deep link, a notification, a jump from elsewhere), so
 * back never stacks a screen it would reopen. A session goes to the list, or to the Waiting popup
 * when opened from there, the subagent list to its session, a subagent to the subagent list when
 * opened from there, else to its session. The Waiting popup closes onto the screen it opened
 * over, or the list.
 */
export function backStep(origins: Map<string, string>, r: Route): { target: string; pop: boolean } {
  const origin = origins.get(routeHash(r));
  let target = "#/";
  if (r.view === "session" && isWaiting(origin)) target = origin!;
  if (r.view === "waiting" && r.id) target = WAITING_HASH;
  else if (r.view === "waiting" && origin) target = origin;
  if (r.view === "subagents" || r.view === "subagent") {
    const session = `#/b/${r.block}`;
    target = r.view === "subagent" && origin === `${session}/sub` ? origin : session;
  }
  return { target, pop: origin === target };
}

// ---------- folders ----------

/**
 * A folder as the project picker shows it: its name, and its parent with the home folder as `~`.
 * Paths come from the server's OS: `/` or `\` separators, and Windows compares without case.
 */
export function folderLabel(path: string, home: string): { name: string; parent: string } {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const parent = cut < 0 ? "" : path.slice(0, cut);
  const fold = (s: string) => (/^[A-Za-z]:/.test(home) ? s.toLowerCase() : s);
  const head = fold(parent.slice(0, home.length));
  const underHome = home !== "" && head === fold(home) && (parent.length === home.length || "/\\".includes(parent[home.length]));
  return { name: path.slice(cut + 1) || path, parent: underHome ? `~${parent.slice(home.length)}` : parent };
}

/** base64url VAPID key → bytes, as pushManager.subscribe wants it. */
export function vapidBytes(key: string): Uint8Array<ArrayBuffer> {
  const raw = atob(key.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (key.length % 4)) % 4));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

/**
 * The language hyphenation should use. Hungarian-only letters (ő, ű) or a high share of accented
 * vowels mark a message as Hungarian; everything else hyphenates as English.
 */
export function langOf(text: string): "hu" | "en" {
  if (/[őűŐŰ]/.test(text)) return "hu";
  const letters = text.match(/\p{L}/gu)?.length ?? 0;
  const accented = text.match(/[áéíóöúüÁÉÍÓÖÚÜ]/g)?.length ?? 0;
  return letters > 0 && accented / letters > 0.02 ? "hu" : "en";
}

// ---------- the session list ----------

export const OLD_MS = 24 * 3600_000;

/**
 * Untouched for over a day. Working, waiting, unseen and open sessions never are; neither are
 * blocks without a time (shells, notes).
 */
export function isOld(i: Item, now: number, selected: string | null): boolean {
  return i.since > 0 && now - i.since > OLD_MS && i.status !== "working" && i.status !== "blocked" && !i.unseen && i.block !== selected;
}

/**
 * Whether the list shows the row: every pane in a tab, and a parked one only while it needs you
 * (waiting on you, or an update not seen yet); the rest are in the new-omp sheet's Parked tab.
 * The server counts the same rows.
 */
export function onList(i: Item): boolean {
  return !i.parked || i.status === "blocked" || !!i.unseen;
}

/** Whether a row belongs to the Tern `session` the chips picked: its own, a parked one (in none), or any for All (null). */
export function inTernSession(i: Item, session: string | null): boolean {
  return session === null || i.ternSession === null || i.ternSession === session;
}

/**
 * The projects the list shows (`onList`). A filter (lowercase `needle`) matches project, tag, title
 * and last prompt, hidden old sessions included; otherwise `hideOld` drops old ones. A Tern
 * `session` (see pickedTernSession) keeps its own rows and parked ones. Empty projects go.
 */
export function listProjects(projects: Project[], needle: string, hideOld: boolean, now: number, selected: string | null, session: string | null = null): Project[] {
  const keep = (p: Project, i: Item) =>
    onList(i) &&
    inTernSession(i, session) &&
    (needle
      ? [p.name, i.tag ?? "", i.title, i.agent?.lastPrompt ?? ""].join(" ").toLowerCase().includes(needle)
      : !hideOld || !isOld(i, now, selected));
  return projects.map((p) => ({ ...p, items: p.items.filter((i) => keep(p, i)) })).filter((p) => p.items.length);
}

/** Where this device keeps the Tern session its list's chips picked: a session name; absent for All. */
export const TERN_SESSION_KEY = "tern-mobile:tern-session";
/** The Tern session this device picked, or null for All; Tern may have closed it since (pickedTernSession). */
export const storedTernSession = () => localStorage.getItem(TERN_SESSION_KEY) || null;

/** The session the list shows: `stored` while Tern has it and more than one session, else null (All). */
export function pickedTernSession(sessions: TernSession[], stored: string | null): string | null {
  return sessions.length > 1 && sessions.some((s) => s.name === stored) ? stored : null;
}

/** What a launch or unpark adds to its body to open in the picked Tern session: `{ session }`, nothing for All. */
export function launchTarget(): { session?: string } {
  const session = storedTernSession();
  return session ? { session } : {};
}

/**
 * The sessions a sideways swipe steps through: the list's omp rows in its order, without old ones
 * while the list hides them, without collapsed projects' rows and without other Tern sessions' rows
 * while the chips pick one (`session`). Blocks in `keep` always stay (the open one and those a run of
 * swipes passed), so a session opened from elsewhere (a notification, a collapsed project, the
 * Parked tab) still has neighbours, and swiping back still reaches it.
 */
export function swipeOrder(projects: Project[], o: { hideOld: boolean; collapsed: Set<string>; now: number; keep: Set<string>; session?: string | null }): Item[] {
  return projects.flatMap((p) =>
    p.items.filter(
      (i) => o.keep.has(i.block) || (i.agent && onList(i) && inTernSession(i, o.session ?? null) && !o.collapsed.has(p.name) && !(o.hideOld && isOld(i, o.now, null))),
    ),
  );
}

/**
 * A row's text. `status`: its second line, only while there is something live to say: what a
 * working omp does now, or the question a blocked one asks. `peek`: what a long press or hover
 * shows: omp's recap when idle ("Earlier:" once turns followed it), else the last prompt; a file's
 * folder; a page's address; a shell's cwd. `stale`: an idle row untouched for a day.
 */
export function rowText(item: Item, now: number): { status: string | null; peek: string; stale: boolean } {
  const a = item.agent;
  const idle = item.status === "idle";
  const recap = a?.recap ? `${a.recapStale ? "Earlier: " : ""}${a.recap}` : "";
  const peek = item.doc ? docSub(item.doc, item.cwd) : (item.page ?? ((idle && recap) || a?.lastPrompt || recap || item.cwd));
  const status = item.status === "working" || item.status === "blocked" ? item.activity || null : null;
  return { status, peek, stale: idle && now - item.since > 86_400_000 };
}

/** Tern's notes folder on any OS: …/tern/notes/ (Linux), …/Tern/notes/ (macOS), …\Tern\notes\ (Windows). */
export function isNote(doc: string): boolean {
  return /[\\/]tern[\\/]notes[\\/]/i.test(doc);
}

/** A file block's second line: "Note" for Tern's notes, else its folder, named from the block's cwd folder when inside it. */
function docSub(doc: string, cwd: string): string {
  if (isNote(doc)) return "Note";
  const cut = Math.max(doc.lastIndexOf("/"), doc.lastIndexOf("\\"));
  const dir = cut < 0 ? "" : doc.slice(0, cut);
  const base = cwd.replace(/[\\/]+$/, "");
  if (!base || !(dir === base || (dir.startsWith(base) && "/\\".includes(dir[base.length])))) return dir;
  const name = base.slice(Math.max(base.lastIndexOf("/"), base.lastIndexOf("\\")) + 1);
  return name + dir.slice(base.length);
}

/** A list of strings as stored on this device; anything unreadable counts as none. */
export function parseStoredList(raw: string | null): string[] {
  try {
    const value: unknown = JSON.parse(raw ?? "[]");
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

/** `set` with `name` flipped in or out. */
export function toggled(set: Set<string>, name: string): Set<string> {
  const next = new Set(set);
  if (!next.delete(name)) next.add(name);
  return next;
}

// ---------- the model picker ----------

const RECENT_MAX = 6;

/** Models matching every word; the whole query in the name ranks first, then in the id. */
export function searchModels(models: CatalogModel[], query: string): CatalogModel[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const rank = (m: CatalogModel) => (m.name.toLowerCase().includes(needle) ? 0 : `${m.p}/${m.id}`.includes(needle) ? 1 : 2);
  return models.filter((m) => matchesWords(needle, `${m.name} ${m.p}/${m.id}`)).sort((x, y) => rank(x) - rank(y));
}

/** The recent picks as stored on this device, newest first. */
export function parseRecent(raw: string | null): string[] {
  return parseStoredList(raw).slice(0, RECENT_MAX);
}

/** `recent` after picking `spec`: it moves to the front, the oldest falls off. */
export function withRecent(recent: string[], spec: string): string[] {
  return [spec, ...recent.filter((k) => k !== spec)].slice(0, RECENT_MAX);
}

// ---------- chat ----------

/** A todo list's one-line summary: done of total, blocked count, and the task under way. */
export function todoSummary(phases: TodoPhase[]): { done: number; total: number; blocked: number; current: string } {
  const tasks = phases.flatMap((p) => p.tasks);
  const done = tasks.filter((t) => t.status === "completed").length;
  const blocked = tasks.filter((t) => t.status === "blocked").length;
  const active = tasks.find((t) => t.status === "in_progress") ?? tasks.find((t) => t.status === "blocked");
  return { done, total: tasks.length, blocked, current: done === tasks.length ? "all done" : (active?.content ?? "") };
}

/** An advisor note's `Key:` value (null without one) and the other lines, `Label:` split off. */
export function parseAdvisorNote(note: string): { key: string | null; lines: { label: string | null; text: string }[] } {
  const lines = note.split("\n").map((l) => {
    const f = /^(\w[\w ]{0,15}):\s*(.*)$/.exec(l);
    return f ? { label: f[1], text: f[2] } : { label: null, text: l };
  });
  const key = lines.find((l) => l.label === "Key")?.text ?? null;
  return { key, lines: lines.filter((l) => l.label !== "Key") };
}

/** A line of an omp `edit` patch as the approval card shows it: the file, a step in words, a line it adds, or other text. */
export type PatchLine = { kind: "file" | "step" | "add" | "text"; text: string };

/**
 * omp's hashline patch (the `edit` tool's `input`), readable: `[path#TAG]` headers become the file,
 * operations become what they do to which lines, `+` rows the lines they write.
 */
export function readPatch(input: string): PatchLine[] {
  return input.split("\n").map((line): PatchLine => {
    let m = /^\[(.+?)(?:#[0-9A-Fa-f]{4})?\]$/.exec(line);
    if (m) return { kind: "file", text: m[1] };
    if (line.startsWith("+")) return { kind: "add", text: line.slice(1) };
    // A PUT without a body (no `:`) pastes what a CUT took: a register named `@name`, else the last one.
    const paste = / @(\S+)$/.exec(line);
    const op = paste ? line.slice(0, paste.index) : line;
    const what = paste ? `the lines cut as @${paste[1]}` : op.endsWith(":") ? "" : "the lines cut above";
    const step = (text: string): PatchLine => ({ kind: "step", text });
    const lines = (a: string, b: string) => (a === b ? `line ${a}` : `lines ${a}–${b}`);
    if ((m = /^PUT (\d+)\.=(\d+):?$/.exec(op))) return step(`Replace ${lines(m[1], m[2])} with ${what || "these"}`);
    if ((m = /^PUT (\d+)\*:?$/.exec(op))) return step(`Replace the block at line ${m[1]} with ${what || "these"}`);
    if ((m = /^PUT ([<>])(\d+|\$)(\*)?:?$/.exec(op)))
      return step(`${what ? `Paste ${what}` : "Insert"} ${m[1] === "<" ? "before" : "after"} ${m[3] ? "the block at " : ""}${m[2] === "$" ? "the end" : `line ${m[2]}`}`);
    if ((m = /^CUT (\d+)\.=(\d+)$/.exec(op))) return step(`Delete ${lines(m[1], m[2])}${paste ? `, kept as @${paste[1]}` : ""}`);
    if ((m = /^CUT (\d+)\*$/.exec(op))) return step(`Delete the block at line ${m[1]}${paste ? `, kept as @${paste[1]}` : ""}`);
    if (line === "REM") return step("Delete the file");
    if ((m = /^MV (.+)$/.exec(line))) return step(`Rename it to ${m[1].replace(/^"(.*)"$/, "$1")}`);
    return { kind: "text", text: line };
  });
}

// ---------- the composer ----------

/** The keystrokes turning a shell line from `before` into `after`: Backspaces, then new text. */
export function lineEdit(before: string, after: string): { back: number; text: string } {
  const was = Array.from(before);
  const now = Array.from(after);
  let same = 0;
  while (same < was.length && same < now.length && was[same] === now[same]) same++;
  return { back: was.length - same, text: now.slice(same).join("") };
}

/** Bare `/btw` opens saved history; `/btw …` asks a side question. */
export function btwCommand(text: string): { kind: "history" } | { kind: "question"; question: string } | null {
  const match = /^\/btw(?:\s+([\s\S]+))?$/.exec(text.trim());
  if (!match) return null;
  return match[1] ? { kind: "question", question: match[1] } : { kind: "history" };
}

/**
 * What a key in the composer does. A hardware keyboard's Enter sends; Shift+Enter breaks the line;
 * Ctrl+Enter or Ctrl+Q queues a follow-up while the agent works, as in omp. Touch keyboards'
 * Enter only breaks the line.
 */
export function composerKey(
  e: { key: string; ctrlKey: boolean; shiftKey: boolean },
  s: { working: boolean; live: boolean; terminal: boolean; touch: boolean },
): "followUp" | "send" | null {
  if (e.ctrlKey && (e.key === "Enter" || e.key === "q") && s.working && s.live && !s.terminal) return "followUp";
  return e.key === "Enter" && !e.shiftKey && !s.touch ? "send" : null;
}

const SENDABLE: Record<string, true> = { "image/png": true, "image/jpeg": true, "image/webp": true, "image/gif": true };
/** Bigger pastes (photos, 4K screenshots) are scaled to this long edge and sent as JPEG. */
const MAX_EDGE = 2048;
const MAX_RAW_BYTES = 3 * 1024 * 1024;

/** Whether a pasted image must be redrawn as JPEG: a type omp can't take, or too big. */
export function needsReencode(type: string, size: number): boolean {
  return SENDABLE[type] !== true || size > MAX_RAW_BYTES;
}

/** A redrawn image's size: its long edge at most MAX_EDGE, never enlarged. */
export function fitEdge(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, MAX_EDGE / Math.max(width, height));
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

/** Removes `name` from the query before the hash, with no history entry. */
export function dropParam(name: string) {
  const params = new URLSearchParams(location.search);
  params.delete(name);
  const search = params.toString();
  history.replaceState(history.state, "", `${location.pathname}${search ? `?${search}` : ""}${location.hash}`);
}

/** Sent on `window` when `?call=<id>` was set on the session already open (see useAnsweredCall). */
export const ANSWERED_CALL_EVENT = "tern-answered-call";
