// omp transcripts (~/.omp/agent/sessions/*/*_<id>.jsonl): what the phone shows of a session.

import { closeSync, constants, fstatSync, lstatSync, openSync, statSync, type Stats } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, extname, isAbsolute, resolve, sep } from "node:path";
import { marked } from "marked";
import { arr, num, obj, str, type Obj } from "./json";
import { legacyAskHtml, parseAskForm, type AskField } from "./ask-form";
import { htmlImage } from "./html-image";
import { toolFacts } from "./tool-facts";

/** Only the tail of a transcript is read: older entries never reach the phone. */
const CHAT_TAIL_BYTES = 4 * 1024 * 1024;

/** `facts`: what the call's own output says, parsed when its shape is certain (lib/tool-facts.ts). */
export type ToolCall = { name: string; intent: string; error?: boolean; facts?: string };
/** omp's todo list after a `todo` call: phases of tasks (pending, in_progress, completed, blocked…). */
export type TodoPhase = { name: string; tasks: { content: string; status: string; blocker?: string }[] };
/**
 * An image the session saw, as a URL for <img>: omp keeps most bytes in ~/.omp/agent/blobs/<hash>
 * (served by /api/blob), and small ones inline in the transcript (sent as a data: URL).
 */
export type Img = { src: string };
export const INLINE_IMAGE_CHARS = 256 * 1024;
export type ChatEntry =
  /**
   * `via`: a prompt omp writes as a `custom_message`: `btw`, a `/btw` steer (omp ≥ 19.8.2 shows it as
   * `btw → main`); `skill`, a `/skill:` command, shown as typed; `guest`, a collab guest's prompt.
   */
  | { role: "user"; id: string; text: string; images: Img[]; via?: PromptVia; ts: number }
  /**
   * `block`: `<message timestamp>.<content index>`, as omp's stretch.ts names a text part; sent only
   * for text with `{{` (stretchtext markup), so the phone and the Tern pane share open stretches.
   */
  | { role: "assistant"; text: string; block?: string; imageSources?: Record<string, string>; ts: number }
  | { role: "tools"; calls: ToolCall[]; images: Img[]; todo: TodoPhase[] | null; ts: number }
  | AskEntry
  | { role: "turn"; ms: number; model: string; ts: number; files?: ChangedFile[] }
  | { role: "advisor"; notes: AdvisorNote[]; ts: number }
  /** omp rules injected mid-turn (TTSR); `text` is the rule body when omp wrote it to the transcript, else "". */
  | { role: "rule"; rules: InjectedRule[]; ts: number }
  /** omp's idle recap of the session (history.db), merged in by time; see lib/recaps.ts. */
  | { role: "recap"; text: string; ts: number }
  /** omp's cache-miss marker: the reply's prompt cache was rebuilt, `tokens` of prompt sent again in full. */
  | { role: "cacheMiss"; tokens: number; ts: number };
/**
 * An `ask` call (omp ≥ 18.18.3: one HTML form). `html` as the model wrote it, `fields` as omp's
 * dialog walks them, `question` the first field's; `answer` one `question: answer` line per field;
 * `images` the answer's pasted images (omp ≥ 18.21: a note's `[Image #N]`), present when it has any;
 * `legacy` when written as `questions[]`, which omp ≥ 19 turns into this form and omp 18 refuses.
 */
export type AskEntry = { role: "ask"; id: string; html: string; fields: AskField[]; question: string; answer: string | null; images?: Img[]; legacy?: true; ts: number };
/** A note from omp's advisor model: `Key:`/`Evidence:`/`Impact:`/`Fix:` lines. */
export type AdvisorNote = { advisor: string; severity: string; note: string };
type InjectedRule = { name: string; text: string };

export type PromptVia = "btw" | "skill" | "guest";
/** omp's prompts written as `custom_message` rows, by `customType`; omp counts them as prompts only when attributed to the user. */
const PROMPT_TYPES = new Map<string, PromptVia>([
  ["btw-inject", "btw"],
  ["skill-prompt", "skill"],
  ["collab-prompt", "guest"],
]);
/** The list's cheap test for a line that may hold one, before parsing it. */
const PROMPT_MARKS = [...PROMPT_TYPES.keys()].map((t) => `"customType":"${t}"`);

function promptVia(row: Obj): PromptVia | undefined {
  return row.type === "custom_message" && row.attribution === "user" ? PROMPT_TYPES.get(str(row.customType)) : undefined;
}

/** A row's message: an omp prompt row as the user message it stands for; undefined for rows that aren't messages. */
function messageOf(row: Obj): Obj | undefined {
  if (row.type === "message") return obj(row.message);
  const via = promptVia(row);
  if (!via) return undefined;
  // A skill row's content is the whole skill; what the user typed is its name and arguments.
  if (via !== "skill") return { role: "user", content: row.content };
  const d = obj(row.details);
  return { role: "user", content: `/skill:${str(d.name)}${str(d.args) ? ` ${str(d.args)}` : ""}` };
}

/** omp's non-interrupting rule reminder (ttsr-tool-reminder.md, ttsr-warning.md): tag line, preamble, blank line, rule body. */
const RULE_REMINDER = /<system-reminder reason="rule_violation" rule="([^"]+)"[^>]*>\n[^\n]*\n\n([\s\S]*?)\n*<\/system-reminder>/g;

/** Adds rules to the newest rule entry while nothing else was shown after it, else starts one. */
function noteRules(entries: ChatEntry[], rules: InjectedRule[], ts: number): void {
  const last = entries[entries.length - 1];
  const entry = last?.role === "rule" ? last : { role: "rule" as const, rules: [], ts };
  if (entry !== last) entries.push(entry);
  for (const rule of rules) {
    const known = entry.rules.find((r) => r.name === rule.name);
    if (!known) entry.rules.push(rule);
    else if (!known.text) known.text = rule.text;
  }
}

type Usage = { input: number; cacheRead: number; cacheWrite: number };
/** omp's threshold (tui/src/chat/cache-invalidation-marker.ts) for both the earlier read and the rewrite. */
const CACHE_MIN_TOKENS = 2048;

/** omp's cache-miss rule: the cache read before was rebuilt now; the tokens sent again, else null. */
function cacheMiss(prev: Usage | null, now: Usage): number | null {
  if (!prev || prev.cacheRead < CACHE_MIN_TOKENS || now.cacheRead > 0 || now.cacheWrite <= 0) return null;
  const tokens = now.cacheWrite + now.input;
  return tokens < CACHE_MIN_TOKENS ? null : tokens;
}

// `title` is eval's intent; `code` (its first line) only when a call carries nothing better.
const INTENT_KEYS = ["i", "title", "command", "path", "pattern", "query", "url", "description", "code"];

/** What a subagent hands back with `yield` when it is text (`data.result`, or `data` itself); "" otherwise. */
export function yieldText(args: Obj): string {
  const data = args.data;
  return (typeof data === "string" ? data : str(obj(data).result)).trim();
}

/** A tool call's one-line intent from its arguments ("" when it carries none), at most 160 chars. */
export function callIntent(args: Obj): string {
  const key = INTENT_KEYS.find((k) => typeof args[k] === "string");
  return key ? str(args[key]).trim().split("\n")[0].slice(0, 160) : "";
}

export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  return arr(content)
    .map(obj)
    .filter((p) => p.type === "text")
    .map((p) => str(p.text))
    .join("\n");
}

/**
 * What an ask's result says was answered: omp's `details.answers` as `question: answer` lines, each
 * followed by its `details.notes` (omp ≥ 18.18.8: a note on a chosen option) as `  Note on "option": text`
 * lines (`  Note: text` without an option), each under the one answer it belongs to (by name, or by
 * question when the answers carry no names); a timeout notes that omp took the form's own values;
 * else the result's text (cancelled, errors).
 */
function askAnswer(msg: Obj): string {
  const details = obj(msg.details);
  const answers = arr(details.answers).map(obj);
  if (!answers.length) return textOf(msg.content).trim();
  const notes = arr(details.notes)
    .map(obj)
    .map((n) => ({ name: str(n.name), question: str(n.question), option: str(n.option) || str(n.value), text: str(n.text).replace(/\s+/g, " ").trim() }))
    .filter((n) => n.text)
    .map((n) => ({ ...n, owner: answers.findIndex((a) => (n.name ? str(a.name) === n.name : !str(a.name) && str(a.question) === n.question)) }));
  const lines = answers.flatMap((a, i) => [
    `${str(a.question, str(a.name))}: ${str(a.answer) || "(no answer)"}`,
    ...notes.filter((n) => n.owner === i).map((n) => (n.option ? `  Note on "${n.option}": ${n.text}` : `  Note: ${n.text}`)),
  ]);
  return details.timedOut === true ? ["No answer in time; omp sent the form's own values", ...lines].join("\n") : lines.join("\n");
}

export const IMAGE_MIMES: Record<string, true> = { "image/png": true, "image/jpeg": true, "image/webp": true, "image/gif": true };

function imagesOf(content: unknown): Img[] {
  return arr(content)
    .map(obj)
    .filter((p) => p.type === "image" && IMAGE_MIMES[str(p.mimeType)] === true)
    .map((p) => {
      const data = str(p.data);
      const mime = str(p.mimeType);
      const hash = /^blob:sha256:([0-9a-f]{64})$/.exec(data)?.[1];
      if (hash) return { src: `/api/blob/${hash}?type=${encodeURIComponent(mime)}` };
      const inline = data.length <= INLINE_IMAGE_CHARS && /^[A-Za-z0-9+/]+=*$/.test(data);
      return { src: inline ? `data:${mime};base64,${data}` : "" };
    })
    .filter((i) => i.src);
}

const LOCAL_IMAGE_MAX_BYTES = 16 * 1024 * 1024;
const LOCAL_IMAGE_CACHE_BYTES = 64 * 1024 * 1024;
const LOCAL_IMAGE_CACHE_ENTRIES = 128;
const LOCAL_IMAGE_REFERENCES = 4096;
const IMAGE_EXTENSIONS: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };
type ImageReference = { stamp: string; hash: string; type: string };
type CachedImage = { type: string; bytes: Uint8Array<ArrayBuffer> };
const imageStamp = (st: Stats) => `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;

/** Check raster signatures, not just a filename that could contain HTML or an SVG. */
function rasterMime(bytes: Uint8Array<ArrayBuffer>): string {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length >= 24 && view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a &&
    view.getUint32(12) === 0x49484452 && view.getUint32(16) > 0 && view.getUint32(20) > 0) return "image/png";
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff &&
    bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9) return "image/jpeg";
  if (bytes.length >= 10 && view.getUint32(0) === 0x47494638 && (view.getUint16(4) === 0x3761 || view.getUint16(4) === 0x3961) &&
    view.getUint16(6, true) > 0 && view.getUint16(8, true) > 0) return "image/gif";
  if (bytes.length >= 16 && view.getUint32(0) === 0x52494646 && view.getUint32(8) === 0x57454250 &&
    view.getUint32(4, true) + 8 === bytes.length) return "image/webp";
  return "";
}

/**
 * Only image references in an authorized transcript enter this bounded, server-scoped cache.
 * The blob route serves these snapshots, never a request-supplied filesystem path.
 */
export class TranscriptImages {
  private references = new Map<string, ImageReference>();
  private images = new Map<string, CachedImage>();
  private pending = new Map<string, Promise<string | null>>();
  private bytes = 0;

  private remember(hash: string, image: CachedImage) {
    const previous = this.images.get(hash);
    if (previous) {
      this.images.delete(hash);
      this.bytes -= previous.bytes.byteLength;
    }
    while (this.images.size >= LOCAL_IMAGE_CACHE_ENTRIES || this.bytes + image.bytes.byteLength > LOCAL_IMAGE_CACHE_BYTES) {
      const oldest = this.images.entries().next().value;
      if (!oldest) break;
      this.bytes -= oldest[1].bytes.byteLength;
      this.images.delete(oldest[0]);
    }
    this.images.set(hash, image);
    this.bytes += image.bytes.byteLength;
  }

  async get(hash: string): Promise<CachedImage | undefined> {
    const cached = this.images.get(hash);
    if (cached) {
      this.images.delete(hash);
      this.images.set(hash, cached);
      return cached;
    }
    // A cache miss may reload only a path previously validated from assistant image markdown.
    for (const [path, reference] of this.references) {
      if (reference.hash !== hash) continue;
      const loaded = await this.read(path, reference.stamp, reference.type);
      if (!loaded || loaded.hash !== hash) continue;
      this.remember(hash, loaded.image);
      return loaded.image;
    }
  }

  private async read(path: string, stamp: string, type: string): Promise<{ hash: string; image: CachedImage } | null> {
    let fd: number | undefined;
    try {
      const current = lstatSync(path);
      if (!current.isFile() || imageStamp(current) !== stamp) return null;
      fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      const opened = fstatSync(fd);
      if (!opened.isFile() || imageStamp(opened) !== stamp) return null;
      const bytes = new Uint8Array(await Bun.file(fd).slice(0, LOCAL_IMAGE_MAX_BYTES + 1).arrayBuffer());
      if (bytes.length !== opened.size || imageStamp(fstatSync(fd)) !== stamp || rasterMime(bytes) !== type) return null;
      return { hash: createHash("sha256").update(bytes).digest("hex"), image: { type, bytes } };
    } catch {
      return null;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  private async source(path: string): Promise<string | null> {
    const type = IMAGE_EXTENSIONS[extname(path).toLowerCase()];
    if (!isAbsolute(path) || path.startsWith("//") || /[\0-\x1f]/.test(path) || !type) return null;
    try {
      const st = lstatSync(path);
      if (!st.isFile() || st.size === 0 || st.size > LOCAL_IMAGE_MAX_BYTES) return null;
      const stamp = imageStamp(st);
      let reference = this.references.get(path);
      if (reference?.stamp !== stamp) {
        const loaded = await this.read(path, stamp, type);
        if (!loaded) return null;
        reference = { stamp, hash: loaded.hash, type };
        this.remember(loaded.hash, loaded.image);
      }
      this.references.delete(path);
      if (this.references.size >= LOCAL_IMAGE_REFERENCES) {
        const oldest = this.references.keys().next().value;
        if (oldest !== undefined) this.references.delete(oldest);
      }
      this.references.set(path, reference);
      return `/api/blob/${reference.hash}?type=${encodeURIComponent(type)}`;
    } catch {
      // Missing, unreadable and unsupported files keep their original visibly broken reference.
      return null;
    }
  }

  /**
   * The local images `text`'s markdown embeds, as markdown images or lone `<img>` tags, as
   * `[href, file, /api/blob/… src]`. Absolute paths always; with `dir`, also relative ones
   * (`docs/shot.png`) resolved against it, as a README's are against its folder.
   */
  private async resolveAll(text: string, dir?: string, localDir?: string): Promise<[href: string, file: string, src: string][]> {
    const files = new Map<string, string>();
    marked.walkTokens(marked.lexer(text), (token) => {
      const href = token.type === "image" ? token.href : token.type === "html" ? htmlImage(token.text)?.src : undefined;
      const file = href && localImagePath(href, dir, localDir);
      if (file) files.set(href, file);
    });
    const found: [string, string, string][] = [];
    for (const [href, file] of files) {
      let work = this.pending.get(file);
      if (!work) {
        work = this.source(file);
        this.pending.set(file, work);
      }
      const src = await work;
      if (this.pending.get(file) === work) this.pending.delete(file);
      if (src) found.push([href, file, src]);
    }
    return found;
  }

  /** Whether `src` is still the blob URL indexed for `file`: later references may have evicted it. */
  private current(file: string, src: string): boolean {
    const reference = this.references.get(file);
    return !!reference && src === `/api/blob/${reference.hash}?type=${encodeURIComponent(reference.type)}`;
  }

  /**
   * `localDir`: the session's `local://` folder, where omp keeps the files a reply names `local://<name>`;
   * `cwd`: the session's folder, which relative image paths in a reply start from.
   */
  async attach(chat: { entries: ChatEntry[] }, localDir?: string, cwd?: string): Promise<{ entries: ChatEntry[] }> {
    // Each reply's images, kept as `[href, file, src]` for the recheck below: a `local://` href isn't its file's path.
    const files = new Map<Extract<ChatEntry, { role: "assistant" }>, [string, string, string][]>();
    for (const entry of chat.entries) {
      if (entry.role !== "assistant" || !/!|<img/i.test(entry.text)) continue;
      delete entry.imageSources;
      const found = await this.resolveAll(entry.text, cwd, localDir);
      if (found.length) files.set(entry, found);
    }
    // A single oversized transcript must not emit hashes already evicted from the authority index.
    for (const [entry, found] of files) {
      const current = found.filter(([, file, src]) => this.current(file, src));
      if (current.length) entry.imageSources = Object.fromEntries(current.map(([href, , src]) => [href, src]));
    }
    return chat;
  }

  /** An opened markdown file's embedded images: absolute paths, and paths relative to the file. */
  async doc(text: string, path: string): Promise<Record<string, string> | undefined> {
    if (!/!\[|<img/i.test(text)) return undefined;
    // Many references in one file must not emit hashes already evicted from the authority index.
    const found = (await this.resolveAll(text, dirname(path))).filter(([, file, src]) => this.current(file, src));
    return found.length ? Object.fromEntries(found.map(([href, , src]) => [href, src])) : undefined;
  }
}

/**
 * The file an image `href` names: `local://<name>` in `localDir`; without `dir`, an absolute path
 * as written; with `dir` (the reply's session folder, an opened file's folder), an absolute or
 * relative path, percent-decoded, its `?query`/`#fragment` dropped, relative ones against `dir`;
 * never a scheme, `//host` or `#…`.
 */
export function localImagePath(href: string, dir?: string, localDir?: string): string | null {
  if (localDir && href.startsWith("local://")) {
    try {
      const file = resolve(localDir, decodeURIComponent(href.slice("local://".length).replace(/[?#].*$/s, "")));
      // Only paths inside the session's folder as written: a lexical check, so a symlinked folder
      // in it can still lead elsewhere (as an absolute path in a reply may anyway).
      return file.startsWith(`${resolve(localDir)}${sep}`) ? file : null;
    } catch {
      return null;
    }
  }
  if (!dir) return isAbsolute(href) ? href : null;
  if (/^[/\\]{2}|^[#?]/.test(href) || (!isAbsolute(href) && /^[a-z][a-z0-9+.-]*:/i.test(href))) return null;
  try {
    return resolve(dir, decodeURIComponent(href.replace(/[?#].*$/s, "")));
  } catch {
    return null;
  }
}

/** The last `tailBytes` of a transcript as lines; a tail that starts mid-line drops that line. */
async function tailLines(path: string, tailBytes: number): Promise<string[]> {
  const file = Bun.file(path);
  const size = file.size;
  const start = Math.max(0, size - tailBytes);
  // Include the preceding byte: splitting then drops either an empty line or the partial row.
  const lines = (await file.slice(Math.max(0, start - 1), size).text()).split("\n");
  if (start > 0) lines.shift(); // partial line
  return lines;
}

/**
 * The chat on a session's active path, newest `limit` entries. `leaf` is the session's current
 * leaf as its bridge reports it ("" when unknown, "-" when rewound past the first prompt).
 */
export async function readChatFile(path: string, leaf: string, limit: number, tailBytes = CHAT_TAIL_BYTES): Promise<{ entries: ChatEntry[] }> {
  return parseChat(await tailLines(path, tailBytes), leaf, limit);
}

/** A tool call without a result; `args` null when it is only a guess among several such calls (see {@link pendingCall}). */
export type PendingCall = { id: string; name: string; args: Obj | null };

/**
 * A tool call that has no result yet, from transcript lines: the one with `id`, or with "" the
 * newest one that isn't an `ask` (what an approval from an extension that names none waits on),
 * without its arguments when other such calls lack a result too: any of them may be the one asked about.
 * omp writes the assistant message before it runs (or asks to run) its calls.
 */
export function pendingCall(lines: string[], id: string): PendingCall | null {
  const calls = new Map<string, PendingCall>();
  for (const line of lines) {
    if (!line.includes('"toolCall"') && !line.includes('"toolResult"')) continue;
    let msg: Obj;
    try {
      msg = obj(obj(JSON.parse(line)).message);
    } catch {
      continue;
    }
    if (msg.role === "toolResult") calls.delete(str(msg.toolCallId));
    else if (msg.role === "assistant")
      for (const part of arr(msg.content).map(obj))
        if (part.type === "toolCall" && str(part.id)) calls.set(str(part.id), { id: str(part.id), name: str(part.name), args: obj(part.arguments) });
  }
  if (id) return calls.get(id) ?? null;
  const open = [...calls.values()].filter((c) => c.name !== "ask");
  const newest = open.at(-1);
  return newest ? { ...newest, args: open.length > 1 ? null : newest.args } : null;
}

/** {@link pendingCall} on a transcript file's tail. */
export async function readPendingCall(path: string, id: string): Promise<PendingCall | null> {
  return pendingCall(await tailLines(path, CHAT_TAIL_BYTES), id);
}

/** A turn that ended on an error: the assistant message's entry id, time, provider, and omp's `errorMessage`. */
export type ErrorStop = { id: string; ts: number; provider: string; error: string };

/**
 * The error a session's active path ends on: its newest message is an assistant message that
 * stopped with `stopReason: "error"`. Null when that message ended otherwise, or a prompt or tool
 * result came after it; undefined when the lines don't reach the leaf or the message (a tail that
 * starts later), so nothing is known. `leaf` as for {@link parseChat}. Walks back from the end,
 * parsing only the rows on the path.
 */
export function lastStop(lines: string[], leaf: string): ErrorStop | null | undefined {
  if (leaf === "-") return null;
  let want = leaf;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (want && !lines[i].includes(`"id":"${want}"`)) continue;
    let row: Obj;
    try {
      row = obj(JSON.parse(lines[i]));
    } catch {
      continue;
    }
    const id = str(row.id);
    if (!id || (want && id !== want)) continue;
    // omp's prompt rows (a `/btw` steer, a skill, a guest's prompt) are prompts too: the turn they start is past the error.
    const msg = messageOf(row);
    if (msg && (msg.role === "assistant" || msg.role === "user" || msg.role === "toolResult")) {
      const error = str(msg.errorMessage);
      if (msg.role !== "assistant" || msg.stopReason !== "error" || !error) return null;
      return { id, ts: Date.parse(str(row.timestamp)) || num(msg.timestamp), provider: str(msg.provider), error };
    }
    // Rows that aren't a turn's messages (model changes, custom entries, notes) lead on to their parent.
    want = str(row.parentId);
    if (!want) return null;
  }
  return want ? undefined : null;
}

/** A tail that holds an errored message and the rows after it; the whole chat tail when it doesn't reach the leaf. */
const STOP_TAIL_BYTES = 512 * 1024;

/** {@link lastStop} on a transcript file's tail: a short one first, then the chat's longer one when that doesn't reach the leaf. */
export async function readLastStop(path: string, leaf: string): Promise<ErrorStop | null | undefined> {
  const short = lastStop(await tailLines(path, STOP_TAIL_BYTES), leaf);
  if (short !== undefined || Bun.file(path).size <= STOP_TAIL_BYTES) return short;
  return lastStop(await tailLines(path, CHAT_TAIL_BYTES), leaf);
}

/** A file a turn's edit/write/ast_edit calls changed; line counts are null when the transcript doesn't tell. */
export type ChangedFile = { path: string; added: number | null; removed: number | null };

const VIRTUAL_PATH = /^[a-z][a-z0-9+.-]*:\/\//i;

/** Added and removed lines of omp's numbered diff (`+12|…`, `-12|…`); null without one. */
function diffCounts(diff: unknown): { added: number | null; removed: number | null } {
  if (typeof diff !== "string" || !diff) return { added: null, removed: null };
  let added = 0;
  let removed = 0;
  for (const line of diff.split("\n")) {
    if (/^\+\s*\d+\|/.test(line)) added++;
    else if (/^-\s*\d+\|/.test(line)) removed++;
  }
  return { added, removed };
}

/**
 * `abs` as the turn shows it: relative to `cwd` when inside it, else the argument path it ends
 * with (the agent's own relative spelling), else as is. Null for virtual paths (`local://`, `xd://`).
 */
function shownPath(abs: string, named: string[], cwd: string): string | null {
  if (!abs || VIRTUAL_PATH.test(abs)) return null;
  if (cwd && abs.startsWith(`${cwd}/`)) return abs.slice(cwd.length + 1);
  const arg = named.map((p) => p.replace(/^\.\//, "")).find((p) => !isAbsolute(p) && (abs === p || abs.endsWith(`/${p}`)));
  return arg ?? abs;
}

/** The files one successful edit/write/ast_edit result changed. */
function changedFiles(name: string, args: Obj, details: Obj, cwd: string): ChangedFile[] {
  // Hashline `[PATH#TAG]` section headers, else `path`: the paths as the agent wrote them.
  const headers = [...str(args.input).matchAll(/^\[(.+?)#[0-9A-Fa-f]{4}\]$/gm)].map((m) => m[1].trim());
  const named = headers.length ? headers : str(args.path) ? [str(args.path)] : [];
  // A virtual path (`local://`, `xd://`) names no project file, and its result comes back resolved
  // to the file behind it: known by the name the path ends with. The call's other files still count.
  const virtual = named.filter((p) => VIRTUAL_PATH.test(p)).map((p) => `/${p.replace(VIRTUAL_PATH, "")}`);
  if (name === "write") {
    // A write may replace a file whole: its content's length isn't the lines it changed.
    const abs = str(details.resolvedPath) || named[0] || "";
    const path = virtual.some((v) => abs.endsWith(v)) ? null : shownPath(abs, named, cwd);
    return path ? [{ path, added: null, removed: null }] : [];
  }
  const results = details.perFileResults ? arr(details.perFileResults).map(obj) : [details];
  const files = results
    .filter((r) => r.isError !== true && str(r.path) && !virtual.some((v) => str(r.path).endsWith(v)))
    .map((r) => ({ path: str(r.path), ...diffCounts(r.diff) }));
  // Without a path in the result (older omp, ast_edit), the arguments name the files; counts unknown.
  const found = files.length ? files : named.map((path) => ({ path, added: null, removed: null }));
  return found.flatMap((f) => {
    const path = shownPath(f.path, named, cwd);
    return path ? [{ ...f, path }] : [];
  });
}

/** Two line counts together; unknown when either is. */
function addCounts(a: number | null, b: number | null): number | null {
  return a === null || b === null ? null : a + b;
}

export function parseChat(lines: string[], leaf: string, limit: number): { entries: ChatEntry[] } {
  const entries: ChatEntry[] = [];
  const callsById = new Map<string, ToolCall>();
  const groupByCall = new Map<string, Extract<ChatEntry, { role: "tools" }>>();
  const fileCalls = new Map<string, { name: string; args: Obj }>();
  // Calls whose output may carry facts: bash and grep, until their result arrives.
  const factCalls = new Map<string, Obj>();
  // Their results, parsed once the window is known: only for the calls it shows.
  const factsOf = new Map<ToolCall, () => string>();
  // Files the running turn changed, by shown path, in first-change order.
  const turnFiles = new Map<string, ChangedFile>();
  let cwd = "";
  const asksById = new Map<string, AskEntry>();
  // The file is a tree: a rewind leaves the abandoned path in place and continues from an
  // earlier entry. Only the active path shows, walked back from the leaf: the session's own
  // (its bridge knows it, even before anything is appended after a rewind), else the last line.
  const rows = lines.flatMap((line) => {
    try {
      return [obj(JSON.parse(line))];
    } catch {
      return [];
    }
  });
  const parentOf = new Map(rows.filter((r) => str(r.id)).map((r) => [str(r.id), str(r.parentId)]));
  // `-`: rewound past the first prompt, nothing is on the path. Older extensions send no leaf.
  let id = leaf === "-" ? "" : leaf || str(rows.findLast((r) => parentOf.has(str(r.id)))?.id);
  const active = new Set<string>();
  for (; parentOf.has(id) && !active.has(id); id = parentOf.get(id) ?? "") active.add(id);
  // A turn runs from a user prompt to the assistant message that stops without calling tools.
  let turnStart: number | null = null;
  // When the last prompt came: an advisor note after the turn ended reopens it from there.
  let promptAt: number | null = null;
  // Every cache miss, as Tern marks them live: omp's reload hides the ones after a compaction, a
  // model switch or a plan-mode toggle, but those still resend the whole prompt.
  let lastUsage: Usage | null = null;
  for (const row of rows) {
    if (row.type === "session" && str(row.cwd)) cwd = str(row.cwd).replace(/\/+$/, "");
    const advisor = row.type === "custom_message" && row.customType === "advisor";
    const injection = row.type === "ttsr_injection";
    const message = messageOf(row);
    if ((!advisor && !injection && !message) || !active.has(str(row.id))) continue;
    const msg = message ?? {};
    const ts = Date.parse(str(row.timestamp)) || num(msg.timestamp);
    if (advisor) {
      const notes = arr(obj(row.details).notes)
        .map(obj)
        .map((n) => ({ advisor: str(n.advisor), severity: str(n.severity, "note"), note: str(n.note).trim() }))
        .filter((n) => n.note);
      if (notes.length) entries.push({ role: "advisor", notes, ts });
      // The agent answers the note in the same turn; its stop marks the turn's end again.
      if (turnStart === null && promptAt !== null) turnStart = promptAt;
      continue;
    }
    if (injection) {
      const rules = arr(row.injectedRules).map((name) => ({ name: str(name), text: "" })).filter((r) => r.name);
      if (rules.length) noteRules(entries, rules, ts);
      continue;
    }
    if (msg.role === "developer") {
      // The rule body arrives after the tool result it rode on; fill the name its injection row showed.
      const rules = [...textOf(msg.content).matchAll(RULE_REMINDER)].map((m) => ({ name: m[1], text: m[2].trim() }));
      for (const rule of rules) {
        const shown = entries.findLast((e): e is Extract<ChatEntry, { role: "rule" }> => e.role === "rule" && e.rules.some((r) => r.name === rule.name && !r.text));
        const target = shown?.rules.find((r) => r.name === rule.name && !r.text);
        if (target) target.text = rule.text;
        else noteRules(entries, [rule], ts);
      }
      continue;
    }
    if (msg.role === "user") {
      const text = textOf(msg.content).trim();
      const images = imagesOf(msg.content);
      const via = promptVia(row);
      if (text || images.length) entries.push({ role: "user", id: str(row.id), text, images, ...(via && { via }), ts });
      // A steer mid-run keeps the run's changed files: the turn's end lists them all. Files only
      // gather while a turn runs and its end clears them, so a prompt has nothing else to drop.
      turnStart = ts;
      promptAt = ts;
    } else if (msg.role === "assistant") {
      const u = obj(msg.usage);
      const usage = { input: num(u.input), cacheRead: num(u.cacheRead), cacheWrite: num(u.cacheWrite) };
      const missed = cacheMiss(lastUsage, usage);
      if (missed) entries.push({ role: "cacheMiss", tokens: missed, ts });
      if (usage.input + usage.cacheRead + usage.cacheWrite > 0) lastUsage = usage;
      for (const [index, part] of arr(msg.content).map(obj).entries()) {
        const text = str(part.text);
        if (part.type === "text" && text.trim()) {
          entries.push(text.includes("{{") ? { role: "assistant", text, block: `${num(msg.timestamp)}.${index}`, ts } : { role: "assistant", text, ts });
        }
        if (part.type !== "toolCall") continue;
        const args = obj(part.arguments);
        // omp ≥ 19 still takes an ask written as `questions[]`, turned into a form the same way.
        const legacy = part.name === "ask" && typeof args.html !== "string" ? legacyAskHtml(args.questions) : undefined;
        const html = part.name === "ask" && typeof args.html === "string" ? args.html : legacy;
        if (html !== undefined) {
          const fields = parseAskForm(html);
          const question = fields.find((f) => f.name)?.question ?? "";
          const ask: AskEntry = { role: "ask", id: str(part.id), html, fields, question, answer: null, ts, ...(legacy ? { legacy: true } : {}) };
          asksById.set(ask.id, ask);
          entries.push(ask);
          continue;
        }
        // A subagent's final answer: its parent reads it, so the chat shows it as the reply.
        const result = part.name === "yield" ? yieldText(args) : "";
        if (result) {
          entries.push({ role: "assistant", text: result, ts });
          continue;
        }
        if (part.name === "edit" || part.name === "write" || part.name === "ast_edit") fileCalls.set(str(part.id), { name: str(part.name), args });
        if (part.name === "bash" || part.name === "grep") factCalls.set(str(part.id), args);
        const call: ToolCall = { name: str(part.name), intent: callIntent(args) };
        callsById.set(str(part.id), call);
        const last = entries[entries.length - 1];
        const group = last?.role === "tools" ? last : { role: "tools" as const, calls: [], images: [], todo: null, ts };
        if (group !== last) entries.push(group);
        group.calls.push(call);
        groupByCall.set(str(part.id), group);
      }
      if (turnStart !== null && msg.stopReason !== "toolUse") {
        const files = [...turnFiles.values()];
        entries.push({ role: "turn", ms: ts - turnStart, model: str(msg.model), ts, ...(files.length ? { files } : {}) });
        turnStart = null;
        turnFiles.clear();
      }
    } else if (msg.role === "toolResult") {
      const ask = asksById.get(str(msg.toolCallId));
      // omp 18.18.3–18.x refuses an ask written as `questions[]`: it stays the failed call it was.
      if (ask?.legacy && msg.isError === true) entries[entries.indexOf(ask)] = { role: "tools", calls: [{ name: "ask", intent: "", error: true }], images: [], todo: null, ts: ask.ts };
      else if (ask) {
        ask.answer = askAnswer(msg) || "answered";
        const images = imagesOf(msg.content);
        if (images.length) ask.images = images;
      }
      const call = callsById.get(str(msg.toolCallId));
      if (call && msg.isError === true) call.error = true;
      const factArgs = factCalls.get(str(msg.toolCallId));
      factCalls.delete(str(msg.toolCallId));
      if (call && factArgs) factsOf.set(call, () => toolFacts(call.name, factArgs, textOf(msg.content), obj(msg.details), msg.isError === true));
      const fileCall = fileCalls.get(str(msg.toolCallId));
      fileCalls.delete(str(msg.toolCallId));
      if (fileCall && msg.isError !== true && turnStart !== null)
        for (const f of changedFiles(fileCall.name, fileCall.args, obj(msg.details), cwd)) {
          const had = turnFiles.get(f.path);
          turnFiles.set(f.path, had ? { path: f.path, added: addCounts(had.added, f.added), removed: addCounts(had.removed, f.removed) } : f);
        }
      const group = groupByCall.get(str(msg.toolCallId));
      group?.images.push(...imagesOf(msg.content));
      // The list as this call left it; a group keeps the newest.
      const phases = arr(obj(msg.details).phases).map(obj);
      if (group && msg.toolName === "todo" && phases.length)
        group.todo = phases.map((p) => ({
          name: str(p.name),
          tasks: arr(p.tasks)
            .map(obj)
            .map((t) => ({ content: str(t.content), status: str(t.status, "pending"), ...(t.blocker ? { blocker: str(t.blocker) } : {}) })),
        }));
    }
  }
  const shown = entries.slice(-limit);
  for (const entry of shown)
    if (entry.role === "tools")
      for (const call of entry.calls) {
        const facts = factsOf.get(call)?.();
        if (facts) call.facts = facts;
      }
  return { entries: shown };
}

/** What the list shows of a transcript, scanned from where the previous scan stopped. */
export type Facts = { offset: number; lastPrompt: string; lastTurn: number; lastActivity: number };
const factFiles = new WeakMap<Facts, Stats>();
const NEWLINE = 0x0a;

/**
 * Scans from `prev` without mutating it: concurrent readers may share the cached snapshot.
 * Starts over on the tail if the file was replaced, shrank, or changed without growing.
 */
export async function scanFacts(path: string, prev: Facts | undefined, tailBytes = CHAT_TAIL_BYTES): Promise<Facts> {
  const file = Bun.file(path);
  const st = statSync(path, { throwIfNoEntry: false });
  const size = st?.size ?? 0;
  const previous = prev && factFiles.get(prev);
  const fresh = !previous || !st || st.dev !== previous.dev || st.ino !== previous.ino ||
    size < previous.size || (size === previous.size && st.mtimeMs !== previous.mtimeMs);
  const facts = !prev || fresh ? { offset: Math.max(0, size - tailBytes), lastPrompt: "", lastTurn: 0, lastActivity: 0 } : { ...prev };
  if (size > facts.offset) {
    const start = fresh && facts.offset > 0 ? facts.offset - 1 : facts.offset;
    const bytes = new Uint8Array(await file.slice(start, size).arrayBuffer());
    const end = bytes.lastIndexOf(NEWLINE) + 1; // a line still being written waits for the next scan
    const lines = new TextDecoder().decode(bytes.subarray(0, end)).split("\n");
    if (start < facts.offset) lines.shift(); // discard the preceding byte or partial row
    for (const line of lines) {
      const steer = line.startsWith('{"type":"custom_message"') && PROMPT_MARKS.some((m) => line.includes(m));
      if (!steer && !line.startsWith('{"type":"message"')) continue;
      let row: Obj;
      try {
        row = obj(JSON.parse(line));
      } catch {
        continue;
      }
      const msg = messageOf(row);
      if (!msg) continue;
      const ts = Date.parse(str(row.timestamp)) || num(msg.timestamp);
      facts.lastActivity = Math.max(facts.lastActivity, ts);
      if (msg.role !== "user") continue;
      // Any prompt starts a turn (an image-only one too); only text replaces the shown prompt.
      facts.lastTurn = ts;
      const text = textOf(msg.content).replace(/\s+/g, " ").trim();
      if (text) facts.lastPrompt = text.slice(0, 300);
    }
    facts.offset = Math.max(facts.offset, start + end);
  }
  if (st) factFiles.set(facts, st);
  return facts;
}

/** A recap written before the session's last turn describes an earlier exchange. */
export function recapStale(recap: { createdAt: number } | undefined, lastTurn: number): boolean {
  // `created_at` holds whole seconds, so it may trail the turn by one.
  return !!recap && (recap.createdAt + 1) * 1000 < lastTurn;
}
