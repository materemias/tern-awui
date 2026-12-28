// tern-mobile: a phone-sized control surface for the Tern panes on this machine.
// Reads blocks from `tern ls --json`, omp transcripts from omp's sessions folder and recaps
// from its history.db (see lib/paths.ts for where omp keeps them); writes input with `tern send`.
// omp sessions running the tern-mobile extension also connect to /bridge: they stream their
// prompt draft, model and busy state, and take drafts and model picks from the phone.
// Listens on loopback only and has no authentication of its own: whoever reaches the port controls
// the panes. Protecting it is the job of what sits in front (loopback only, Tailscale Serve, another
// authenticating proxy). Built in: a Host check against DNS rebinding, a custom header on POSTs, the
// bridge token, and an optional Tailscale login allowlist (TERN_AWUI_ALLOW).

import { Database } from "bun:sqlite";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { readFile } from "node:fs/promises";
import type { Server, ServerWebSocket, Subprocess } from "bun";
import webpush, { type PushSubscription, type RequestOptions } from "web-push";
import { arr, num, obj, str, type Obj } from "./lib/json";
import { IMAGE_MIMES, TranscriptImages, readChatFile, readLastStop, readPendingCall, recapStale, scanFacts, type ChatEntry, type ErrorStop, type Facts } from "./lib/transcript";
import { countSubagents, isTranscript, listSubagents, subagentDir, subagentFile, validSubagentName, type Subagent, type SubagentFacts } from "./lib/subagents";
import { readBtwHistory } from "./lib/btw-history";
import { compactAtPercent, type Compaction } from "./lib/compaction";
import { forgetRepos, repoOf } from "./lib/git";
import { queryRecaps, querySessionRecaps, recapMark, withRecaps } from "./lib/recaps";
import { answerSteps, appliedAfter, KEYS, promptImages, type Applied, type PromptImage } from "./lib/input";
import { approvalQuestion, denyReason, emptyState, foldVoice, listChanged, parseBridgeState, PROTOCOL, STRETCH_BLOCK, type ApprovalView, type BridgeState, type Caps, type ContextUse, type Job, type Voice } from "./lib/bridge-state";
import { extensionCheck, offersCommand, sessionMismatch, type InstallStatus, type Mismatch } from "./lib/extension-check";
import { claudeDir, codexDir, configDir, docIcon, installedExtension, migrateConfigDir, ompDataDir, ternNotesDir } from "./lib/paths";
import { ensureToken, sameToken } from "./lib/auth";
import { recentProjects } from "./lib/projects";
import { closedSessions, IdList, openableFolder, resumableCwd } from "./lib/closed";
import { splitTitle } from "./lib/title";
import { otherSessions } from "./lib/other-agents";
import { CLOSED_AGENTS, type ClosedAgent } from "./lib/search";
import { rowKeys, statePatch } from "./lib/state-patch";
import { chatKeys, chatUpdate, type ChatKeys } from "./lib/chat-patch";
import { plainText, vapidSubject } from "./lib/push";
import { voiceContext } from "./lib/voice-context";
import { WAITING_BATCH_MS, WaitingWatch } from "./lib/waiting";
import { companions } from "./lib/companions";
import { blockOf, onMe, rowId, WAITING_ACTIONS, type OnMe } from "./lib/waiting-view";
import { writePrivateFile } from "./lib/private-file";
import { callRefusal, clockTime, DEFAULT_CALL_RULES, isMissedOutcome, MISSED_KEEP_MS, MISSED_MAX, parseCallHistory, parseCallRules, parseMissedCalls, withCall, type MissedCall, type MissedCallView } from "./lib/call-rules";
import { fcmSender, parseServiceAccount, type FcmMessage, type FcmSend } from "./lib/fcm";
import { ANDROID_PACKAGE, firebaseOptions } from "./lib/firebase-config";
import { CONTINUE_AFTER_MS, CONTINUE_TEXT, limitKind, resetFromMessage, resetFromUsage, type LimitView } from "./lib/usage-limit";
import { githubRelease, UpdateCheck, type Release, type Update } from "./lib/update-check";
import { watchDesk, type Presence } from "./lib/presence";
import { version as VERSION } from "./package.json";

const DOC_MAX_BYTES = 512 * 1024;
/** This checkout. The phone shows it in the command that (re)installs the extension. */
const REPO = import.meta.dir;
/** The list is rebuilt on events (Tern, bridges, history.db); this is only the cache's backstop. */
const STATE_TTL_MS = 15_000;
/** Events arriving within this window share one rebuild. */
const STATE_BATCH_MS = 150;
/** Open streams recheck everything this often, in case an event was missed. */
const SAFETY_MS = 15_000;
const PING_MS = 12_000;
const TERN_EVENTS_RETRY_MS = 2000;
const ROLES_TTL_MS = 5 * 60_000;
/** The Tern plugin's answer on which parked panes this window can bring back is asked again after this long, though nothing parked changed. */
const DECKS_TTL_MS = 60_000;
const SCREEN_LINES = 160;
/** Sessions the new-omp sheet's Closed tab lists. */
const CLOSED_LIMIT = 100;
/** Screen polls: shells echo typing, so they go faster than an omp's Raw screen. */
const SCREEN_POLL_MS = { terminal: 450, agent: 1200 };
/** A browser block's screenshot: a full-page capture costs Tern a moment, and a phone reads a page slower than a shell. */
const PAGE_POLL_MS = 10_000;
/** Which browser blocks Tern's window can capture is asked again after this long, though the pages didn't change. */
const PAGES_TTL_MS = 60_000;
/** How long a hibernated pane's omp gets to resume and connect once something is sent to it. */
const WAKE_MS = 30_000;
const BRIDGE_REPLY_MS = 2000;
/** omp signals a voice call to OpenAI and opens its control socket before it answers. */
const VOICE_START_MS = 30_000;
/** A voice call nobody watches (the phone closed without hanging up) ends after this long. */
const VOICE_ORPHAN_MS = 30_000;
/** A phone's voice call starts with the session's recent conversation; a transcript slower than this starts it without. */
const VOICE_CONTEXT_MS = 1000;
/** A WebRTC offer is a few KB; anything far bigger isn't one. */
const MAX_SDP = 64 * 1024;
/** A finish is reported only if the session stays idle this long (no follow-up turn). */
const DONE_SETTLE_MS = 3000;
/** No keyboard or mouse input for this long: the user has left the desktop, and held notifications go out. */
const AWAY_AFTER_MS = 2 * 60_000;
/** `TERN_AWUI_PROJECTS` gets this long to print its folders. */
const PROJECTS_TIMEOUT_MS = 5000;
/** How often a park or unpark rechecks Tern's list for the moved pane, ten times. */
const PARK_POLL_MS = 150;
/** An answer's pause between its key steps, letting omp open the prompt or the next tab before more input. */
const ANSWER_STEP_MS = 150;
/** `sterna_waiting.py` takes its lock before it answers; a `tick` holds it only briefly. */
const WAITING_TIMEOUT_MS = 10_000;
/** Longest prompt or draft the API takes (characters). */
const MAX_TEXT = 1_000_000;
/** Longest `call_user` reason kept (characters): a few spoken sentences. */
const CALL_REASON_MAX = 2000;
/** A phone's id for one prompt it sends (a UUID): a resend after a failed send carries the same one. */
const SEND_ID = /^[A-Za-z0-9-]{1,64}$/;
/** A send that succeeded is remembered this long by its id, so a resend does nothing; the newest this many. */
const SENT_TTL_MS = 10 * 60_000;
const SENT_MAX = 500;
/** Scheduled continues kept at most; the oldest set goes first. */
const CONTINUES_MAX = 100;
/** A continue not sent this long after its time (omp gone, or every try failed) is dropped. */
const CONTINUE_LATE_MS = 60 * 60_000;
/** A due continue that couldn't go (omp didn't take it, its transcript unreadable) tries again after this. */
const CONTINUE_RETRY_MS = 30_000;
/** setTimeout's longest delay (about 24.8 days); a later continue is timed in steps. */
const TIMER_MAX_MS = 2 ** 31 - 1;
/** What the server says when a pane's extension predates `keepDraft` sends (protocol 6). */
const OLD_EXTENSION = "this omp runs an older tern-mobile extension: restart omp to load the new one";
/** `omp usage` asks every provider's API: a provider's answer serves a minute, and gets this long. */
const USAGE_TTL_MS = 60_000;
const USAGE_TIMEOUT_MS = 10_000;
/** Only this origin's scripts, styles and images (plus data:/blob:): agent markdown can't make the app fetch a URL that leaks data. */
export const CSP = "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

export type ServerOptions = {
  /** Configuration (TERN_AWUI_*, omp and Tern locations) and the environment of tern, omp and the projects command. */
  env?: Record<string, string | undefined>;
  home?: string;
  /** The built app; this checkout's dist/ by default. */
  dist?: string;
  /** Delivers one Web Push message; web-push's by default. */
  sendNotification?: (subscription: PushSubscription, payload: string, options: RequestOptions) => Promise<unknown>;
  /** Sends one FCM message to a phone (call rings and stops); FCM v1 with the config dir's service account by default. */
  sendFcm?: FcmSend;
  /** How long after a usage limit resets a scheduled continue goes, so it doesn't race the provider's clock; a minute by default. */
  continueAfterMs?: number;
  /** The time usage limits and scheduled continues are judged by; the real clock by default. */
  now?: () => number;
  /** Shorter waits for tests; production uses the defaults above. */
  timings?: Partial<ServerTimings>;
  /** Asks for tern-awui's latest release; GitHub's by default, none with `TERN_AWUI_UPDATE_CHECK=off`. */
  latestRelease?: () => Promise<Release>;
  /**
   * Reports when the user comes to the desktop or leaves it, and returns its stop; until the first
   * report they count as away, unless the last server left something held. The desktop's idle state
   * by default, none with `TERN_AWUI_NOTIFY=always`.
   */
  presence?: (report: (p: Presence) => void) => () => void;
};

/** The waits a test may shorten so it doesn't sit through production's. */
export type ServerTimings = { answerStepMs: number; bridgeReplyMs: number; doneSettleMs: number; parkPollMs: number; projectsTimeoutMs: number; stateBatchMs: number; ternEventsRetryMs: number; waitingBatchMs: number; wakeMs: number };

export type ServerHandle = {
  port: number;
  /** Allowed Tailscale logins; empty: no login check. */
  allow: string[];
  /** How many notifications wait for the user to leave the desktop. */
  held(): number;
  /** Closes the listener, streams and bridges and stops following Tern. */
  stop(): Promise<void>;
};

export function startServer(options: ServerOptions = {}): ServerHandle {
  const env = options.env ?? process.env;
  const HOME = options.home ?? homedir();
  const timings: ServerTimings = { answerStepMs: ANSWER_STEP_MS, bridgeReplyMs: BRIDGE_REPLY_MS, doneSettleMs: DONE_SETTLE_MS, parkPollMs: PARK_POLL_MS, projectsTimeoutMs: PROJECTS_TIMEOUT_MS, stateBatchMs: STATE_BATCH_MS, ternEventsRetryMs: TERN_EVENTS_RETRY_MS, waitingBatchMs: WAITING_BATCH_MS, wakeMs: WAKE_MS, ...options.timings };
  migrateConfigDir(HOME, env);
  const CONFIG_DIR = configDir(env, HOME);

  const PORT = Number(env.TERN_AWUI_PORT ?? 4380);
  /** Optional: when set, every request (but the bridge) needs one of these in `Tailscale-User-Login`. */
  const ALLOW = (env.TERN_AWUI_ALLOW ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  /**
   * Host names this server answers to. Any other `Host` is refused: a web page that rebinds its own
   * name to 127.0.0.1 would otherwise count as same-origin and could set every header.
   */
  const HOSTS = new Set(
    ["localhost", "127.0.0.1", "[::1]", ...(env.TERN_AWUI_HOSTS ?? "").split(",")]
      .map((h) => h.trim().toLowerCase().replace(/\.$/, ""))
      .filter(Boolean),
  );
  const OMP_DATA = ompDataDir(env, HOME, process.platform);
  const SESSIONS_DIR = join(OMP_DATA, "sessions");
  const HISTORY_DB = join(OMP_DATA, "history.db");
  const BLOBS_DIR = join(OMP_DATA, "blobs");
  const NOTES_DIR = ternNotesDir(env, HOME, process.platform);
  const CLAUDE_DIR = claudeDir(env, HOME);
  const CODEX_DIR = codexDir(env, HOME);
  /** A command printing one folder per line; `.py` runs with python3. Unset: lib/projects.ts. */
  const PROJECTS_SCRIPT = env.TERN_AWUI_PROJECTS ?? "";
  const DIST = options.dist ?? fileURLToPath(new URL("./dist/", import.meta.url));

  /** Where omp loads the extension from, and the checkout's file it should be (or link to). */
  const INSTALLED_EXTENSION = installedExtension(env, HOME);
  const extension = extensionCheck(INSTALLED_EXTENSION, join(REPO, "omp-extension", "tern-mobile.ts"));

  const BRIDGE_TOKEN = ensureToken(join(CONFIG_DIR, "bridge-token"));
  /** Every session a pane's omp reported, and those dismissed from the new-omp sheet's Closed tab. */
  const seen = new IdList(join(CONFIG_DIR, "closed-seen.json"), 2000);
  const dismissed = new IdList(join(CONFIG_DIR, "closed-dismissed.json"), 1000);
  /** Set by `stop`: background loops and late callbacks end. */
  let stopped = false;

  // ---------- web push ----------

  const VAPID_FILE = join(CONFIG_DIR, "vapid.json");
  const PUSH_FILE = join(CONFIG_DIR, "push.json");

  /**
   * The VAPID keys, made on first start. Keys that don't load (a file cut off by a crash) are
   * replaced, and the subscriptions made for them dropped: the push service refuses them under
   * new keys, and each phone that chose *on* subscribes again on its next check.
   */
  function loadVapid(): { publicKey: string; privateKey: string } {
    if (existsSync(VAPID_FILE)) {
      try {
        const v = obj(JSON.parse(readFileSync(VAPID_FILE, "utf8")));
        const publicKey = str(v.publicKey);
        const privateKey = str(v.privateKey);
        // P-256: a 65-byte uncompressed public point and a 32-byte private scalar.
        if (Buffer.from(publicKey, "base64url").length === 65 && Buffer.from(privateKey, "base64url").length === 32) return { publicKey, privateKey };
      } catch {}
      console.error(`${VAPID_FILE} is unreadable: new push keys, phones subscribe again`);
      writePrivateFile(PUSH_FILE, "[]");
    }
    const keys = webpush.generateVAPIDKeys();
    writePrivateFile(VAPID_FILE, JSON.stringify(keys));
    return keys;
  }
  const VAPID = loadVapid();
  const vapidDetails = { subject: vapidSubject(env, ALLOW), publicKey: VAPID.publicKey, privateKey: VAPID.privateKey };
  // Checks the subject and keys at startup; each send names this server's keys itself.
  webpush.setVapidDetails(vapidDetails.subject, vapidDetails.publicKey, vapidDetails.privateKey);
  const sendNotification = options.sendNotification ?? ((sub, payload, opts) => webpush.sendNotification(sub, payload, opts));

  /** Saved subscriptions; an unreadable file (cut off by a crash) starts over with none. */
  const pushSubs = new Map<string, PushSubscription>();
  if (existsSync(PUSH_FILE))
    try {
      for (const s of arr(JSON.parse(readFileSync(PUSH_FILE, "utf8")))) pushSubs.set(str(obj(s).endpoint), s as PushSubscription);
    } catch {
      console.error(`${PUSH_FILE} is unreadable: phones subscribe again`);
    }
  function savePushSubs() {
    writePrivateFile(PUSH_FILE, JSON.stringify([...pushSubs.values()]));
  }

  /** Tells every subscribed browser and every phone with the tern-awui+ app that a session finished a turn or waits on the user. */
  async function pushStatus(pane: string, kind: "done" | "blocked", sessionId: string) {
    if (!notifiable()) return;
    const spell = bridges.get(pane)?.state.since;
    const marked = unseen.has(pane);
    const item = await findItem(pane);
    if (stopped) return;
    const title = sessionTitle(item);
    const entries = sessionId ? ((await readChat(sessionId, 20, item?.cwd))?.entries ?? []) : [];
    if (stopped) return;
    // Overtaken while this read: the question was answered, or the finished session worked on or opened.
    const now = bridges.get(pane)?.state;
    if (kind === "blocked" ? now?.status !== "blocked" : now?.since !== spell || (marked && !unseen.has(pane))) return;
    // As the row: the open question first, then the tool approval, then the reply.
    const last = kind === "blocked" ? entries.findLast((e) => e.role === "ask") : undefined;
    const ask = last?.role === "ask" && last.answer === null ? last : null;
    const said = entries.findLast((e) => e.role === "assistant");
    const approval = kind === "blocked" ? bridges.get(pane)?.state.approval : null;
    const detail = ask
      ? ask.question
      : approval ? approvalQuestion(approval) : said?.role === "assistant" ? plainText(said.text) : "";
    const body = `${kind === "blocked" ? "Needs you" : "Finished"}${detail ? ` · ${detail.trim().slice(0, 160)}` : ""}`;
    // An open question is news whenever they leave, a finish only when the turn ended after they left.
    const still = (left: number) => {
      const s = bridges.get(pane)?.state;
      return kind === "blocked" ? s?.status === "blocked" : s?.status === "idle" && s.since >= left;
    };
    // `badge`: the app icon's count of unseen updates, set by the service worker while the app is closed.
    const note: Note = { title, body, block: pane, badge: unseen.size };
    await notifyAll(note, `${kind} ${pane}`, { news: (left) => (still(left) ? note : null), ...(kind === "blocked" && { ask: [pane, sessionId] }) });
  }

  /**
   * A notification about a session: `block` opens it (and is its tag, so a newer one replaces it);
   * one without a pane to open brings its own `tag` and `url`.
   */
  type Note = { title: string; body: string; badge: number } & ({ block: string } | { tag: string; url: string });
  const noteTag = (note: Note) => ("block" in note ? `b${note.block}` : note.tag);
  /** FCM reaches the tern-awui+ app: a phone registered and a usable service account. */
  const fcmReady = () => callDevices().length > 0 && serviceAccount() !== null;
  const notifiable = () => pushSubs.size > 0 || fcmReady();

  /** At the desktop, as `presence` last said. */
  let atDesk = false;
  /** A notification held while the user is at the desktop. */
  type Held = {
    /** What it says to a user who left at `left`; null when it is no news any more. */
    news: (left: number) => Note | null;
    /** An open question's pane and session, or the waits' keys (`OnMe`): what a restart finds it again by. */
    ask?: [pane: string, sessionId: string];
    waits?: string[];
  };
  /**
   * Oldest first, by kind and pane (or Waiting row): the newest of each kind for a session, as a
   * later finish must not replace a question or wait that is still open.
   */
  const heldNotes = new Map<string, Held>();

  /**
   * The questions and waits held, for the next server: a restart must not lose what the user still
   * has to hear of. Only these, as announcing every open question again would repeat those sent.
   */
  const HELD_FILE = join(CONFIG_DIR, "held.json");
  /** The last server's held questions, by pane, until that pane's omp connects; the waits go to `WaitingWatch`. */
  const owedAsks = new Map<string, string>();
  const owedWaits = new Set<string>();
  if (existsSync(HELD_FILE))
    try {
      const saved = obj(JSON.parse(readFileSync(HELD_FILE, "utf8")));
      for (const ask of arr(saved.asks).map(arr)) owedAsks.set(str(ask[0]), str(ask[1]));
      for (const key of arr(saved.waits)) owedWaits.add(str(key));
    } catch {
      console.error(`${HELD_FILE} is unreadable: notifications held before the restart are lost`);
    }
  let savedHeld = "";
  function saveHeld() {
    const asks = new Map([...owedAsks, ...[...heldNotes.values()].flatMap((h) => (h.ask ? [h.ask] : []))]);
    const waits = new Set([...waiting.owed, ...[...heldNotes.values()].flatMap((h) => h.waits ?? [])]);
    const next = JSON.stringify({ asks: [...asks], waits: [...waits] });
    if (next === savedHeld) return;
    try {
      writePrivateFile(HELD_FILE, next);
      savedHeld = next;
    } catch (error) {
      console.error("couldn't save the held notifications", error);
    }
  }
  /** A pane's omp connected: the question the last server held for it is announced now, if still open. */
  function resumeAsk(pane: string, state: BridgeState) {
    const session = owedAsks.get(pane);
    if (session === undefined) return;
    owedAsks.delete(pane);
    if (state.status === "blocked" && state.sessionId === session) void pushStatus(pane, "blocked", session).catch((error) => console.error("push failed", error));
    else saveHeld();
  }

  /**
   * Delivers one notification to every subscribed browser (Web Push) and every phone with the
   * tern-awui+ app (FCM), or holds it as `key` while the user is at the desktop.
   */
  async function notifyAll(note: Note, key: string, held: Held) {
    if (atDesk) {
      heldNotes.delete(key);
      heldNotes.set(key, held);
    }
    // Also when it goes at once: one the last server held is no longer owed.
    if (held.ask || held.waits) saveHeld();
    if (!atDesk) await deliver(note);
  }
  async function deliver(note: Note) {
    await Promise.all([pushAll(JSON.stringify(note)), notifyDevices(note)]);
  }

  function onPresence(p: Presence) {
    atDesk = p.atDesk;
    if (p.atDesk || !heldNotes.size) return;
    // One per session, as on the phone: the newest that is still news.
    const due = new Map<string, Note>();
    for (const { news } of heldNotes.values()) {
      const note = news(p.since);
      if (note) due.set(noteTag(note), note);
    }
    heldNotes.clear();
    saveHeld();
    for (const note of due.values()) void deliver({ ...note, badge: unseen.size }).catch((error) => console.error("push failed", error));
  }

  /**
   * The app's WebView can't take Web Push, so it gets the same notification over FCM, as a data
   * message it shows itself: `{ type: "notify", title, body, tag, url }`, the tag and page as sw.js
   * derives them. The launcher's badge comes from the app's notifications.
   */
  async function notifyDevices(note: Note) {
    if (!fcmReady()) return;
    const devices = callDevices();
    const opens = { tag: noteTag(note), url: "block" in note ? `/#/b/${note.block}` : note.url };
    const { error } = await messageDevices(devices, { data: { type: "notify", title: note.title, body: note.body, ...opens }, ttlSeconds: 900 }).catch((e: unknown) => ({ error: String(e) }));
    if (error) console.error("notify: couldn't reach a phone", error);
  }

  /**
   * The session's update was seen (opened, worked on again, closed): its app notification goes, as the
   * PWA's page closes the browser's (web/hooks.ts).
   */
  function markSeen(pane: string): boolean {
    heldNotes.delete(`done ${pane}`);
    if (!unseen.delete(pane)) return false;
    invalidateState();
    if (fcmReady())
      void messageDevices(callDevices(), { data: { type: "notify-end", tag: `b${pane}` }, ttlSeconds: 900 }).catch((e: unknown) => console.error("notify: couldn't clear a phone's notification", e));
    return true;
  }

  /** Delivers one Web Push payload to every subscribed browser. */
  async function pushAll(payload: string) {
    await Promise.all(
      [...pushSubs.values()].map((sub) =>
        sendNotification(sub, payload, { TTL: 900, urgency: "high", vapidDetails }).catch((err: { statusCode?: number }) => {
          // A previous server must not rewrite subscriptions after its owner stopped it.
          if (stopped) return;
          // 404/410: the browser dropped the subscription.
          if (err.statusCode === 404 || err.statusCode === 410) {
            if (pushSubs.get(sub.endpoint) === sub) {
              pushSubs.delete(sub.endpoint);
              savePushSubs();
              console.log(`push: ${sub.endpoint.split("/")[2]} reported a subscription gone (${err.statusCode}); removed`);
            }
          } else console.error("push failed", err.statusCode ?? err);
        }),
      ),
    );
  }

  /**
   * Rows that newly wait on the user. One running in a pane is a session that needs you like any
   * other: unseen until opened, and its notification goes with that; the agent's own question,
   * with the session blocked on it, was announced through that status. A closed one has no pane to
   * open, so its notification leads to the Waiting screen, which clears it.
   */
  async function notifyWaiting(fresh: OnMe[]) {
    const items = (await getState()).projects.flatMap((p) => p.items);
    if (stopped) return;
    const found = fresh.map((f) => ({ ...f, block: blockOf(items, f.row)?.block ?? null }));
    for (const { block } of found) if (block) markUnseen(block, "blocked");
    if (!notifiable()) return;
    /** The agent's own question, which the blocked status announced. */
    const announced = ({ asking }: OnMe, block: string | null) => asking && block !== null && bridges.get(block)?.state.status === "blocked";
    const noteOf = ({ row, text }: OnMe, block: string | null): Note => {
      const opens = block ? { block } : { tag: `w${rowId(row)}`, url: "/#/waiting" };
      return { title: row.title, body: `Needs you · ${text.slice(0, 160)}`, ...opens, badge: unseen.size };
    };
    await Promise.all(
      found
        .filter((f) => !announced(f, f.block))
        .map((f) => {
          const id = rowId(f.row);
          const key = `wait ${id}`;
          // The row's waits held before stay with it: settling the newest leaves the others open.
          const waits = new Set([...(heldNotes.get(key)?.waits ?? []), ...f.keys]);
          const news = () => {
            const row = waiting.held.available ? waiting.held.rows.find((r) => rowId(r) === id) : undefined;
            const now = row ? onMe(row, (k) => waits.has(k)) : null;
            return now && !announced(now, f.block) ? noteOf(now, f.block) : null;
          };
          return notifyAll(noteOf(f, f.block), key, { news, waits: [...waits] });
        }),
    );
  }

  /**
   * Sessions with an update the phone hasn't opened yet: a finished turn or a wait on the user.
   * Opening the session clears it, and so does the agent working again (handled on the desktop).
   */
  const unseen = new Map<string, "done" | "blocked">();
  function markUnseen(pane: string, kind: "done" | "blocked") {
    // A phone showing this session right now has seen it.
    if (paneListeners.get(pane)?.size) return;
    unseen.set(pane, kind);
    invalidateState();
  }

  /** The question a blocked session asks, for its row; absent while it asks nothing (a tool approval) or isn't blocked. */
  const asking = new Map<string, string>();
  /** Blocked panes whose transcript didn't show the open question yet: looked at again once its leaf moves. */
  const askUnseen = new Set<string>();
  /** `retry`: when no open question shows yet, look again on the pane's next leaf change (once). */
  async function noteAsk(pane: string, sessionId: string, retry = true) {
    // The status's start time marks this blocked spell: a newer one (or another session) has its own call.
    const spell = bridges.get(pane)?.state.since;
    const entries = sessionId ? ((await parseSessionChat(sessionId, 20).catch(() => null))?.entries ?? []) : [];
    const last = entries.findLast((e) => e.role === "ask");
    // An answered ask is history: a tool approval after it asks nothing.
    const ask = last?.role === "ask" && last.answer === null ? last : null;
    const b = bridges.get(pane)?.state;
    if (stopped || b?.status !== "blocked" || b.since !== spell || b.sessionId !== sessionId) return;
    if (!ask?.question) {
      if (retry) askUnseen.add(pane);
      return;
    }
    asking.set(pane, ask.question.replace(/\s+/g, " ").trim().slice(0, 200));
    invalidateState();
  }

  /** A blocked spell ended, or the pane's session or bridge changed: its question goes. */
  function forgetAsk(pane: string) {
    askUnseen.delete(pane);
    if (asking.delete(pane)) invalidateState();
  }

  const doneTimers = new Map<string, Timer>();
  /** working → idle is a finished turn once it settles; → blocked notifies at once. */
  function onStatusChange(pane: string, from: string, to: string, sessionId: string) {
    clearTimeout(doneTimers.get(pane));
    doneTimers.delete(pane);
    forgetAsk(pane);
    if (to === "blocked") {
      markUnseen(pane, "blocked");
      void noteAsk(pane, sessionId);
      void pushStatus(pane, "blocked", sessionId).catch((error) => console.error("push failed", error));
    } else if (to === "idle" && from === "working")
      doneTimers.set(
        pane,
        setTimeout(() => {
          doneTimers.delete(pane);
          if (bridges.get(pane)?.state.status !== "idle") return;
          markUnseen(pane, "done");
          void pushStatus(pane, "done", sessionId).catch((error) => console.error("push failed", error));
        }, timings.doneSettleMs),
      );
  }

  // ---------- phone calls (call_user) ----------

  // An omp agent rings the user's phone (the tern-awui+ app) through FCM. The server holds the
  // user's rules; the app fetches the call's details here, answers or declines it, and opens the
  // session, where the page starts the voice call with the call's reason.
  const CALL_RULES_FILE = join(CONFIG_DIR, "call.json");
  const CALL_DEVICES_FILE = join(CONFIG_DIR, "call-devices.json");
  const CALL_HISTORY_FILE = join(CONFIG_DIR, "call-history.json");
  const CALL_LOG_FILE = join(CONFIG_DIR, "call-log.jsonl");
  const CALL_MISSED_FILE = join(CONFIG_DIR, "call-missed.json");
  const SERVICE_ACCOUNT_FILE = join(CONFIG_DIR, "firebase-service-account.json");
  const GOOGLE_SERVICES_FILE = join(CONFIG_DIR, "google-services.json");
  /** Phones kept registered; a reinstall or token refresh adds one, FCM's verdicts prune them. */
  const CALL_DEVICES_MAX = 20;
  /** How often every registered token is checked with FCM (a dry run), so an uninstalled app stops counting. */
  const CALL_VALIDATE_MS = 6 * 3600_000;

  /** A config file's JSON; undefined when it is missing or unreadable. */
  function readConfigJson(file: string): unknown {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return undefined;
    }
  }
  const serviceAccount = () => parseServiceAccount(readConfigJson(SERVICE_ACCOUNT_FILE));
  const sendFcm = options.sendFcm ?? fcmSender(serviceAccount);

  type CallDevice = { token: string; name: string; at: number };
  function callDevices(): CallDevice[] {
    return arr(readConfigJson(CALL_DEVICES_FILE))
      .map(obj)
      .filter((d) => str(d.token))
      .map((d) => ({ token: str(d.token), name: str(d.name), at: num(d.at) }));
  }

  type CallState = "ringing" | "answered" | "declined" | "desk" | "missed" | "cancelled";
  type CallOutcome = "answered" | "declined" | "at_desk" | "missed" | "refused" | "failed" | "cancelled";
  type CallSocket = ServerWebSocket<{ pane: string | null }>;
  /** `ws`: the extension connection that placed it, which hears its outcome once (`replied`); `at`: when the agent asked. */
  type PhoneCall = { id: string; block: string; sessionId: string; reason: string; state: CallState; at: number; ringUntil: number; endedAt: number; ws: CallSocket; timer?: Timer; replied: boolean };
  const phoneCalls = new Map<string, PhoneCall>();

  /** Ended calls stay queryable this long (an app that wakes late learns the call is over). */
  const CALL_KEEP_MS = 10 * 60_000;
  function pruneCalls() {
    for (const [id, c] of phoneCalls) if (c.endedAt && Date.now() - c.endedAt > CALL_KEEP_MS) phoneCalls.delete(id);
  }

  /**
   * Tells the agent's omp how its call (asked for at `at`) ended, and logs it. `listed`: a call that
   * didn't reach the user (refused by the limits, missed, declined, no phone took the ring) goes on
   * their missed-call list first, and only then is the agent told it is there; other outcomes ignore it.
   */
  function replyCall(ws: CallSocket, id: string, reason: string, outcome: CallOutcome, detail: string, call: { at?: number; listed?: boolean; sessionId?: string } = {}) {
    const { at = Date.now(), listed = false, sessionId = "" } = call;
    const block = ws.data.pane;
    const missedOutcome = listed && block && !stopped && isMissedOutcome(outcome) ? outcome : null;
    void (async () => {
      const item = block ? await findItem(block).catch(() => undefined) : undefined;
      const missed: MissedCall | null = missedOutcome && block ? { id, block, sessionId, title: sessionTitle(item), reason, at, outcome: missedOutcome, detail } : null;
      const kept = !!missed && !stopped && keepMissed(missed);
      ws.send(JSON.stringify({ t: "call", id, outcome, detail: kept ? `${detail}; it is on the user's missed calls, from where they can call you back` : detail }));
      appendLog(item, { block, reason, at }, outcome, detail);
      if (kept) await alertMissed(missed);
    })();
  }

  type LoggedCall = { block: string | null; reason: string; at: number };
  type LogOutcome = CallOutcome | "called_back" | "dismissed";
  /** logCall for a call whose session row is still to be looked up. */
  async function logCall(call: LoggedCall, outcome: LogOutcome, detail: string) {
    appendLog(call.block ? await findItem(call.block).catch(() => undefined) : undefined, call, outcome, detail);
  }

  /**
   * call-log.jsonl: one line per call an agent asked for, refused ones too, and per missed call the user
   * called back or dismissed: when, which session, why, and how it ended.
   */
  function appendLog(item: Item | undefined, call: LoggedCall, outcome: LogOutcome, detail: string) {
    const { block, reason, at } = call;
    console.log(`call: ${outcome} from block ${block ?? "?"}: ${detail}`);
    try {
      const entry = { at: new Date(at).toISOString(), ended: new Date().toISOString(), block, title: item ? sessionTitle(item) : null, cwd: item?.cwd ?? null, reason, outcome, detail };
      appendFileSync(CALL_LOG_FILE, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    } catch (error) {
      console.error("call: couldn't write the call log", error);
    }
  }

  // ---------- missed calls ----------

  // Calls that didn't reach the user wait on a list (call-missed.json) until they call back, from
  // the app or the phone's notification, or dismiss them. A callback opens the session's voice call
  // with the call's reason, as an answered call does.
  function missedCalls(): MissedCall[] {
    return parseMissedCalls(readConfigJson(CALL_MISSED_FILE), Date.now());
  }
  function writeMissed(list: MissedCall[]) {
    writePrivateFile(CALL_MISSED_FILE, JSON.stringify(list.slice(-MISSED_MAX)));
    invalidateState();
  }
  /** The list as the app shows it, newest first. */
  function missedView(): MissedCallView[] {
    return missedCalls()
      .reverse()
      .map(({ sessionId, ...m }) => {
        const bridge = bridges.get(m.block);
        return { ...m, callable: !!bridge && (!sessionId || bridge.state.sessionId === sessionId) && bridge.state.caps?.voice === true };
      });
  }

  /** Puts a call that didn't reach the user on the list; false when it couldn't be kept. */
  function keepMissed(m: MissedCall): boolean {
    try {
      writeMissed([...missedCalls().filter((x) => x.id !== m.id), m]);
      return true;
    } catch (error) {
      console.error("call: couldn't keep the missed call", error);
      return false;
    }
  }

  /**
   * Tells the phones about a listed missed call; one they declined is listed only. The tern-awui+ app
   * shows it as a notification (FCM `missed`, which carries only its id); without a phone that took it,
   * the web app's push notification does.
   */
  async function alertMissed(m: MissedCall) {
    if (m.outcome === "declined") return;
    const { sent } = await messageDevices(callDevices(), { data: { type: "missed", id: m.id }, ttlSeconds: MISSED_KEEP_MS / 1000 }).catch((error) => {
      console.error("call: couldn't send the missed call to the phones", error);
      return { sent: 0 };
    });
    if (!sent) await pushAll(JSON.stringify({ title: `Missed call · ${m.title}`, body: m.reason.slice(0, 160), tag: `call-${m.id}`, url: "/#/" }));
  }

  /** The reason a callback's voice call gets: the call's own, and that it comes late. */
  const callbackReason = (m: MissedCall) =>
    `${m.reason}${/[.!?]$/.test(m.reason) ? "" : "."} (Your call at ${clockTime(m.at, Date.now())} didn't reach them; they are calling you back now, so first check that this still stands.)`;

  /** Takes a missed call off the list and every phone's notification, and logs how. */
  function settleMissed(m: MissedCall, how: "called_back" | "dismissed") {
    writeMissed(missedCalls().filter((x) => x.id !== m.id));
    void messageDevices(callDevices(), { data: { type: "missed-end", id: m.id } }).catch((error) => console.error("call: couldn't clear the missed call on the phones", error));
    void logCall(m, how, how === "called_back" ? "the user called back" : "the user dismissed it");
  }

  /**
   * POST /api/call/<id>/callback or /dismiss on a missed call. Dismiss takes it off the list at once; a
   * callback stays listed until omp starts its voice call, so one that fails (the microphone refused,
   * omp not answering) can be tried again with its reason.
   */
  function missedAction(id: string, action: "callback" | "dismiss"): Response {
    const m = missedCalls().find((x) => x.id === id);
    if (!m) return json({ error: "no such missed call" }, 404);
    if (action === "dismiss") {
      settleMissed(m, "dismissed");
      return json({ ok: true });
    }
    const bridge = bridges.get(m.block);
    if (!bridge || (m.sessionId && bridge.state.sessionId !== m.sessionId)) return json({ error: "the session that called isn't running any more" }, 409);
    if (bridge.state.caps?.voice !== true) return json({ error: "this omp can't run voice calls (update omp)" }, 409);
    pruneCalls();
    // As an answered call: the page's voice start names it and gets its reason.
    phoneCalls.set(id, { id, block: m.block, sessionId: m.sessionId, reason: callbackReason(m), state: "answered", at: m.at, ringUntil: 0, endedAt: Date.now(), ws: bridge.ws, replied: true });
    return json({ block: m.block });
  }

  /** Sends `message` to every registered phone; tokens FCM reports dead are dropped. */
  async function messageDevices(devices: CallDevice[], message: Omit<FcmMessage, "token">): Promise<{ sent: number; error: string }> {
    const results = await Promise.all(devices.map((d) => sendFcm({ ...message, token: d.token })));
    const gone = new Set(devices.filter((_, i) => { const r = results[i]; return !r.ok && r.gone; }).map((d) => d.token));
    if (gone.size && !stopped) {
      writePrivateFile(CALL_DEVICES_FILE, JSON.stringify(callDevices().filter((d) => !gone.has(d.token))));
      console.log(`call: FCM reported ${gone.size} phone token(s) gone; removed`);
      refreshCalls();
    }
    const failed = results.find((r) => !r.ok);
    return { sent: results.filter((r) => r.ok).length, error: failed && !failed.ok ? failed.error : "" };
  }

  /**
   * What the bridges were last told: 0 for `{ t: "calls", on: false }`, else the call's ring time
   * (`{ t: "calls", on: true, ringSeconds }`). The extension offers `call_user` only while it is on.
   */
  let callsRing = 0;
  const tellCalls = (ws: CallSocket, ring: number) => ws.send(JSON.stringify(ring ? { t: "calls", on: true, ringSeconds: ring } : { t: "calls", on: false }));
  /** Re-evaluates whether an agent's call could ring (a registered phone, the user's rules, a usable service account) and how long; when that changed, every bridge hears it. True when it changed. */
  function refreshCalls(): boolean {
    if (stopped) return false;
    const on = callDevices().length > 0 && existsSync(CALL_RULES_FILE) && serviceAccount() !== null;
    const ring = on ? parseCallRules(readConfigJson(CALL_RULES_FILE)).ringSeconds : 0;
    if (ring === callsRing) return false;
    callsRing = ring;
    for (const b of bridges.values()) tellCalls(b.ws, ring);
    return true;
  }
  /** Editing the rules, the service account or the phones by hand turns `call_user` on or off at once. */
  const CALL_CONFIG = new Set([basename(CALL_RULES_FILE), basename(SERVICE_ACCOUNT_FILE), basename(CALL_DEVICES_FILE)]);
  let callConfigWatcher: FSWatcher | null = null;
  try {
    callConfigWatcher = watch(CONFIG_DIR, (_e, f) => f && CALL_CONFIG.has(f) && refreshCalls());
    callConfigWatcher.on("error", (error) => console.error(`call: stopped watching ${CONFIG_DIR}:`, error));
  } catch (error) {
    console.error(`call: couldn't watch ${CONFIG_DIR}; call settings edited by hand apply on the next call:`, error);
  }

  /** Checks every registered token with an FCM dry run; the gone ones are dropped. */
  async function validateDevices() {
    const devices = callDevices();
    if (devices.length) await messageDevices(devices, { data: { type: "ping" }, validateOnly: true });
    refreshCalls();
  }
  const callValidation = setInterval(() => void validateDevices(), CALL_VALIDATE_MS);
  void validateDevices();

  /** Tells the call's omp its outcome, unless it already heard one; a call that didn't reach the user is listed as missed. */
  function replyOnce(c: PhoneCall, outcome: CallOutcome, detail: string) {
    if (c.replied) return;
    c.replied = true;
    replyCall(c.ws, c.id, c.reason, outcome, detail, { at: c.at, listed: true, sessionId: c.sessionId });
  }

  /**
   * Ends a ringing call: the phones stop ringing (`notify`), and its omp hears the outcome (null: the
   * caller tells it later, with `replyOnce`). False when it wasn't ringing.
   */
  function endCall(c: PhoneCall, state: Exclude<CallState, "ringing">, outcome: CallOutcome | null, detail: string, notify = true): boolean {
    if (c.state !== "ringing") return false;
    clearTimeout(c.timer);
    c.state = state;
    c.endedAt = Date.now();
    if (notify) void messageDevices(callDevices(), { data: { type: "call-end", id: c.id, state } });
    if (outcome) replyOnce(c, outcome, detail);
    return true;
  }

  /** An agent's `call_user`: checked against the user's rules, then rung on every phone. */
  async function placeCall(ws: CallSocket, id: string, reason: string) {
    const at = Date.now();
    const pane = ws.data.pane;
    // The caller, read at once: the pane may switch sessions while the call is decided or rings.
    const sessionId = (pane && bridges.get(pane)?.state.sessionId) || "";
    const refuse = (outcome: CallOutcome, detail: string, listed = false) => replyCall(ws, id, reason, outcome, detail, { at, listed, sessionId });
    if (!pane || bridges.get(pane)?.ws !== ws) return refuse("failed", "this omp session isn't its pane's connection to tern-awui");
    if (bridges.get(pane)!.state.caps?.voice !== true) return refuse("refused", "this omp can't run voice calls, so it can't call (update omp)");
    refreshCalls();
    if (!reason) return refuse("refused", "the call has no reason");
    if (!existsSync(CALL_RULES_FILE)) return refuse("refused", "phone calls are not set up on the server (no call.json)");
    pruneCalls();
    const rules = parseCallRules(readConfigJson(CALL_RULES_FILE));
    const devices = callDevices();
    const refusal = callRefusal({
      rules,
      history: parseCallHistory(readConfigJson(CALL_HISTORY_FILE)),
      now: at,
      ringing: [...phoneCalls.values()].some((c) => c.state === "ringing"),
      devices: devices.length,
      serviceAccount: serviceAccount() !== null,
    });
    if (refusal) return refuse("refused", refusal.detail, refusal.limit);
    const ringMs = rules.ringSeconds * 1000;
    const c: PhoneCall = { id, block: pane, sessionId, reason, state: "ringing", at, ringUntil: Date.now() + ringMs, endedAt: 0, ws, replied: false };
    c.timer = setTimeout(() => endCall(c, "missed", "missed", `nobody answered within ${rules.ringSeconds} seconds`), ringMs);
    phoneCalls.set(id, c);
    // Counted before the send, so a call placed meanwhile sees it; uncounted again if nothing rang.
    const placedAt = Date.now();
    let counted = false;
    let sent = 0;
    let error = "the tern-awui server failed to send the ring";
    try {
      writePrivateFile(CALL_HISTORY_FILE, JSON.stringify(withCall(parseCallHistory(readConfigJson(CALL_HISTORY_FILE)), placedAt)));
      counted = true;
      ({ sent, error } = await messageDevices(devices, { data: { type: "call", id, block: pane, ringSeconds: String(rules.ringSeconds), ringUntil: String(c.ringUntil) }, ttlSeconds: rules.ringSeconds }));
      if (stopped) sent = 0;
    } finally {
      // No phone took it: nothing rang, so it isn't counted and no phone needs a stop.
      if (!sent) {
        endCall(c, "cancelled", "failed", stopped ? "the tern-awui server stopped" : `no phone could be reached (${error})`, false);
        if (counted) {
          const history = parseCallHistory(readConfigJson(CALL_HISTORY_FILE));
          const at = history.indexOf(placedAt);
          if (at >= 0) writePrivateFile(CALL_HISTORY_FILE, JSON.stringify(history.toSpliced(at, 1)));
        }
      }
    }
  }

  /** The extension's connection closed: its ringing calls stop (it can't hear the outcome any more, so only the log does). */
  function dropCalls(ws: CallSocket) {
    for (const c of phoneCalls.values()) {
      if (c.ws !== ws || c.state !== "ringing") continue;
      c.replied = true;
      endCall(c, "cancelled", null, "");
      void logCall(c, "failed", "lost the tern-awui server");
    }
  }

  /** POST /api/call/devices: the Call app's FCM token; the first phone also creates call.json with the defaults. */
  function registerDevice(body: Obj): Response {
    const token = str(body.token);
    if (!token || token.length > 4096) return json({ error: "bad token" }, 400);
    const name = str(body.name).trim().slice(0, 80) || "Android";
    const devices = [...callDevices().filter((d) => d.token !== token), { token, name, at: Date.now() }].slice(-CALL_DEVICES_MAX);
    writePrivateFile(CALL_DEVICES_FILE, JSON.stringify(devices));
    if (!existsSync(CALL_RULES_FILE)) writePrivateFile(CALL_RULES_FILE, `${JSON.stringify(DEFAULT_CALL_RULES, null, 2)}\n`);
    refreshCalls();
    return json({ ok: true });
  }

  // ---------- tern CLI ----------

  /**
   * Runs tern; `error` is set when it failed. tern can print an error and still exit 0
   * (`tern send BLOCK keys Bogus`), so stderr counts too, minus its WARN noise.
   */
  async function tern(args: string[], timeoutMs = 10_000): Promise<{ out: string; error: string | null }> {
    let proc: Subprocess<"ignore", "pipe", "pipe">;
    try {
      proc = Bun.spawn(["tern", ...args], { env, stdout: "pipe", stderr: "pipe", stdin: "ignore", timeout: timeoutMs });
    } catch (err) {
      // tern missing from PATH, or no processes left: a failed call, not a rejected promise callers would cache.
      return { out: "", error: `tern ${args[0]}: ${err instanceof Error ? err.message : String(err)}` };
    }
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const complaint = err
      .split("\n")
      .filter((l) => l.trim() && !/\bWARN\b/.test(l))
      .join("\n")
      .trim();
    return { out, error: code !== 0 || complaint ? complaint || `tern ${args[0]} exited ${code}` : null };
  }

  // ---------- omp bridge ----------

  type Bridge = {
    ws: ServerWebSocket<{ pane: string | null }>;
    state: BridgeState;
    /** Pending requests by seq; resolved with omp's reply (a snapshot, or a `reply` payload), null once this connection stops speaking for the pane. */
    waiting: Map<number, (reply: Obj | null) => void>;
    /** The assistant message omp is writing right now, while a phone watches; null between messages. */
    live: { text: string; done: boolean } | null;
    /** Whether this omp has `/restart`, asked once its extension turns out older (see `askRestart`). */
    restart: "unasked" | "asking" | boolean;
    /** The voice call this omp runs for a phone (omp's live mode); null when there is none. */
    voice: Voice | null;
  };
  const bridges = new Map<string, Bridge>();
  /** The phones watching each pane: draft, live text and btw events go to them as they happen. */
  const paneListeners = new Map<string, Set<(event: string, data: unknown) => void>>();
  let bridgeSeq = 0;

  function emit(pane: string, event: string, data: unknown) {
    for (const fn of paneListeners.get(pane) ?? []) fn(event, data);
  }

  /** The context gauge: omp's usage and where auto-compaction fires; null without a bridge or a window. */
  async function contextOf(b: Bridge | null | undefined): Promise<ContextUse | null> {
    const context = b?.state.context;
    return context ? { ...context, compactAt: compactAtPercent((await ompSettings()).compaction, context.window) } : null;
  }

  /** Sends a pane's gauge to its phones, unless another connection took the pane over meanwhile. */
  function publishContext(pane: string, b: Bridge) {
    void contextOf(b).then((context) => bridges.get(pane) === b && emit(pane, "context", context));
  }

  function notifyBridge(pane: string) {
    emit(pane, "draft", draftPayload(bridges.get(pane) ?? null));
  }

  /** Tells a pane's omp whether a phone is watching, so it streams its message text only then. */
  function tellWatched(pane: string) {
    const b = bridges.get(pane);
    if (b) b.ws.send(JSON.stringify({ t: "watch", on: (paneListeners.get(pane)?.size ?? 0) > 0 }));
  }

  function listenPane(pane: string, fn: (event: string, data: unknown) => void): () => void {
    const set = paneListeners.get(pane) ?? new Set();
    paneListeners.set(pane, set);
    set.add(fn);
    clearTimeout(voiceOrphans.get(pane));
    voiceOrphans.delete(pane);
    if (set.size === 1) tellWatched(pane);
    return () => {
      set.delete(fn);
      if (set.size === 0) {
        paneListeners.delete(pane);
        tellWatched(pane);
        if (bridges.get(pane)?.voice) orphanVoice(pane);
      }
    };
  }

  /** Voice starts still reading their session's context, by bridge: settled once omp has the start. */
  const voiceStarts = new Map<Bridge, Promise<void>>();
  /** Pending hang-ups of voice calls no phone watches, by pane. */
  const voiceOrphans = new Map<string, Timer>();
  /** A call whose phone went away (closed tab, lost network) would talk to nobody until omp's stop key. */
  function orphanVoice(pane: string) {
    clearTimeout(voiceOrphans.get(pane));
    voiceOrphans.set(pane, setTimeout(() => {
      voiceOrphans.delete(pane);
      const b = bridges.get(pane);
      if (b?.voice && !paneListeners.has(pane)) void bridgeRequest(b, { t: "hangup" });
    }, VOICE_ORPHAN_MS));
  }

  /** The call's new state goes to the pane's phones; an ended call is forgotten once announced. */
  function setVoice(pane: string, b: Bridge, voice: Voice) {
    b.voice = voice.ended ? null : voice;
    if (voice.ended) {
      clearTimeout(voiceOrphans.get(pane));
      voiceOrphans.delete(pane);
    } else if (!paneListeners.has(pane) && !voiceOrphans.has(pane)) {
      // The phone left before the call came up: nobody would end it.
      orphanVoice(pane);
    }
    emit(pane, "voice", voice);
  }

  /** A command's outcome: null when omp took it, else why not. */
  function bridgeError(reply: Obj | null, missing = "omp did not answer"): string | null {
    return reply ? (reply.error ? str(reply.error) : null) : missing;
  }

  const MODELS_TTL_MS = 5 * 60_000;
  let modelsCache: { at: number; value: unknown[] } | null = null;

  /** Sends a command to an omp session; resolves with its reply, or null when it doesn't answer in `timeoutMs`. */
  function bridgeRequest(b: Bridge, msg: Obj, timeoutMs = timings.bridgeReplyMs): Promise<Obj | null> {
    const seq = ++bridgeSeq;
    const { promise, resolve } = Promise.withResolvers<Obj | null>();
    const timer = setTimeout(() => {
      b.waiting.delete(seq);
      resolve(null);
    }, timeoutMs);
    b.waiting.set(seq, (reply) => {
      clearTimeout(timer);
      resolve(reply);
    });
    b.ws.send(JSON.stringify({ ...msg, seq }));
    return promise;
  }

  /**
   * Asks whether a session's omp has `/restart` (restarts omp in its pane, resuming the session, so
   * the installed extension loads): its own autocomplete, which every extension version answers
   * (an unknown request gets a snapshot, which offers nothing). Once per connection; the list
   * updates when the answer is yes.
   */
  function askRestart(b: Bridge) {
    if (b.restart !== "unasked" || b.state.caps?.complete === false) return;
    b.restart = "asking";
    void bridgeRequest(b, { t: "complete", text: "/restart" }).then((reply) => {
      b.restart = offersCommand(reply, "restart");
      if (b.restart) invalidateState();
    });
  }

  /**
   * A command's stdout, without blocking the server while it runs; null when it is missing or is
   * killed after `timeoutMs`. A killed command's children may still hold its output open, so its
   * output is not awaited then.
   */
  async function commandOutput(argv: string[], timeoutMs: number): Promise<string | null> {
    try {
      const proc = Bun.spawn(argv, { env, stdout: "pipe", stderr: "ignore", stdin: "ignore", timeout: timeoutMs });
      const out = new Response(proc.stdout).text();
      await proc.exited;
      return proc.signalCode ? null : await out;
    } catch {
      return null;
    }
  }

  /** omp's settings from `omp config list --json` ({key: {value, type}}; an unset key has no value); empty when omp is missing. */
  async function ompConfig(): Promise<Obj> {
    try {
      return obj(JSON.parse((await commandOutput(["omp", "config", "list", "--json"], 10_000)) ?? ""));
    } catch {
      return {};
    }
  }

  /** Ctrl+P roles from omp's settings: `cycleOrder` names roles, `modelRoles` maps them to models. */
  type Role = { role: string; spec: string };
  type OmpSettings = { roles: Role[]; compaction: Compaction };
  let settingsCache: { at: number; value: Promise<OmpSettings> } | null = null;
  /** The compaction settings last read; a change moves every open gauge's tick. */
  let compactionSeen: string | null = null;
  /** The omp settings the list needs, read at most every few minutes; a missing omp only costs the picker and the gauge's tick. */
  function ompSettings(): Promise<OmpSettings> {
    if (settingsCache && Date.now() - settingsCache.at < ROLES_TTL_MS) return settingsCache.value;
    const value = ompConfig().then((config) => {
      const keys = ["modelRoles", "cycleOrder", "compaction.enabled", "compaction.thresholdTokens", "compaction.thresholdPercent", "compaction.reserveTokens"];
      const [roles, order, enabled, tokens, percent, reserve] = keys.map((key) => obj(config[key]).value);
      return {
        roles: arr(order)
          .map((r) => ({ role: str(r), spec: str(obj(roles)[str(r)]) }))
          .filter((r) => r.role && r.spec),
        compaction: {
          enabled: enabled !== false,
          thresholdTokens: num(tokens),
          thresholdPercent: num(percent),
          reserveTokens: typeof reserve === "number" ? reserve : null,
        },
      };
    });
    settingsCache = { at: Date.now(), value };
    void value.then((s) => {
      const key = JSON.stringify(s.compaction);
      if (compactionSeen !== null && key !== compactionSeen) for (const [pane, b] of bridges) if (paneListeners.has(pane)) publishContext(pane, b);
      compactionSeen = key;
    });
    return value;
  }

  // ---------- state ----------

  /** The omp session in a pane, known through its bridge connection. */
  type Agent = {
    sessionId: string;
    lastPrompt: string;
    /** omp's recap of the session, written when it goes idle. */
    recap: string;
    /** Turns followed the recap, so it describes an earlier exchange. */
    recapStale: boolean;
    /** The newest transcript entry (ms). */
    lastActivity: number;
    /** Its subagents: those with a transcript, finished ones too, and running ones. */
    subagents: number;
  };

  type Item = {
    block: string;
    icon: string | null;
    tag: string | null;
    title: string;
    cwd: string;
    project: string;
    /** Checked-out git branch of the cwd (short sha when detached); null outside a repo. */
    branch: string | null;
    agent: Agent | null;
    /** Present while the session's omp is connected to /bridge. */
    live: {
      model: string;
      thinking: string;
      levels: string[];
      tiers: string[];
      tier: string;
      jobs: Job[];
      /** The extension's bridge protocol (0: older than versioning) and its feature caps (null: none sent). */
      protocol: number;
      caps: Caps | null;
      /** The extension's build id; "" when it reported none. */
      build: string;
      /** How the extension differs from this server's (lib/extension-check.ts); null when it matches. */
      mismatch: Mismatch | null;
      /** This omp has `/restart`, which reloads the extension in place (asked only when `older`). */
      restart: boolean;
    } | null;
    /** working / blocked / idle, from the session's bridge; null without one. */
    status: string | null;
    /** An omp pane whose omp hasn't connected to /bridge yet: it is still starting. */
    starting: boolean;
    /** Tern stopped its idle omp to free memory: `agent` comes from its transcript, and a message wakes it. */
    hibernated: boolean;
    /** When `status` last changed (ms). */
    since: number;
    /** File blocks (Tern notes and opened files): the path shown read-only instead of a terminal. */
    doc: string | null;
    /** Browser blocks: the page's address; the phone shows a screenshot of the page instead of a terminal. */
    page: string | null;
    /** An update the phone hasn't opened: a finished turn or a wait on the user. */
    unseen: "done" | "blocked" | null;
    /** Parked in Tern: out of every tab, its program still running. The list leaves it out; the new-omp sheet's Parked tab shows it. */
    parked: boolean;
    /** Parked in a Tern session that has closed since: no window can bring it back, only close it. */
    stranded: boolean;
    /** The name of the Tern session whose tab holds it; null while parked (Tern lists parked panes apart). */
    ternSession: string | null;
    /** What it does or asks right now: omp's working-row intent while working, the ask's question while blocked. */
    activity: string | null;
  };

  /** A browser block's page as the phone shows it (`page` events). */
  type PageShot = { url: string; title: string; image: string | null; error: string | null };

  type State = {
    projects: { name: string; items: Item[] }[];
    counts: Record<string, number>;
    roles: Role[];
    /** The window's Tern sessions in Tern's order; `shown`: the one the desktop shows. */
    ternSessions: TernSession[];
    /** Tern parks files and notes so they stay listed (1.0.2 and newer, `ternParks`). */
    parkFiles: boolean;
    /** Unseen updates across sessions: the app icon's badge. */
    badge: number;
    at: number;
    /** dist/'s build id (build.ts); a page built from another one reloads. "" when unbuilt. */
    app: string;
    /** The extension as installed for omp; the phone shows a banner unless `ok`. */
    extension: {
      status: InstallStatus;
      /** `<omp dir>/extensions/tern-mobile.ts`. */
      path: string;
      /** Where a `foreign` link points. */
      target: string;
      /** This checkout, where `bun install.ts` fixes it. */
      repo: string;
      /** The fix is a PowerShell command. */
      windows: boolean;
    };
    /** Calls that didn't reach the user, newest first, until they call back or dismiss them. */
    missedCalls: MissedCallView[];
    /** A newer tern-awui release than this server's: the dock's About shows a dot, About says how to update. */
    update: Update | null;
  };

  const factsCache = new Map<string, Facts>();
  const transcriptImages = new TranscriptImages();

  /** What the list shows of a session's transcript, scanned from where the previous scan stopped. */
  async function sessionFacts(sessionId: string): Promise<Facts | null> {
    const path = transcriptPath(sessionId);
    if (!path) return null;
    try {
      const facts = await scanFacts(path, factsCache.get(path));
      factsCache.set(path, facts);
      return facts;
    } catch {
      // One unreadable transcript must not hide the other panes.
      return null;
    }
  }

  let historyDb: Database | null = null;
  /** Reads omp's history.db; without it (none yet, or a schema this omp doesn't have) gives `fallback`. */
  function fromHistory<T>(read: (db: Database) => T, fallback: T): T {
    try {
      historyDb ??= new Database(HISTORY_DB, { readonly: true });
      return read(historyDb);
    } catch {
      historyDb?.close();
      historyDb = null;
      return fallback;
    }
  }
  /** The newest recap omp wrote for each session, with its time (whole seconds). */
  function readRecaps(ids: string[]): Map<string, { text: string; createdAt: number }> {
    // Without history.db rows go without recaps.
    return ids.length ? fromHistory((db) => queryRecaps(db, ids), new Map()) : new Map();
  }

  /** The omp session of every pane whose omp is connected to the bridge, or hibernated in Tern (`asleep`). */
  async function readAgents(asleep: Promise<Map<string, string>>): Promise<Map<string, Agent>> {
    const sessions: { pane: string; sessionId: string; jobs: Job[] }[] = [];
    for (const [pane, sessionId] of await asleep) if (!bridges.has(pane)) sessions.push({ pane, sessionId, jobs: [] });
    for (const [pane, b] of bridges) if (b.state.sessionId) sessions.push({ pane, sessionId: b.state.sessionId, jobs: b.state.jobs });
    const recaps = readRecaps(sessions.map((s) => s.sessionId));
    const byPane = new Map<string, Agent>();
    await Promise.all(
      sessions.map(async ({ pane, sessionId, jobs }) => {
        const facts = await sessionFacts(sessionId);
        const recap = recaps.get(sessionId);
        const transcript = transcriptPath(sessionId);
        byPane.set(pane, {
          sessionId,
          lastPrompt: facts?.lastPrompt ?? "",
          recap: recap?.text ?? "",
          recapStale: recapStale(recap, facts?.lastTurn ?? 0),
          lastActivity: facts?.lastActivity ?? 0,
          subagents: transcript ? countSubagents(subagentDir(transcript), jobs) : 0,
        });
      }),
    );
    // Entries of sessions neither bridged nor hibernated go; these maps would otherwise keep every session the server saw.
    const ids = new Set(sessions.map((s) => s.sessionId));
    for (const id of sessionPaths.keys()) if (!ids.has(id)) sessionPaths.delete(id);
    const transcripts = new Set(sessionPaths.values());
    for (const path of factsCache.keys()) if (!transcripts.has(path)) factsCache.delete(path);
    const dirs = new Set([...transcripts].map(subagentDir));
    for (const path of subagentFacts.keys()) if (!dirs.has(dirname(path))) subagentFacts.delete(path);
    return byPane;
  }

  /**
   * `tern ls --json`, kept until Tern reports a change (`invalidateTree`) and for at most
   * `STATE_TTL_MS`: bridge reports rebuild the list from it without running the CLI. A failed list
   * isn't kept.
   */
  let treeCache: { at: number; value: Promise<{ out: string; error: string | null }> } | null = null;
  function ternTree(): Promise<{ out: string; error: string | null }> {
    if (treeCache && Date.now() - treeCache.at < STATE_TTL_MS) return treeCache.value;
    const entry = { at: Date.now(), value: tern(["ls", "--json"]) };
    treeCache = entry;
    void entry.value.then((ls) => {
      if (ls.error && treeCache === entry) treeCache = null;
    });
    return entry.value;
  }

  type TernSession = { id: string; name: string; shown: boolean };
  /** A `tern ls --json` tree's sessions in Tern's order, ids as strings as block ids are. */
  function ternSessionsOf(tree: Obj): TernSession[] {
    return arr(tree.sessions)
      .map(obj)
      .filter((s) => str(s.name) && typeof s.id === "number")
      .map((s) => ({ id: String(s.id), name: str(s.name), shown: s.shown === true }));
  }

  /**
   * Whether a `tern ls --json` tree comes from a Tern (1.0.2 and newer) that lists each session's
   * parked blocks (`sessions[].parked`, file blocks too) and parks and unparks from its CLI (`tern
   * park`, `tern unpark`). Its `detached` then holds only panes no tab holds and no session parks.
   */
  function ternParks(tree: Obj): boolean {
    return arr(tree.sessions).some((s) => Array.isArray(obj(s).parked));
  }

  /** Whether Tern hibernated a pane and its omp isn't back yet: a woken one counts until it connects (`waking`). */
  function isAsleep(b: Obj): boolean {
    const id = String(b.id);
    return !bridges.has(id) && (b.hibernated === true || waking.has(id));
  }

  /**
   * The omp session of each pane Tern hibernated: its omp is stopped, so no bridge names it, but
   * `tern inspect` keeps its transcript's path. Asked once per `tern ls`, and only while that lists
   * such a pane.
   */
  let asleepCache: { tree: Promise<unknown>; value: Promise<Map<string, string>> } | null = null;
  function hibernatedSessions(tree: Promise<{ out: string; error: string | null }>): Promise<Map<string, string>> {
    if (asleepCache?.tree !== tree) asleepCache = { tree, value: askHibernated(tree) };
    return asleepCache.value;
  }
  async function askHibernated(tree: Promise<{ out: string; error: string | null }>): Promise<Map<string, string>> {
    const sessions = new Map<string, string>();
    try {
      const ids = new Set(blocksIn(obj(JSON.parse((await tree).out))).filter(isAsleep).map((b) => String(b.id)));
      if (!ids.size) return sessions;
      for (const p of arr(obj(JSON.parse((await tern(["inspect", "--json"])).out)).panes).map(obj)) {
        const path = str(p.omp_session_file);
        const id = /^[^_]+_([\w-]+)\.jsonl$/.exec(basename(path))?.[1];
        if (!id || !ids.has(String(p.pane))) continue;
        sessions.set(String(p.pane), id);
        sessionPaths.set(id, path);
      }
    } catch {
      // Without an answer the panes list without their sessions until the next `tern ls`.
    }
    return sessions;
  }

  /** Running wakes by pane: a second send meanwhile joins the first. */
  const waking = new Map<string, Promise<string | null>>();
  /**
   * Before anything is typed into a pane: resumes its omp if Tern hibernated it, and waits until it
   * reports over the bridge; null once it has (or was awake), else the error.
   */
  function wakePane(item: Item): Promise<string | null> {
    const { block } = item;
    let wake = waking.get(block);
    if (!wake) {
      if (!item.hibernated || bridges.has(block)) return Promise.resolve(null);
      wake = (async () => {
        const { error } = await tern(["wake", block]);
        if (error) return error;
        for (const end = Date.now() + timings.wakeMs; Date.now() < end && !stopped; await Bun.sleep(100)) if (bridges.get(block)?.state.status) return null;
        return "Tern woke the session, but its omp didn't connect; look at it on the desktop";
      })().finally(() => {
        waking.delete(block);
        invalidateTree();
      });
      waking.set(block, wake);
    }
    return wake;
  }

  /** Every session's parked blocks in a `tern ls --json` tree (none before Tern 1.0.2). */
  function parkedIn(tree: Obj): Obj[] {
    return arr(tree.sessions).flatMap((s) => arr(obj(s).parked)).map(obj);
  }

  /** Every block in a `tern ls --json` tree: in tabs, parked in a session, and in no tab. */
  function blocksIn(tree: Obj): Obj[] {
    return [...arr(tree.sessions).flatMap((s) => arr(obj(s).tabs).flatMap((t) => arr(obj(t).blocks)).map(obj)), ...parkedIn(tree), ...arr(tree.detached).map(obj)];
  }

  /**
   * Before Tern 1.0.2: the panes parked in this window's sessions, which tern-awui's Tern plugin (0.3
   * and newer) lists; null when it can't tell (no plugin, an older one, no answer) or Tern lists them
   * itself (`ternParks`). Such a `tern ls` lists among `detached` every pane in no tab, also one
   * parked in a session that has closed since, which no window can bring back. Asked only while `tern
   * ls` lists a pane in no tab, and again only once those panes or Tern's sessions change, or after
   * `DECKS_TTL_MS` (a plugin installed or updated meanwhile).
   */
  let decksCache: { key: string; at: number; value: Promise<Set<string> | null> } | null = null;
  /** The running or last decks ask: one at a time, as they share the request files. */
  let decksAsk: Promise<unknown> = Promise.resolve();
  async function ternDecks(tree: Promise<{ out: string; error: string | null }>): Promise<Set<string> | null> {
    let parsed: Obj = {};
    try {
      parsed = obj(JSON.parse((await tree).out));
    } catch {}
    if (ternParks(parsed)) return null;
    const parked = arr(parsed.detached).map((b) => String(obj(b).id)).sort();
    if (!parked.length) return new Set();
    const key = JSON.stringify([parked, ternSessionsOf(parsed).map((s) => s.id)]);
    if (decksCache?.key !== key || Date.now() - decksCache.at > DECKS_TTL_MS) {
      const value = decksAsk.then(askDecks);
      decksAsk = value;
      decksCache = { key, at: Date.now(), value };
    }
    return decksCache.value;
  }
  async function askDecks(): Promise<Set<string> | null> {
    const { plugin } = await ternPlugin();
    // 0.2 and older don't know `decks`: Tern would open the request as a file.
    if (!plugin || plugin.status !== "ready" || pluginBefore(plugin, 3)) return null;
    const dir = join(CONFIG_DIR, "tern-awui-requests");
    const file = join(dir, "decks-0");
    const out = join(dir, "decks.out");
    try {
      mkdirSync(dir, { recursive: true });
      rmSync(out, { force: true });
      writeFileSync(file, "decks 0\n");
      // The plugin writes its answer before the open returns.
      await tern(["open", file]);
      const text = await readFile(out, "utf8");
      return new Set(text.split("\n").filter((l) => /^\d+$/.test(l)));
    } catch {
      return null;
    } finally {
      rmSync(file, { force: true });
      rmSync(out, { force: true });
    }
  }

  /**
   * The browser blocks `tern browser` can capture: those of the first Tern window, the one it addresses
   * without `--window`. A page elsewhere has no picture the phone could show, so the list leaves it
   * out. Asked only while `tern ls` lists a browser block, again once those change or after
   * `PAGES_TTL_MS` (a page's window opened or closed meanwhile); a failed ask isn't kept and lists none.
   */
  let pagesCache: { key: string; at: number; value: Promise<Set<string> | null> } | null = null;
  async function ternPages(tree: Promise<{ out: string; error: string | null }>): Promise<Set<string>> {
    let parsed: Obj = {};
    try {
      parsed = obj(JSON.parse((await tree).out));
    } catch {}
    const ids = blocksIn(parsed)
      .filter((b) => str(b.browser))
      .map((b) => String(b.id))
      .sort();
    if (!ids.length) return new Set();
    const key = ids.join(",");
    let entry = pagesCache;
    if (entry?.key !== key || Date.now() - entry.at > PAGES_TTL_MS) {
      const asked = {
        key,
        at: Date.now(),
        value: tern(["browser", '{"op":"blocks"}', "--timeout", "5"]).then(({ out }) => {
          try {
            return new Set(arr(obj(obj(JSON.parse(out)).ok).blocks).map((p) => String(obj(p).block)));
          } catch {
            return null;
          }
        }),
      };
      pagesCache = entry = asked;
      void asked.value.then((v) => {
        if (!v && pagesCache === asked) pagesCache = null;
      });
    }
    return (await entry.value) ?? new Set();
  }

  /** tern-awui's Tern plugin as `tern plugin list` reports it (undefined: not installed); `failed` when that list can't be read. */
  async function ternPlugin(): Promise<{ plugin?: Obj; failed?: string }> {
    const plugins = await tern(["plugin", "list", "--json"]);
    try {
      return { plugin: arr(obj(JSON.parse(plugins.out)).plugins).map(obj).find((p) => p.id === "tern-awui") };
    } catch {
      return { failed: plugins.error ?? "unreadable list" };
    }
  }

  /** Whether the plugin is a 0.x older than 0.`minor`: it would open a request it doesn't know as a file. */
  function pluginBefore(plugin: Obj, minor: number): boolean {
    const version = /^0\.(\d+)\./.exec(str(plugin.version));
    return !!version && Number(version[1]) < minor;
  }

  async function buildState(): Promise<State> {
    const treeCall = ternTree();
    const [ls, agents, settings, decks, pages] = await Promise.all([treeCall, readAgents(hibernatedSessions(treeCall)), ompSettings(), ternDecks(treeCall), ternPages(treeCall)]);
    let tree: Obj = {};
    try {
      tree = obj(JSON.parse(ls.out));
    } catch {}
    const groups = new Map<string, Item[]>();
    const counts: Record<string, number> = { working: 0, blocked: 0, idle: 0 };
    // What a session's extension should be: this server's protocol and the checkout's file.
    const current = { protocol: PROTOCOL, build: extension.build() };
    // Parked panes are listed apart from the tabs: under their session's `parked` (Tern 1.0.2 and
    // newer), or all together as `detached` before.
    const native = ternParks(tree);
    const decked = parkedIn(tree);
    const detached = arr(tree.detached).map(obj);
    const parked = new Set([...decked, ...detached].map((b) => String(b.id)));
    // In no tab and in no deck of this window: parked in a Tern session that has closed since.
    const stranded = new Set(native ? detached.map((b) => String(b.id)) : decks ? [...parked].filter((id) => !decks.has(id)) : []);
    // Every block, and the Tern session whose tab holds it; parked ones are in none.
    const blocks: Obj[] = [];
    const sessionOf = new Map<string, string>();
    for (const s of arr(tree.sessions).map(obj))
      for (const t of arr(s.tabs))
        for (const b of arr(obj(t).blocks).map(obj)) {
          blocks.push(b);
          sessionOf.set(String(b.id), str(s.name));
        }
    blocks.push(...decked, ...detached);
    // Every distinct cwd at once; only a cwd seen for the first time waits for git.
    const cwds = [...new Set(blocks.map((b) => str(b.cwd, HOME)))];
    const repos = new Map(await Promise.all(cwds.map((cwd) => repoOf(cwd, HOME, invalidateState).then((r) => [cwd, r] as const))));
    for (const b of blocks) {
      const id = String(b.id);
      const file = str(b.file);
      const page = str(b.browser) || null;
      const program = str(b.program);
      // Canvas blocks (whiteboards, plugin panels, `tern.canvas`) and Tern's other native blocks (listed
      // with an empty program) have no terminal, file or page the phone could show, and a page outside
      // the window `tern browser` reaches has no picture: the list leaves them out.
      if (page ? !pages.has(id) : !file && (b.canvas != null || b.program === "" || program.startsWith("tern."))) continue;
      const agent = agents.get(id) ?? null;
      const bridge = bridges.get(id);
      const cwd = str(b.cwd, HOME);
      const note = /^note:([0-9a-f]+)$/.exec(file)?.[1];
      const doc = note ? join(NOTES_DIR, `${note}.md`) : file && isAbsolute(file) ? file : null;
      // Tern leaves file and browser blocks untitled: name them after the file or the page's host, with a glyph.
      const raw = str(b.title).trim() || (note ? "Note" : doc ? basename(doc) : page ? URL.parse(page)?.host || page : basename(str(b.program, id)));
      const t = splitTitle(raw);
      const icon = t.icon ?? (doc ? docIcon(doc, !!note) : page ? "\u{F059F}" /* md-web */ : null);
      const { project, branch } = repos.get(cwd)!;
      // Tern hibernates omps at rest. One whose session `tern inspect` didn't name still wakes on a message.
      const hibernated = isAsleep(b) && (!!agent || /^omp(\s|$)/.test(str(b.command)));
      const status = bridge?.state.status || (hibernated && agent ? "idle" : null);
      // The bridge's clock starts at its connect; an idle session dates from its last entry.
      const since = status === "idle" && agent?.lastActivity ? agent.lastActivity : (bridge?.state.since ?? 0);
      // The counts follow the list: a parked pane shows there only while it needs you (web/lib.ts onList).
      if (status && (!parked.has(id) || status === "blocked" || unseen.has(id))) counts[status] = (counts[status] ?? 0) + 1;
      // A bridge that hasn't reported yet (no status) has nothing to compare.
      const mismatch = bridge?.state.status ? sessionMismatch(bridge.state, current) : null;
      if (bridge && mismatch === "older") askRestart(bridge);
      const list = groups.get(project) ?? [];
      list.push({
        block: id,
        icon,
        tag: t.tag,
        title: t.title,
        cwd,
        project,
        branch: doc || page ? null : branch,
        agent,
        live: bridge
          ? {
              model: bridge.state.model,
              thinking: bridge.state.thinking,
              levels: bridge.state.levels,
              tiers: bridge.state.tiers,
              tier: bridge.state.tier,
              jobs: bridge.state.jobs,
              protocol: bridge.state.protocol,
              caps: bridge.state.caps,
              build: bridge.state.build,
              mismatch,
              restart: bridge.restart === true,
            }
          : null,
        status,
        starting: !bridge && !hibernated && b.exited == null && /^omp(\s|$)/.test(str(b.command)),
        hibernated,
        activity:
          status === "working"
            ? bridge?.state.run?.intent || null
            : status === "blocked"
              ? (asking.get(id) ?? (bridge?.state.approval ? approvalQuestion(bridge.state.approval) : null))
              : null,
        since,
        doc,
        page,
        unseen: unseen.get(id) ?? null,
        parked: parked.has(id),
        stranded: stranded.has(id),
        ternSession: parked.has(id) ? null : sessionOf.get(id) || null,
      });
      groups.set(project, list);
    }
    // A successful empty list means the last pane closed; a failed or malformed list proves nothing.
    const open = new Set([...groups.values()].flatMap((items) => items.map((i) => i.block)));
    if (!ls.error && Array.isArray(tree.sessions)) {
      for (const pane of unseen.keys()) if (!open.has(pane)) markSeen(pane);
      for (const pane of owedAsks.keys()) if (!open.has(pane)) owedAsks.delete(pane);
      forgetRepos(new Set(cwds));
    }
    // Newest activity first, within projects and between them.
    const activity = (i: Item) => i.since;
    const projects = [...groups].map(([name, items]) => ({ name, items: items.sort((x, y) => activity(y) - activity(x)) }));
    projects.sort((x, y) => activity(y.items[0]) - activity(x.items[0]));
    const app = buildId();
    return {
      projects,
      counts,
      roles: settings.roles,
      ternSessions: ternSessionsOf(tree),
      parkFiles: native,
      badge: unseen.size,
      missedCalls: missedView(),
      at: Date.now(),
      app,
      extension: { ...extension.install(), path: INSTALLED_EXTENSION, repo: REPO, windows: process.platform === "win32" },
      update: updates.update,
    };
  }

  /** dist/'s build id, "" until `bun run build` has run; reread only when the file's stamp changes (a stat, no read, per request). */
  let buildIdCache = { stamp: "", id: "" };
  function buildId(): string {
    const st = statSync(join(DIST, "build-id"), { throwIfNoEntry: false });
    const stamp = st ? `${st.ino}:${st.size}:${st.mtimeMs}` : "";
    if (stamp !== buildIdCache.stamp) {
      let id = "";
      try {
        id = st ? readFileSync(join(DIST, "build-id"), "utf8").trim() : "";
      } catch {}
      buildIdCache = { stamp, id };
    }
    return buildIdCache.id;
  }

  let stateCache: { at: number; value: Promise<State> } | null = null;
  function getState(): Promise<State> {
    if (!stateCache || Date.now() - stateCache.at > STATE_TTL_MS) stateCache = { at: Date.now(), value: buildState() };
    return stateCache.value;
  }
  type StateView = { key: string; order: [string, string[]][]; rows: Map<string, string> };
  const stateViews = new WeakMap<State, StateView>();
  /**
   * What a stream compares to skip an unchanged list (`at` aside), the row order and each row's
   * serialised form for patches; worked out once per built state, not per stream.
   */
  function stateView(s: State): StateView {
    let view = stateViews.get(s);
    if (!view) {
      const rows = rowKeys(s);
      const order: [string, string[]][] = s.projects.map((p) => [p.name, p.items.map((i) => i.block)]);
      view = { rows, order, key: `${JSON.stringify([order, s.counts, s.roles, s.ternSessions, s.parkFiles, s.extension, s.badge, s.app, s.missedCalls, s.update])}\0${[...rows.values()].join("\0")}` };
      stateViews.set(s, view);
    }
    return view;
  }

  /** Open streams, each rechecking the list (and its block) when called. */
  const stateWatchers = new Set<() => void>();
  let stateTimer: Timer | null = null;
  /** The list may have changed: drop the cache and have every open stream recheck, in one batch. */
  function invalidateState() {
    stateCache = null;
    wakeStreams();
  }
  /** Has every open stream recheck, in one batch, keeping the built list (what changed isn't in it). */
  function wakeStreams() {
    // Sockets closing during `stop` report here too.
    if (stopped) return;
    stateTimer ??= setTimeout(() => {
      stateTimer = null;
      for (const fn of stateWatchers) fn();
    }, timings.stateBatchMs);
  }
  /** Tern's own blocks may have changed (opened, closed, moved, retitled): `tern ls` runs again too. */
  function invalidateTree() {
    treeCache = null;
    invalidateState();
  }
  const safety = setInterval(() => {
    if (stateWatchers.size) invalidateTree();
    void waiting.check(stateWatchers.size > 0).catch((error) => console.error("waiting check failed", error));
  }, SAFETY_MS);

  /** Sterna's waits; off without it. Every stream carries them, and it pushes what newly waits on the user. */
  const waiting = new WaitingWatch({
    env,
    home: HOME,
    run: (argv) => commandOutput(["python3", ...argv], WAITING_TIMEOUT_MS),
    changed: wakeStreams,
    onMe: (fresh) => void notifyWaiting(fresh).catch((error) => console.error("push failed", error)),
    owed: owedWaits,
    batchMs: timings.waitingBatchMs,
  });

  const updates = new UpdateCheck({ version: VERSION, latest: options.latestRelease ?? githubRelease, changed: invalidateState });
  if (env.TERN_AWUI_UPDATE_CHECK !== "off") updates.start();

  const presence = options.presence ?? (env.TERN_AWUI_NOTIFY === "always" ? null : (report: (p: Presence) => void) => watchDesk(env, AWAY_AFTER_MS, report));
  // What the last server held waits for the first report: the user may still be at the desktop.
  if (presence && (owedAsks.size || owedWaits.size)) atDesk = true;
  const stopPresence = presence?.(onPresence);

  /** The running `tern events`, killed by `stop`. */
  let ternEvents: Subprocess | null = null;
  /** Wakes the retry wait at `stop`. */
  let cancelRetry: (() => void) | undefined;

  /**
   * Rebuilds the list on Tern's own changes (panes opened, closed or moved, titles, cwds) instead of
   * polling `tern ls`. Pane output has no event; terminal screens stay polled while open.
   */
  async function followTernEvents() {
    while (!stopped) {
      try {
        const proc = Bun.spawn(["tern", "events"], { env, stdout: "pipe", stderr: "ignore", stdin: "ignore" });
        ternEvents = proc;
        const decoder = new TextDecoder();
        let buf = "";
        for await (const chunk of proc.stdout) {
          buf += decoder.decode(chunk, { stream: true });
          const lines = buf.split("\n");
          buf = lines.pop() ?? "";
          for (const line of lines) {
            let event = "";
            try {
              event = str(obj(JSON.parse(line)).event);
            } catch {}
            // Every CLI call (this server's own `tern ls` and `capture` too) logs a client pair.
            if (event && !event.startsWith("client_")) invalidateTree();
          }
        }
        await proc.exited;
      } catch {}
      ternEvents = null;
      // The daemon restarting or tern updating; the safety recheck covers the gap.
      if (stopped) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timings.ternEventsRetryMs);
        cancelRetry = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      cancelRetry = undefined;
    }
  }
  const following = followTernEvents();

  // omp writes a recap to history.db when a session goes idle, after the status change. It writes
  // there after every prompt too (prompt history): only a change in the recaps rebuilds the list.
  let recapsSeen = fromHistory(recapMark, "");
  let recapTimer: Timer | null = null;
  let historyWatcher: FSWatcher | null = null;
  try {
    historyWatcher = watch(dirname(HISTORY_DB), (_e, f) => {
      if (!f?.startsWith("history.db") || recapTimer) return;
      // One look per burst of writes (the db, its -wal and -shm), once they have landed.
      recapTimer = setTimeout(() => {
        recapTimer = null;
        const mark = fromHistory(recapMark, "");
        if (mark === recapsSeen) return;
        recapsSeen = mark;
        invalidateState();
      }, timings.stateBatchMs);
    });
    historyWatcher.on("error", () => {});
  } catch {}
  // `bun run build` swaps dist/ in with a rename: open pages learn the new id and reload.
  let distWatcher: FSWatcher | null = null;
  try {
    const distName = basename(resolve(DIST));
    distWatcher = watch(dirname(resolve(DIST)), (_e, f) => f === distName && invalidateState());
    distWatcher.on("error", () => {});
  } catch {}

  /** A session as push notifications and calls name it. */
  const sessionTitle = (item: Item | undefined) => (item ? `${item.tag ? `${item.tag}: ` : ""}${item.title}` : "omp");

  async function findItem(block: string): Promise<Item | undefined> {
    const s = await getState();
    for (const p of s.projects) for (const i of p.items) if (i.block === block) return i;
  }

  /** Park requests running per block: a second tap (same target) joins the first, any other waits for it. */
  const parking = new Map<string, { park: boolean; session: string | null; done: Promise<string | null> }>();

  /**
   * Parks a pane in Tern, or unparks it into a tab of its own, in Tern session `session` (an id)
   * when given; null once `tern ls` shows it there. `native`: Tern parks from its CLI (`ternParks`).
   */
  function parkPane(block: string, park: boolean, session: string | null, native: boolean): Promise<string | null> {
    const running = parking.get(block);
    if (running?.park === park && running.session === session) return running.done;
    const entry = { park, session, done: (running?.done ?? Promise.resolve(null)).then(() => requestPark(block, park, session, native)) };
    parking.set(block, entry);
    void entry.done.then(() => parking.get(block) === entry && parking.delete(block));
    return entry.done;
  }

  /**
   * Tern 1.0.2 and newer park and unpark from the CLI. Older ones can't: tern-awui's Tern plugin
   * (tern-plugin/) does, claiming a `tern open` of a request file. Without the plugin that open would
   * show the file, so it is checked first.
   */
  async function requestPark(block: string, park: boolean, session: string | null, native: boolean): Promise<string | null> {
    const verb = park ? "park" : "unpark";
    let file: string | null = null;
    if (!native) {
      const { plugin, failed } = await ternPlugin();
      if (failed) return `tern plugin list failed (${failed}): parking needs a Tern with plugins`;
      if (!plugin) return `To ${verb} panes, Tern needs tern-awui's plugin: run \`bun install.ts\` again`;
      if (plugin.status !== "ready") return `tern-awui's Tern plugin isn't ready (${str(plugin.status, "no status")}): see \`tern plugin list\``;
      // 0.1 reads only `unpark <pane>`; a request it doesn't know would open as a file instead.
      if (session && pluginBefore(plugin, 2))
        return "tern-awui's Tern plugin predates unparking into a chosen session: run `tern plugin reload tern-awui`";
      file = join(CONFIG_DIR, "tern-awui-requests", `${verb}-${block}`);
    }
    try {
      if (file) {
        mkdirSync(dirname(file), { recursive: true });
        // The plugin acts only on a file holding exactly this line.
        writeFileSync(file, `${verb} ${block}${session ? ` ${session}` : ""}\n`);
        // The plugin claims the open, so tern reports that no file block opened: only the list tells.
        await tern(["open", file]);
      } else {
        // Unparked into a tab of its own, leaving the desktop on what it shows: the phone opens the pane.
        const moved = await tern(park ? ["park", block] : ["unpark", block, ...(session ? [session] : []), "--no-focus"]);
        if (moved.error) return moved.error;
      }
      // The window moves the pane, then publishes the layout `tern ls` reads.
      for (let tries = 0; tries < 10; tries++) {
        const ls = await tern(["ls", "--json"]);
        if (ls.error) return ls.error;
        const tree = obj(JSON.parse(ls.out));
        const sessions = arr(tree.sessions).map(obj);
        const tabs = sessions.filter((s) => !session || String(s.id) === session);
        // A pane in `detached` on Tern 1.0.2 is stranded, not parked.
        const there = park ? (native ? parkedIn(tree) : arr(tree.detached)) : tabs.flatMap((s) => arr(s.tabs).flatMap((t) => arr(obj(t).blocks)));
        if (there.some((b) => String(obj(b).id) === block)) return null;
        await Bun.sleep(timings.parkPollMs);
      }
      return `Tern didn't ${verb} it`;
    } catch (err) {
      return `${verb}: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      if (file) rmSync(file, { force: true });
      invalidateTree();
    }
  }

  // ---------- transcript ----------

  const sessionPaths = new Map<string, string>();
  function transcriptPath(sessionId: string): string | null {
    const hit = sessionPaths.get(sessionId);
    if (hit && existsSync(hit)) return hit;
    if (!/^[\w-]+$/.test(sessionId)) return null;
    try {
      for (const rel of new Bun.Glob(`*/*_${sessionId}.jsonl`).scanSync(SESSIONS_DIR)) {
        const full = join(SESSIONS_DIR, rel);
        sessionPaths.set(sessionId, full);
        return full;
      }
    } catch {
      // omp can connect before it creates the sessions folder.
    }
    return null;
  }

  /** A session's chat as parsed from its transcript, with recaps; local images not yet attached. */
  async function parseSessionChat(sessionId: string, limit: number): Promise<{ entries: ChatEntry[] } | null> {
    const path = transcriptPath(sessionId);
    if (!path) return null;
    // The session's own leaf: its bridge knows it even before anything is appended after a rewind.
    const leaf = [...bridges.values()].find((b) => b.state.sessionId === sessionId)?.state.leaf ?? "";
    const chat = await readChatFile(path, leaf, limit);
    const recaps = fromHistory((db) => querySessionRecaps(db, sessionId), []);
    return { entries: withRecaps(chat.entries, recaps) };
  }

  /**
   * Local images go onto a copy of each entry: a shared parse stays image-free, and every delivery
   * rechecks the image files (one overwritten in place gets its new hash). `cwd`: the session's folder.
   */
  function withImages(chat: { entries: ChatEntry[] }, transcript: string | null, cwd: string | undefined): Promise<{ entries: ChatEntry[] }> {
    return transcriptImages.attach({ entries: chat.entries.map((e) => ({ ...e })) }, transcript ? localDirOf(transcript) : undefined, cwd);
  }

  /** A session's `local://` folder: beside its transcript, named like it without `.jsonl`. Its subagents share it. */
  function localDirOf(transcript: string): string {
    return join(transcript.replace(/\.jsonl$/, ""), "local");
  }

  /** Each shared parse's keys, serialised once for every stream that sends it. */
  const parsedKeys = new WeakMap<{ entries: ChatEntry[] }, ChatKeys>();
  /**
   * A shared parse (none: an empty chat) with its images attached, and the keys a stream compares
   * it by. Only entries that got images are serialised again: their hashes can change between
   * deliveries; every other entry is the parse's own, unchanged.
   */
  async function chatToSend(parsed: { entries: ChatEntry[] } | null, transcript: string | null, cwd: string | undefined): Promise<{ chat: { entries: ChatEntry[] }; keys: ChatKeys }> {
    if (!parsed) return { chat: { entries: [] }, keys: { rest: "{}", entries: [] } };
    let shared = parsedKeys.get(parsed);
    if (!shared) parsedKeys.set(parsed, (shared = chatKeys(parsed)));
    const base = shared;
    const chat = await withImages(parsed, transcript, cwd);
    const entries = chat.entries.map((e, i) => (e.role === "assistant" && e.imageSources ? JSON.stringify(e) : base.entries[i]));
    return { chat, keys: { rest: JSON.stringify({ ...chat, entries: undefined }), entries } };
  }

  async function readChat(sessionId: string, limit: number, cwd: string | undefined): Promise<{ entries: ChatEntry[] } | null> {
    const chat = await parseSessionChat(sessionId, limit);
    return chat && withImages(chat, transcriptPath(sessionId), cwd);
  }

  /** A session's recent conversation for a voice call's model (`voiceContext`); "" when the transcript is slow to read. */
  async function sessionVoiceContext(sessionId: string): Promise<string> {
    const read = parseSessionChat(sessionId, 40).catch(() => null);
    const chat = await Promise.race([read, Bun.sleep(VOICE_CONTEXT_MS).then(() => null)]);
    return voiceContext(chat?.entries ?? []);
  }

  /**
   * The tool call a blocked pane asks to allow, with its arguments whole from the transcript (null
   * when the transcript's tail doesn't hold the call); null when it waits on nothing of the kind.
   * An extension from before protocol 5 reports no approvals: then the newest call without a
   * result, unless an open question is what blocks it; without arguments when several calls lack
   * a result (which one asks is a guess, so it can only be denied).
   */
  async function approvalView(pane: string): Promise<ApprovalView | null> {
    const s = bridges.get(pane)?.state;
    if (!s || s.status !== "blocked" || (!s.approval && s.protocol >= 5)) return null;
    const path = transcriptPath(s.sessionId);
    const call = path ? await readPendingCall(path, s.approval?.id ?? "").catch(() => null) : null;
    if (!s.approval) {
      if (!call) return null;
      const ask = (await parseSessionChat(s.sessionId, 20).catch(() => null))?.entries.findLast((e) => e.role === "ask");
      if (ask?.role === "ask" && ask.answer === null) return null;
    }
    const args = call?.args
      ? Object.entries(call.args)
          .filter(([key]) => key !== "i")
          .map(([key, value]) => ({ key, value: typeof value === "string" ? value : JSON.stringify(value) }))
      : null;
    return s.approval ? { ...s.approval, args } : { id: call!.id, tool: call!.name, reason: "", args };
  }

  const subagentFacts = new Map<string, SubagentFacts>();
  /** A session's subagents; none while its omp is neither bridged nor hibernated (its transcript is unknown then). */
  async function readSubagents(item: Item): Promise<Subagent[]> {
    const transcript = item.agent ? transcriptPath(item.agent.sessionId) : null;
    return transcript ? listSubagents(subagentDir(transcript), item.live?.jobs ?? [], subagentFacts) : [];
  }

  /**
   * A block's screen. omp agents render as Tern surfaces, read as text with --surfaces (their
   * HTML runs to megabytes). Plain terminals come as Tern's colored HTML: one screen of
   * `<pre><span style=…>`, which the phone sanitizes before showing.
   */
  async function readScreen(block: string, agent: boolean): Promise<{ text: string; html: boolean }> {
    if (!agent) return { text: (await tern(["capture", block, "--html"], 15_000)).out, html: true };
    const { out } = await tern(["capture", block, "--surfaces"], 15_000);
    return { text: out.replace(/\s+$/, "").split("\n").slice(-SCREEN_LINES).join("\n"), html: false };
  }

  /**
   * A browser block's page: its address and title, and a full-page JPEG as a data URL; `error` when
   * Tern couldn't take one (the block sits in another window, the page failed). A capture makes the
   * page driven, so a page no script drove before is released again, its settings untouched; one a
   * script drives stays as it was.
   */
  async function readPage(block: string): Promise<PageShot> {
    const op = async (o: string): Promise<{ ok: Obj; error: string | null }> => {
      const { out, error } = await tern(["browser", o, "--timeout", "15"], 20_000);
      try {
        const res = obj(JSON.parse(out));
        return { ok: obj(res.ok), error: res.error ? str(obj(res.error).message, "failed") : null };
      } catch {
        return { ok: {}, error: error ?? "unreadable answer" };
      }
    };
    const listed = await op('{"op":"blocks"}');
    const known = arr(listed.ok.blocks).map(obj).find((p) => String(p.block) === block);
    if (!known) return { url: "", title: "", image: null, error: listed.error ?? "Tern's window doesn't show this page" };
    const shot = await op(`{"op":"capture","block":${block},"full":true,"format":"jpeg","quality":70}`);
    if (known.driven !== true) await op(`{"op":"release","block":${block}}`);
    const data = str(shot.ok.data);
    return {
      url: str(known.url),
      title: str(known.title),
      image: data ? `data:${str(shot.ok.mime, "image/jpeg")};base64,${data}` : null,
      error: data ? null : (shot.error ?? "no picture"),
    };
  }

  /**
   * The newest read of each transcript or screen, shared by every stream showing it: a read is
   * reused while its `tag` (the file's stamp, or the screen's time slot) holds. The oldest of more
   * than 32 entries goes; a failed read isn't kept.
   */
  const sharedReads = new Map<string, { tag: string; value: Promise<unknown> }>();
  function sharedRead<T>(key: string, tag: string, read: () => Promise<T>): Promise<T> {
    const hit = sharedReads.get(key);
    if (hit?.tag === tag) return hit.value as Promise<T>;
    const value = read();
    sharedReads.delete(key);
    sharedReads.set(key, { tag, value });
    if (sharedReads.size > 32) sharedReads.delete(sharedReads.keys().next().value!);
    value.catch(() => sharedReads.get(key)?.value === value && sharedReads.delete(key));
    return value;
  }

  /** Input changes the screen: the next poll captures it again instead of reusing this slot's capture. */
  function forgetScreen(block: string) {
    sharedReads.delete(`screen:${block}:true`);
    sharedReads.delete(`screen:${block}:false`);
  }

  // ---------- input ----------

  async function sendKeys(block: string, keys: string[]): Promise<string | null> {
    const bad = keys.find((k) => KEYS[k] !== true);
    if (bad !== undefined) return `key not allowed: ${bad}`;
    if (!keys.length) return null;
    return pressKeys(block, keys);
  }

  /** Types keys into a pane unchecked: only for keys the server picks itself (see `sendKeys` for the phone's). */
  async function pressKeys(block: string, keys: string[]): Promise<string | null> {
    const { error } = await tern(["send", block, "keys", ...keys]);
    forgetScreen(block);
    return error;
  }

  async function sendText(block: string, text: string): Promise<string | null> {
    // `--` so text starting with `-` (`--help`, `-h`) is typed, not read as tern's own flags.
    const { error } = await tern(["send", block, text.includes("\n") ? "paste" : "text", "--", text]);
    forgetScreen(block);
    return error;
  }

  /** Sends still running, by block and the phone's id. */
  const sending = new Map<string, Promise<string | null>>();
  /** Sends that succeeded, by block and the phone's id, and when: a resend within SENT_TTL_MS is a no-op. Oldest first. */
  const sent = new Map<string, number>();
  /** Whether a send with this key is running, or succeeded within SENT_TTL_MS. */
  function sentRecently(key: string): boolean {
    const at = sent.get(key);
    return sending.has(key) || (at !== undefined && Date.now() - at < SENT_TTL_MS);
  }

  /**
   * Runs a phone's send once per `id`: a resend with the id of a send still running waits for that
   * one, and a resend of one that succeeded in the last 10 minutes does nothing, so a retry after a
   * lost reply doesn't prompt omp twice. A failed send is forgotten, so its retry runs again.
   * Without an id, every call runs.
   */
  async function sendOnce(block: string, id: string, run: () => Promise<string | null>): Promise<string | null> {
    if (!id) return run();
    const key = `${block} ${id}`;
    const now = Date.now();
    for (const [k, at] of sent) {
      if (now - at < SENT_TTL_MS) break;
      sent.delete(k);
    }
    if (sent.has(key)) return null;
    const running = sending.get(key);
    if (running) return running;
    const result = run();
    sending.set(key, result);
    try {
      const error = await result;
      if (!error) {
        sent.set(key, Date.now());
        if (sent.size > SENT_MAX) sent.delete(sent.keys().next().value!);
      }
      return error;
    } finally {
      sending.delete(key);
    }
  }

  /**
   * Submits a prompt: through the bridge's draft when connected, else typed into the pane; once per
   * `id` (see `sendOnce`; omp also skips an image or follow-up id it already took). A prompt that
   * went drops the pane's scheduled continue: the session has its next instruction.
   */
  function submit(block: string, text: string, images: PromptImage[], followUp: boolean, id = ""): Promise<string | null> {
    return sendOnce(block, id, async () => {
      const error = await submitOnce(block, text, images, followUp, id);
      if (!error) cancelContinue(block);
      return error;
    });
  }

  /**
   * Sends the server's own message to the pane's omp (a deny's reason, a usage-limit continue): a
   * turn when idle, a steer while it works. It never goes through the editor, so a draft typed there
   * stays and no key lands in a dialog that opened meanwhile. Needs the bridge at protocol 6.
   * `id`: omp skips a resend of one it already took.
   */
  async function steer(block: string, text: string, id = ""): Promise<string | null> {
    const b = bridges.get(block);
    if (!b) return "omp is not connected to tern-mobile";
    if (b.state.protocol < 6) return OLD_EXTENSION;
    return bridgeError(await bridgeRequest(b, { t: "send", text, images: [], keepDraft: true, ...(id && { id }) }), "omp did not take the message");
  }

  /** Images need the bridge (a terminal can't take them); they go to omp as one user message. */
  async function submitOnce(block: string, text: string, images: PromptImage[], followUp: boolean, id: string): Promise<string | null> {
    const b = bridges.get(block);
    if (images.length || followUp) {
      if (!b) return `${followUp ? "follow-ups" : "images"} need an omp session connected to tern-mobile (restart it)`;
      // `expected`: omp clears its editor only if it still holds the phone's draft, so desktop typing survives.
      const reply = await bridgeRequest(b, { t: "send", text, images, followUp, expected: b.state.text, ...(id && { id }) });
      return bridgeError(reply, "omp did not take the message");
    }
    if (!b) return (text && (await sendText(block, text))) || sendKeys(block, ["Enter"]);
    // Always set: the reported draft may be stale, and Enter must submit exactly the phone's text.
    const error = bridgeError(await bridgeRequest(b, { t: "set", text }), "omp did not take the draft");
    if (error) return error;
    return sendKeys(block, ["Enter"]);
  }

  // ---------- usage limits ----------

  const continueAfterMs = options.continueAfterMs ?? CONTINUE_AFTER_MS;
  const clock = options.now ?? Date.now;
  const CONTINUES_FILE = join(CONFIG_DIR, "continues.json");
  /**
   * A continue a phone set for a pane: sent at `at` if its session still rests, idle, on error entry
   * `entry`. `id`: omp skips a resend of one it already took (a retry after a lost reply).
   */
  type Appointment = { id: string; sessionId: string; entry: string; at: number };
  /** By pane, oldest set first; saved so a restarted server keeps them. */
  const appointments = new Map<string, Appointment>();
  const appointmentTimers = new Map<string, Timer>();
  if (existsSync(CONTINUES_FILE))
    try {
      for (const a of arr(JSON.parse(readFileSync(CONTINUES_FILE, "utf8"))).map(obj))
        if (/^\d+$/.test(str(a.block)) && str(a.sessionId) && str(a.entry) && typeof a.at === "number")
          appointments.set(str(a.block), { id: SEND_ID.test(str(a.id)) ? str(a.id) : crypto.randomUUID(), sessionId: str(a.sessionId), entry: str(a.entry), at: a.at });
    } catch {
      console.error(`${CONTINUES_FILE} is unreadable: scheduled continues are dropped`);
    }
  for (const block of appointments.keys()) armContinue(block);

  function saveContinues() {
    writePrivateFile(CONTINUES_FILE, JSON.stringify([...appointments].map(([block, a]) => ({ block, ...a }))));
  }

  /** Times a look at the pane's continue for `at`, its own time by default; one further off than setTimeout reaches is timed in steps. */
  function armContinue(block: string, at?: number) {
    clearTimeout(appointmentTimers.get(block));
    appointmentTimers.delete(block);
    const a = appointments.get(block);
    if (!a || stopped) return;
    const timer = setTimeout(() => {
      appointmentTimers.delete(block);
      void dueContinue(block);
    }, Math.min(Math.max((at ?? a.at) - clock(), 0), TIMER_MAX_MS));
    appointmentTimers.set(block, timer);
  }

  /** Drops the pane's continue: a prompt went to it, its session or omp changed, or a phone cancelled it. */
  function cancelContinue(block: string) {
    clearTimeout(appointmentTimers.get(block));
    appointmentTimers.delete(block);
    if (!appointments.delete(block)) return;
    saveContinues();
    publishLimit(block);
  }

  /** Sets the pane's continue for `at`, replacing any it had. */
  function setContinue(block: string, a: Appointment) {
    appointments.delete(block);
    appointments.set(block, a);
    for (const old of appointments.keys()) {
      if (appointments.size <= CONTINUES_MAX) break;
      cancelContinue(old);
    }
    saveContinues();
    armContinue(block);
    publishLimit(block);
  }

  /**
   * The error a session's active path ends on, null when it ends on none; undefined when its
   * transcript can't be read or the tail read doesn't reach the leaf. One read serves every look
   * while the file and the leaf stay the same.
   */
  function stopOf(sessionId: string, leaf: string): Promise<ErrorStop | null | undefined> {
    const path = transcriptPath(sessionId);
    const st = path ? statSync(path, { throwIfNoEntry: false }) : undefined;
    if (!path || !st) return Promise.resolve(undefined);
    const tag = `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}:${leaf}`;
    return sharedRead(`stop:${path}`, tag, () => readLastStop(path, leaf)).catch(() => undefined);
  }

  /** Whether the pane's session still rests, idle, on the errored turn its continue was set for; undefined when its transcript doesn't tell. */
  async function restsOn(b: Bridge, a: Appointment): Promise<boolean | undefined> {
    if (b.state.sessionId !== a.sessionId || b.state.status !== "idle") return false;
    const stop = await stopOf(a.sessionId, b.state.leaf);
    return stop === undefined ? undefined : stop?.id === a.entry;
  }

  /** Panes whose continue is being looked at; `again`: a report came meanwhile, so it is looked at once more after. */
  const firing = new Set<string>();
  const again = new Set<string>();
  /** The continue's time came (or its pane reported since): one look at a time per pane. */
  async function dueContinue(block: string) {
    if (firing.has(block)) return void again.add(block);
    firing.add(block);
    try {
      await fireContinue(block);
    } finally {
      firing.delete(block);
    }
    if (again.delete(block)) void reviewContinue(block);
  }

  /**
   * A due continue goes, as a message of the server's own (`steer`), if the session still rests on
   * that turn; it is dropped once the session moved on, or CONTINUE_LATE_MS after its time. Nothing
   * is ever typed into the pane: without its omp connected, it waits for omp's next report. A send
   * that failed, or a transcript that doesn't tell, tries again after CONTINUE_RETRY_MS, so the
   * banner keeps showing it until then.
   */
  async function fireContinue(block: string) {
    const a = appointments.get(block);
    if (!a || stopped) return;
    const now = clock();
    if (a.at > now) return armContinue(block);
    if (now - a.at > CONTINUE_LATE_MS) return cancelContinue(block);
    const b = bridges.get(block);
    // Its omp isn't connected, or hasn't reported since this server started: its first report looks again.
    if (!b?.state.status) return armContinue(block, a.at + CONTINUE_LATE_MS + 1);
    const leaf = b.state.leaf;
    const rests = await restsOn(b, a);
    // Cancelled or replaced meanwhile; or the pane moved, and the report that moved it looks again.
    if (appointments.get(block) !== a || stopped) return;
    if (bridges.get(block) !== b || b.state.leaf !== leaf || b.state.sessionId !== a.sessionId || b.state.status !== "idle") return void again.add(block);
    if (rests === false) return cancelContinue(block);
    if (rests === undefined) return armContinue(block, clock() + CONTINUE_RETRY_MS);
    const error = await steer(block, CONTINUE_TEXT, a.id);
    if (appointments.get(block) !== a) return;
    if (!error) return cancelContinue(block);
    console.error(`continue in pane ${block} failed: ${error}`);
    armContinue(block, clock() + CONTINUE_RETRY_MS);
  }

  /** A pane with a continue reported a change: a due one goes now; one whose session moved on (a turn started on the desktop) is dropped. */
  async function reviewContinue(block: string) {
    const a = appointments.get(block);
    const b = bridges.get(block);
    if (!a || !b) return;
    if (a.at <= clock()) return dueContinue(block);
    const rests = await restsOn(b, a);
    // Only a session known to have moved on drops it: a transcript that doesn't tell keeps it.
    if (rests === false && appointments.get(block) === a && bridges.get(block) === b) cancelContinue(block);
  }

  const usageCache = new Map<string, { at: number; value: Promise<unknown> }>();
  /** `omp usage --json` for one provider, run at most once a minute per provider; null when omp fails. */
  function ompUsage(provider: string): Promise<unknown> {
    const hit = usageCache.get(provider);
    if (hit && Date.now() - hit.at < USAGE_TTL_MS) return hit.value;
    const value = commandOutput(["omp", "usage", "--json", "--provider", provider], USAGE_TIMEOUT_MS).then((out) => {
      try {
        return JSON.parse(out ?? "") as unknown;
      } catch {
        return null;
      }
    });
    usageCache.set(provider, { at: Date.now(), value });
    return value;
  }

  /**
   * When a usage limit lifts: a `retry-after-ms` (or a reset date with its zone) in the message, else
   * omp's usage report, else the message's zone-less reset date read as local time (the provider's
   * zone is unknown); null when none of them tells a future time.
   */
  async function resetOf(stop: ErrorStop): Promise<number | null> {
    const said = resetFromMessage(stop.error, stop.ts);
    if (said?.exact && said.at > clock()) return said.at;
    const usage = stop.provider ? resetFromUsage(await ompUsage(stop.provider), stop.provider, clock()) : null;
    if (usage !== null) return usage;
    return said && said.at > clock() ? said.at : null;
  }

  /** The usage limit a pane's idle session stopped on, as its banner shows it; null when it stopped on none. */
  async function limitOf(pane: string): Promise<{ view: LimitView; stop: ErrorStop; sessionId: string } | null> {
    const s = bridges.get(pane)?.state;
    if (s?.status !== "idle" || !s.sessionId) return null;
    const stop = await stopOf(s.sessionId, s.leaf);
    const kind = stop && limitKind(stop.error);
    if (!stop || !kind) return null;
    const resetAt = kind === "wait" ? await resetOf(stop) : null;
    const a = appointments.get(pane);
    const continueAt = a?.sessionId === s.sessionId && a.entry === stop.id ? a.at : null;
    return { view: { kind, error: stop.error.slice(0, 500), resetAt, continueAt }, stop, sessionId: s.sessionId };
  }

  /** Per pane, the newest banner look: an older one finishing later (a slow `omp usage`) is not sent. */
  const limitLooks = new Map<string, number>();
  /** Starts a new banner look for the pane, so any older one still running is not sent. */
  function nextLimitLook(pane: string): number {
    const look = (limitLooks.get(pane) ?? 0) + 1;
    limitLooks.set(pane, look);
    return look;
  }
  /** Sends a pane's banner to the phones watching it (a phone opening the session included). */
  function publishLimit(pane: string) {
    if (!paneListeners.has(pane)) return;
    const look = nextLimitLook(pane);
    void limitOf(pane).then((limit) => limitLooks.get(pane) === look && emit(pane, "limit", limit?.view ?? null));
  }

  /** Per block, what the last send typed into its open ask: a resend after omp refused the form starts from there. */
  const appliedAnswers = new Map<string, { id: string } & Applied>();
  /**
   * Per block, the tool approval the phone answered last and when. A second answer to the same call
   * within ANSWER_DEDUP_MS (another phone, a resend racing omp's next report) is refused; after that,
   * a fresh snapshot still showing the dialog means omp ignored the key, and a retry may answer it.
   */
  const answeredApprovals = new Map<string, { id: string; at: number }>();
  const ANSWER_DEDUP_MS = 5000;

  /** Answers the pending ask dialog by typing its keys (see `answerSteps`); `omp`: the pane's omp release, "" if unknown. */
  async function answer(block: string, item: Item, body: Obj, omp: string): Promise<string | null> {
    const chat = item.agent ? await readChat(item.agent.sessionId, 80, item.cwd) : null;
    const ask = chat?.entries.findLast((e) => e.role === "ask");
    if (ask?.role !== "ask") return "this question is no longer open";
    const last = appliedAnswers.get(block);
    const applied = last && last.id === ask.id ? last : undefined;
    const steps = answerSteps(ask, body, applied, omp);
    if (typeof steps === "string") return steps;
    // Half typed, the form's state is unknown: forget it rather than count from a wrong one.
    appliedAnswers.delete(block);
    for (const step of steps) {
      const err = "keys" in step ? await sendKeys(block, step.keys) : await sendText(block, step.text);
      if (err) return err;
      await Bun.sleep(timings.answerStepMs);
    }
    appliedAnswers.set(block, { id: str(body.id), ...appliedAfter(ask, body, applied) });
    return null;
  }

  // ---------- http ----------

  function json(data: unknown, status = 200): Response {
    return Response.json(data, { status, headers: { "cache-control": "no-store", "content-security-policy": CSP } });
  }

  function draftPayload(b: Bridge | null) {
    return b ? { live: true, text: b.state.text } : { live: false, text: "" };
  }

  /** Every open stream's `finish`, called by `stop`. */
  const openStreams = new Set<() => void>();
  /**
   * One phone screen's updates. Nothing here polls on a timer except terminal screens (Tern has
   * no output event): the list is rechecked when `invalidateState` batches an event, and the open
   * transcript or file when its folder reports a write to it. `view=subagents` follows a session's
   * subagent list; `sub` one subagent's chat, read-only.
   */
  function stream(req: Request, block: string | null, view: string, sub: string | null): Response {
    const enc = new TextEncoder();
    let stop = false;
    const cleanups: (() => void)[] = [];
    let finish = () => {};
    return new Response(
      new ReadableStream({
        start(ctrl) {
          // Block lookup may have awaited the CLI while the request or server was stopped.
          if (stopped || req.signal.aborted) {
            ctrl.close();
            return;
          }
          const send = (event: string, data: unknown) => {
            if (!stop) ctrl.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
          };
          finish = () => {
            if (stop) return;
            stop = true;
            for (const fn of cleanups) fn();
            try {
              ctrl.close();
            } catch {}
          };
          req.signal.addEventListener("abort", finish);
          openStreams.add(finish);
          cleanups.push(() => openStreams.delete(finish));

          // A subagent screen shows none of the session's own draft, live text or queue.
          if (block && sub === null && view !== "subagents") {
            // Drafts, live text and btw answers go out the moment omp reports them.
            let lastDraft = "";
            const onPane = (event: string, data: unknown) => {
              if (event === "leaf") return void check();
              if (event === "draft") {
                const payload = JSON.stringify(data);
                if (payload === lastDraft) return;
                lastDraft = payload;
              }
              send(event, data);
            };
            cleanups.push(listenPane(block, onPane));
            const b = bridges.get(block) ?? null;
            onPane("draft", draftPayload(b));
            if (b?.live) onPane("live", b.live);
            if (b?.state.queued.length) onPane("queued", b.state.queued);
            // Always, null included: what the turn is doing, or nothing once it ended while away.
            onPane("run", b?.state.run ?? null);
            // Always, null included: the gauge comes only as this event, not in the list.
            void contextOf(b).then((context) => (bridges.get(block) ?? null) === b && onPane("context", context));
            // Always, null included: a reconnecting phone must drop state from an omp that restarted without stretch.ts.
            onPane("stretch", b?.state.stretch ?? null);
            // Always, null included: an approval answered while the phone was away must not linger.
            void approvalView(block).then((view) => (bridges.get(block) ?? null) === b && onPane("approval", view));
            // Always, null included: a limit left behind while the phone was away must not linger.
            // Through publishLimit's look: a slow first look can't overwrite a newer banner.
            publishLimit(block);
            // Always, null included: a call that ended while the phone was away must not linger.
            onPane("voice", b?.voice ?? null);
            // Opening a session on the phone is seeing its update.
            markSeen(block);
          }

          let lastState = "";
          /** The waits this stream sent last. */
          let lastWaiting = "";
          /** The rows this stream sent last; after the first full `state`, only changed rows go (`patch`). */
          let lastRows: Map<string, string> | null = null;
          let lastDetail = "";
          /** The chat this stream sent last; after the first full `chat`, only what changed goes (`chatpatch`). */
          let lastChat: ChatKeys | null = null;
          const sendChat = ({ chat, keys }: { chat: { entries: ChatEntry[] }; keys: ChatKeys }) => {
            const update = chatUpdate(chat, keys, lastChat);
            lastChat = keys;
            if (update) send(update[0], update[1]);
          };
          let timer: Timer | undefined;
          let followed: { path: string; watcher: FSWatcher } | null = null;
          cleanups.push(() => {
            clearTimeout(timer);
            followed?.watcher.close();
          });
          /**
           * Rechecks when `path` is written or replaced; its folder is watched, as editors save by
           * renaming. `folder`: `path` is a folder of transcripts, rechecked on any `.jsonl` write in it.
           */
          const follow = (path: string | null, folder = false) => {
            if (followed?.path === path) return;
            followed?.watcher.close();
            followed = null;
            // A check can resume after the phone left; cleanup already ran, so take nothing new.
            if (!path || stop) return;
            const name = basename(path);
            try {
              const watcher = folder
                ? watch(path, (_e, f) => f?.endsWith(".jsonl") && check())
                : watch(dirname(path), (_e, f) => f === name && check());
              watcher.on("error", () => {});
              followed = { path, watcher };
            } catch {
              // A missing folder (no subagent has started yet): the next check tries again.
            }
          };

          const step = async () => {
            const s = await getState();
            const list = stateView(s);
            if (list.key !== lastState) {
              lastState = list.key;
              if (lastRows) send("patch", statePatch(s, list.order, list.rows, lastRows));
              else send("state", s);
              lastRows = list.rows;
            }
            // Every stream: the list's popup, and a session's status line above its composer.
            await waiting.view();
            if (stop) return;
            if (waiting.key !== lastWaiting) {
              lastWaiting = waiting.key;
              send("waiting", waiting.held);
            }
            const item = block ? await findItem(block) : undefined;
            if (stop) return;
            clearTimeout(timer);
            if (sub !== null || view === "subagents") {
              // A session's subagents sit beside its transcript, known while its omp is bridged.
              const transcript = item?.agent ? transcriptPath(item.agent.sessionId) : null;
              if (sub === null) {
                follow(transcript && subagentDir(transcript), true);
                const list = item ? await readSubagents(item) : [];
                const etag = JSON.stringify(list);
                if (etag !== lastDetail) {
                  lastDetail = etag;
                  send("subagents", list);
                }
              } else {
                const path = transcript && subagentFile(transcript, sub);
                follow(path);
                const file = path && isTranscript(path) ? path : null;
                const st = file ? statSync(file) : null;
                const etag = st ? `${file}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}` : "none";
                if (etag !== lastDetail) {
                  // No bridge speaks for a subagent: its file's last entry is its leaf.
                  const sent = await chatToSend(file ? await sharedRead(`chat:${file}`, etag, () => readChatFile(file, "", 80)) : null, transcript, item?.cwd);
                  lastDetail = etag;
                  sendChat(sent);
                }
              }
            } else if (item?.page) {
              follow(null);
              // Like screens: every phone on this page shares one capture per slot.
              const slot = String(Math.floor(Date.now() / PAGE_POLL_MS));
              const page = await sharedRead(`page:${item.block}`, slot, () => readPage(item.block));
              const etag = `${page.url}\n${page.title}\n${page.error}\n${page.image}`;
              if (etag !== lastDetail) {
                lastDetail = etag;
                send("page", page);
              }
              if (!stop) timer = setTimeout(check, PAGE_POLL_MS - (Date.now() % PAGE_POLL_MS) + 5);
            } else if (item?.doc) {
              const path = item.doc;
              follow(path);
              const st = existsSync(path) ? statSync(path) : null;
              const etag = st ? `${path}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}` : "none";
              if (etag !== lastDetail) {
                const text = st && st.isFile() ? await Bun.file(path).slice(0, DOC_MAX_BYTES).text() : "";
                const markdown = /\.(md|markdown)$/i.test(path);
                const imageSources = markdown ? await transcriptImages.doc(text, path) : undefined;
                lastDetail = etag;
                send("doc", { text, markdown, imageSources, missing: !st, clipped: (st?.size ?? 0) > DOC_MAX_BYTES });
              }
            } else if (item?.agent && view === "chat") {
              const path = transcriptPath(item.agent.sessionId);
              follow(path);
              const st = path ? statSync(path) : null;
              // The recap: omp writes it to history.db once the session sat idle, with the transcript unchanged.
              const etag = st ? `${path}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}:${bridges.get(block!)?.state.leaf ?? ""}:${item.agent.recap}` : "none";
              if (etag !== lastDetail) {
                const sessionId = item.agent.sessionId;
                // Keyed by session: sessions without a transcript yet all have no path.
                const sent = await chatToSend(await sharedRead(`chat:session:${sessionId}`, etag, () => parseSessionChat(sessionId, 80)), path, item.cwd);
                lastDetail = etag;
                sendChat(sent);
              }
            } else {
              follow(null);
              if (!item) return;
              const agent = item.agent !== null || item.live !== null;
              const every = agent ? SCREEN_POLL_MS.agent : SCREEN_POLL_MS.terminal;
              // Polls land on slot boundaries, so every phone on this block shares one capture per slot.
              const slot = String(Math.floor(Date.now() / every));
              const screen = await sharedRead(`screen:${item.block}:${agent}`, slot, () => readScreen(item.block, agent));
              if (screen.text !== lastDetail) {
                lastDetail = screen.text;
                send("screen", screen);
              }
              if (!stop) timer = setTimeout(check, every - (Date.now() % every) + 5);
            }
          };

          // One check at a time; a trigger during one runs another right after it.
          let running = false;
          let again = false;
          const check = async () => {
            if (stop) return;
            if (running) return void (again = true);
            running = true;
            try {
              do {
                again = false;
                await step();
              } while (again && !stop);
            } catch (err) {
              send("error", { message: String(err) });
            } finally {
              running = false;
            }
          };
          stateWatchers.add(check);
          cleanups.push(() => stateWatchers.delete(check));
          const ping = setInterval(() => !stop && ctrl.enqueue(enc.encode(": ping\n\n")), PING_MS);
          cleanups.push(() => clearInterval(ping));
          void check();
        },
        cancel() {
          finish();
        },
      }),
      { headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" } },
    );
  }

  type Reply = { status: number; body: Obj };

  /**
   * The Tern session a launch names (`session`, from the phone's session chips), checked against
   * Tern's current sessions: null when it names none, a 400 reply when Tern has no such session.
   */
  async function launchSession(body: Obj): Promise<TernSession | null | Reply> {
    if (body.session == null) return null;
    const name = str(body.session);
    const ls = await ternTree();
    let sessions: TernSession[] = [];
    try {
      sessions = ternSessionsOf(obj(JSON.parse(ls.out)));
    } catch {}
    if (ls.error) return { status: 503, body: { error: `can't list Tern's sessions: ${ls.error}. Try again.` } };
    return sessions.find((s) => s.name === name) ?? { status: 400, body: { error: `Tern has no session named "${name}"` } };
  }

  /** Opens a Tern tab running `argv` in `cwd`, in Tern session `session` (a name) or the one Tern shows; the reply names its block. */
  async function newAgentTab(cwd: string, argv: string[], session: string | null): Promise<Reply> {
    const r = await tern(["new", "tab", ...(session ? [session] : []), "--cwd", cwd, "--json", "--", ...argv]);
    if (r.error) return { status: 502, body: { error: r.error } };
    invalidateTree();
    try {
      return { status: 200, body: { block: String(obj(JSON.parse(r.out)).block) } };
    } catch {
      return { status: 200, body: { ok: true } };
    }
  }

  /** Resumes in progress by tool and session id: a second tap, or another phone, waits for the first instead of starting a second agent on the transcript. */
  const resuming = new Map<string, Promise<Reply>>();

  const AGENT_NAMES: Record<ClosedAgent, string> = { omp: "omp", claude: "Claude Code", codex: "Codex" };
  /**
   * A Tern block's command that runs the tool: `omp …`, `/usr/bin/claude …`, `zsh -ic 'codex
   * resume …'`, and on Windows `C:\Tools\claude.exe …`, `codex.cmd …` or a quoted path.
   */
  const RUNS = Object.fromEntries(
    CLOSED_AGENTS.map((a) => [a, new RegExp(String.raw`(^|[\s/\\'"&;])${a}(\.(exe|cmd|bat|ps1))?(?=[\s'"&;]|$)`, "i")]),
  ) as Record<ClosedAgent, RegExp>;

  /**
   * Opens session `id` of `agent` in a new tab, or the pane already running it. Two agents on one
   * transcript would both append to it, so a tab Tern runs the tool in without a bridge (Claude
   * Code and Codex never have one; an omp without the extension, still starting, or reconnecting)
   * counts too: one whose command names the session is that pane, and one in the session's folder
   * asks for `force`.
   */
  async function resumeSession(agent: ClosedAgent, id: string, force: boolean, session: string | null): Promise<Reply> {
    let cwd: string;
    let argv: string[];
    if (agent === "omp") {
      const s = await getState();
      const open = s.projects.flatMap((p) => p.items).find((i) => i.agent?.sessionId === id);
      if (open) return { status: 200, body: { block: open.block } };
      const file = transcriptPath(id);
      if (!file) return { status: 404, body: { error: "no transcript for this session" } };
      cwd = await resumableCwd(file);
      // The transcript's path rather than its id, so omp has nothing to look up.
      argv = ["omp", "--resume", file];
    } else {
      const scan = await otherSessions(CLAUDE_DIR, CODEX_DIR);
      const session = scan.sessions.find((s) => s.agent === agent && s.id === id);
      if (!session && scan.late) return { status: 503, body: { error: `${AGENT_NAMES[agent]}'s files aren't answering. Try again.` } };
      if (!session) return { status: 404, body: { error: "no transcript for this session" } };
      cwd = await openableFolder(session.cwd);
      argv = agent === "claude" ? ["claude", "--resume", id] : ["codex", "resume", id];
    }
    if (!cwd) return { status: 409, body: { error: "its folder is gone or not responding" } };
    // Without Tern's blocks there is no telling whether the tool runs this session already: no launch, even forced.
    const ls = await ternTree();
    let tree: Obj | null = null;
    try {
      tree = obj(JSON.parse(ls.out));
    } catch {}
    if (ls.error || !tree || !Array.isArray(tree.sessions))
      return { status: 503, body: { error: `can't list Tern's tabs to check this session isn't open: ${ls.error ?? "unreadable answer"}. Try again.` } };
    // Parked panes keep running their tool too: those in a session's deck and those in no tab.
    const unbridged = blocksIn(tree).filter((b) => !bridges.has(String(b.id)) && b.exited == null && RUNS[agent].test(str(b.command)));
    const named = unbridged.find((b) => str(b.command).includes(id));
    if (named) return { status: 200, body: { block: String(named.id) } };
    if (!force && unbridged.some((b) => resolve(str(b.cwd)) === resolve(cwd))) {
      const what = agent === "omp" ? `An omp in ${cwd} isn't connected to tern-awui` : `${AGENT_NAMES[agent]} runs in a pane in ${cwd}`;
      return { status: 409, body: { error: `${what}, so it may be running this session.`, confirm: true } };
    }
    return newAgentTab(cwd, argv, session);
  }

  async function handleApi(req: Request, url: URL): Promise<Response> {
    const path = url.pathname;
    if (req.method === "GET" && path === "/api/state") return json(await getState());
    if (req.method === "GET" && path === "/api/stream") {
      const block = url.searchParams.get("block");
      const sub = url.searchParams.get("sub");
      // The name comes from the URL: only a plain name reaches the session's subagent folder.
      if (sub !== null && !(block && validSubagentName(sub))) return json({ error: "bad subagent" }, 400);
      if (block && !(await findItem(block))) return json({ error: "no such block" }, 404);
      return stream(req, block, url.searchParams.get("view") ?? "chat", sub);
    }
    const subagents = /^\/api\/blocks\/(\d+)\/subagents$/.exec(path);
    if (req.method === "GET" && subagents) {
      const item = await findItem(subagents[1]);
      return item ? json({ subagents: await readSubagents(item) }) : json({ error: "no such block" }, 404);
    }
    const btwHistory = /^\/api\/blocks\/(\d+)\/btw-history$/.exec(path);
    if (req.method === "GET" && btwHistory) {
      const item = await findItem(btwHistory[1]);
      if (!item) return json({ error: "no such block" }, 404);
      if (!item.agent || !bridges.has(btwHistory[1])) return json({ error: "no bridged omp session" }, 409);
      const transcript = transcriptPath(item.agent.sessionId);
      if (!transcript) return json({ error: "session transcript unavailable" }, 404);
      try {
        return json({ records: await readBtwHistory(transcript) });
      } catch {
        return json({ error: "could not read btw history" }, 500);
      }
    }
    const blob = /^\/api\/blob\/([0-9a-f]{64})$/.exec(path);
    if (req.method === "GET" && blob) {
      const type = url.searchParams.get("type") ?? "";
      if (IMAGE_MIMES[type] !== true) return json({ error: "no such image" }, 404);
      const cached = await transcriptImages.get(blob[1]);
      if (cached?.type === type)
        return new Response(cached.bytes, { headers: { "content-type": type, "cache-control": "private, max-age=31536000, immutable", "content-security-policy": CSP } });
      const file = Bun.file(join(BLOBS_DIR, blob[1]));
      if (!(await file.exists())) return json({ error: "no such image" }, 404);
      // Content-addressed: the bytes behind a hash never change.
      return new Response(file, { headers: { "content-type": type, "cache-control": "private, max-age=31536000, immutable", "content-security-policy": CSP } });
    }
    if (req.method === "GET" && path === "/api/projects") {
      // Folders for a new omp: the open blocks' and past omp sessions' cwds, or a configured command's list.
      let projects: string[];
      if (PROJECTS_SCRIPT) {
        const cmd = /\.py$/i.test(PROJECTS_SCRIPT) ? ["python3", PROJECTS_SCRIPT] : [PROJECTS_SCRIPT];
        // A missing, hanging or failed command lists nothing; the server keeps serving meanwhile.
        const out = (await commandOutput(cmd, timings.projectsTimeoutMs)) ?? "";
        projects = out
          .split("\n")
          .map((l) => l.trim())
          .filter((p) => {
            try {
              return isAbsolute(p) && statSync(p).isDirectory();
            } catch {
              return false;
            }
          });
      } else {
        const open = (await getState()).projects.flatMap((p) => p.items).filter((i) => !i.doc).map((i) => ({ cwd: i.cwd, at: i.since }));
        projects = await recentProjects(SESSIONS_DIR, open);
      }
      // `home` lets the phone show paths under it as ~, whatever the separators.
      return json({ projects, home: HOME });
    }
    if (req.method === "GET" && path === "/api/closed") {
      // Sessions that ran in a pane or got a typed prompt and that no pane's omp reports now, for the
      // new-omp sheet's Closed tab; `q` searches all of them, Claude Code's and Codex's too.
      const query = url.searchParams.get("q") ?? "";
      const open = (await getState()).projects.flatMap((p) => p.items).flatMap((i) => (i.agent ? [i.agent.sessionId] : []));
      const skip = new Set([...open, ...[...bridges.values()].map((b) => b.state.sessionId), ...dismissed.all()]);
      const others = async () => (await otherSessions(CLAUDE_DIR, CODEX_DIR)).sessions;
      const sessions = await closedSessions({ history: fromHistory, sessionsDir: SESSIONS_DIR, seen: seen.all(), skip, limit: CLOSED_LIMIT, query, others });
      return json({ sessions, home: HOME });
    }
    if (req.method === "GET" && path === "/api/push/key") return json({ key: VAPID.publicKey });
    if (req.method === "GET" && path === "/api/waiting") return json(await waiting.view());
    // The About window: which companion projects are installed, read from their files on each open,
    // given up after 3 s (a stalled mount) so the window says it couldn't check.
    if (req.method === "GET" && path === "/api/companions") {
      const found = await Promise.race([companions(env, HOME), Bun.sleep(3000).then(() => null)]);
      return found ? json({ companions: found }) : json({ error: "timed out" }, 504);
    }
    if (req.method === "GET" && path === "/api/call/firebase") {
      const firebase = firebaseOptions(readConfigJson(GOOGLE_SERVICES_FILE));
      if (firebase) return json(firebase);
      const error = existsSync(GOOGLE_SERVICES_FILE) ? `${GOOGLE_SERVICES_FILE} has no Android app ${ANDROID_PACKAGE}` : `no ${GOOGLE_SERVICES_FILE}`;
      return json({ error }, 404);
    }
    const phoneCall = /^\/api\/call\/([A-Za-z0-9-]{1,64})(?:\/(answer|decline|desk|callback|dismiss))?$/.exec(path);
    if (req.method === "GET" && phoneCall && !phoneCall[2]) {
      pruneCalls();
      const c = phoneCalls.get(phoneCall[1]);
      const m = missedCalls().find((x) => x.id === phoneCall[1]);
      // `missed` while the call is on the missed-call list: the app's notification of it shows that.
      const missed = m ? { at: m.at, outcome: m.outcome, detail: m.detail } : null;
      if (!c) return m ? json({ id: m.id, block: m.block, title: m.title, reason: m.reason, state: m.outcome, ringUntil: 0, missed }) : json({ error: "no such call" }, 404);
      const item = await findItem(c.block);
      // As push notifications name the session; a listed call keeps its own reason, not a callback's.
      return json({ id: c.id, block: c.block, title: sessionTitle(item), reason: m?.reason ?? c.reason, state: c.state, ringUntil: c.ringUntil, missed });
    }
    if (req.method !== "POST") return json({ error: "not found" }, 404);

    // Cross-site forms cannot set custom headers; this keeps the POSTs same-origin.
    if (req.headers.get("x-tern-mobile") !== "1") return json({ error: "missing header" }, 403);
    const m = /^\/api\/blocks\/(\d+)\/(keys|type|submit|draft|answer|approve|model|models|thinking|tier|focus|abort|btw|close|park|unpark|complete|completion|rewind|stretch|voice|hangup|continue)$/.exec(path);
    // Commands with no arguments may omit the body; payload-bearing actions must send JSON.
    const bodyless = req.body === null && /^(models|focus|abort|close|park|unpark|hangup)$/.test(m?.[2] ?? "");
    const raw: unknown = bodyless ? {} : await req.json().catch(() => null);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return json({ error: "expected a JSON object" }, 400);
    const body = obj(raw);
    if (path === "/api/push/subscribe" || path === "/api/push/unsubscribe") {
      const endpoint = str(body.endpoint);
      if (!endpoint.startsWith("https://")) return json({ error: "bad subscription" }, 400);
      if (path.endsWith("/subscribe")) {
        const keys = obj(body.keys);
        if (!str(keys.p256dh) || !str(keys.auth)) return json({ error: "bad subscription" }, 400);
        pushSubs.set(endpoint, { endpoint, keys: { p256dh: str(keys.p256dh), auth: str(keys.auth) } });
      }
      // An unsubscribe is also how the service worker retires a subscription the browser replaced,
      // so it doesn't mean notifications were turned off.
      else if (pushSubs.delete(endpoint)) console.log(`push: a device on ${endpoint.split("/")[2]} removed a subscription`);
      savePushSubs();
      return json({ ok: true });
    }
    if (path === "/api/call/devices") return registerDevice(body);
    if (phoneCall?.[2] === "callback" || phoneCall?.[2] === "dismiss") return missedAction(phoneCall[1], phoneCall[2]);
    if (phoneCall?.[2]) {
      const c = phoneCalls.get(phoneCall[1]);
      if (!c) return json({ error: "no such call" }, 404);
      const action = phoneCall[2];
      const ended =
        action === "answer" ? endCall(c, "answered", "answered", "the user picked up")
        : action === "decline" ? endCall(c, "declined", "declined", "the user declined the call")
        : endCall(c, "desk", null, "");
      if (!ended) return json({ error: `the call was already ${c.state}` }, 409);
      if (action === "answer") return json({ block: c.block });
      // At the desk: the calling session's pane comes to the front in Tern, as Show on desktop does;
      // the phone hears back at once, the agent once Tern is done.
      if (action === "desk")
        void tern(["focus", c.block]).then(({ error }) => {
          if (error) console.error(`call: couldn't show block ${c.block} on the desktop: ${error}`);
          replyOnce(c, "at_desk", error ? "the user is at the desk, but Tern could not bring this session to the front" : "the user is at the desk; the session is in front of them in Tern");
        });
      return json({ ok: true });
    }
    const done = (err: string | null) => (err ? json({ error: err }, 502) : json({ ok: true }));
    // Bun drops WebSocket frames over 16 MB, and a draft that big would loop the bridge's reconnects.
    if (typeof body.text === "string" && body.text.length > MAX_TEXT) return json({ error: "text too long" }, 400);
    const waitingAction = WAITING_ACTIONS.find((action) => path === `/api/waiting/${action}`);
    if (waitingAction) {
      const r = await waiting.act(waitingAction, body);
      return json(r.body, r.status);
    }

    if (m) {
      const [, block, action] = m;
      const item = await findItem(block);
      if (!item) return json({ error: "no such block" }, 404);
      const bridge = bridges.get(block);
      switch (action) {
        case "focus":
          return done((await tern(["focus", block])).error);
        case "abort":
          // Stops the running turn; without the bridge, Escape is omp's interrupt key.
          if (!bridge) return done(await sendKeys(block, ["Escape"]));
          return done(bridgeError(await bridgeRequest(bridge, { t: "abort" })));
        case "voice": {
          // The phone's WebRTC offer; omp's live mode signals it and answers. Audio then flows
          // between the phone and OpenAI; phase and transcript come back as `voice` events.
          const sdp = str(body.sdp);
          if (!sdp.startsWith("v=") || sdp.length > MAX_SDP) return json({ error: "expected a WebRTC offer" }, 400);
          if (!bridge) return json({ error: "voice needs an omp session connected to tern-mobile" }, 409);
          if (bridge.state.caps?.voice !== true) return json({ error: "this omp can't run voice calls (update omp)" }, 409);
          if (bridge.voice) return json({ error: "a voice call is already running" }, 409);
          // The call is known from now on, before omp's first phase: the one-call guard, the orphan
          // hang-up and the bridge-replacement hang-up all see it while omp is still signaling.
          const attempt = str(body.attempt).slice(0, 64);
          setVoice(block, bridge, { phase: "connecting", user: "", assistant: "", ended: false, error: "", attempt });
          // The voice model learns what the session has been doing, and when the phone answers a
          // `call_user`, why the agent called. A hang-up meanwhile waits until omp has the start, so it ends that call.
          const sent = Promise.withResolvers<void>();
          voiceStarts.set(bridge, sent.promise);
          let context = "";
          try {
            if (bridge.state.sessionId) context = await sessionVoiceContext(bridge.state.sessionId);
          } finally {
            voiceStarts.delete(bridge);
            sent.resolve();
          }
          if (bridges.get(block) !== bridge || (bridge.voice as Voice | null)?.attempt !== attempt) return done("omp disconnected");
          const answered = phoneCalls.get(str(body.call));
          // Only the session that called hears why: another one in the pane since then starts a plain voice call.
          const call = answered?.block === block && answered.state === "answered" && (!answered.sessionId || answered.sessionId === bridge.state.sessionId) ? { reason: answered.reason } : undefined;
          console.log(`voice: ${block} start, context ${context.length} chars, call ${call ? "yes" : "no"}`);
          const r = await bridgeRequest(bridge, { t: "voice", sdp, attempt, ...(context && { context }), ...(call && { call }) }, VOICE_START_MS);
          const error = bridgeError(r, "omp did not start the call") ?? (typeof r?.sdp === "string" ? null : "omp sent no answer");
          // The page appends the same context, and the call's reason, over its own data channel to the voice model.
          if (!error) {
            // A missed call's callback is done once its voice call is up.
            const missed = call && missedCalls().find((x) => x.id === str(body.call));
            // The call is up either way: a list that can't be written keeps the entry to dismiss later.
            if (missed)
              try {
                settleMissed(missed, "called_back");
              } catch (e) {
                console.error("call: couldn't take a called-back call off the list", e);
              }
            return json({ sdp: r!.sdp, context, ...(call && { reason: call.reason }) });
          }
          // No answer in time: omp may still bring the call up, so end that start (and only that one).
          if (!r) void bridgeRequest(bridge, { t: "hangup", attempt });
          // Read again: the call may have changed while omp answered (TS keeps the pre-await narrowing).
          const now = bridge.voice as Voice | null;
          if (bridges.get(block) === bridge && now?.attempt === attempt) setVoice(block, bridge, { ...now, ended: true, error });
          return done(error);
        }
        case "hangup":
          if (!bridge) return json({ ok: true });
          await voiceStarts.get(bridge);
          // With `attempt`, only that start's call: an automatic cleanup must not end a newer call.
          return done(bridgeError(await bridgeRequest(bridge, { t: "hangup", ...(str(body.attempt) && { attempt: str(body.attempt).slice(0, 64) }) })));
        case "btw": {
          // A side question; the answer streams to this block's phones as `btw` events.
          const text = str(body.text).trim();
          if (!text) return json({ error: "empty question" }, 400);
          if (!bridge) return json({ error: "no bridge" }, 409);
          const id = crypto.randomUUID();
          const error = bridgeError(await bridgeRequest(bridge, { t: "btw", id, text }));
          return error ? done(error) : json({ id });
        }
        case "rewind": {
          // omp's Rewind on a prompt: the session goes back to before it and the prompt returns to
          // the editor. Only a command context can move the leaf, so the extension's command runs it.
          const entry = str(body.entry);
          if (!/^[A-Za-z0-9_-]{1,64}$/.test(entry)) return json({ error: "bad entry" }, 400);
          if (!bridge) return json({ error: "rewind needs an omp session connected to tern-mobile (restart it)" }, 409);
          if (bridge.state.caps?.rewind === false) return json({ error: "this omp can't rewind from tern-mobile (update omp)" }, 409);
          if (bridge.state.status !== "idle") return json({ error: "stop the agent first" }, 409);
          return done(await submit(block, `/tern-mobile-rewind ${entry}`, [], false));
        }
        case "close": {
          // Closes the block in Tern itself, so on the desktop too; the phone confirms first.
          const err = (await tern(["close", block])).error;
          invalidateTree();
          return done(err);
        }
        case "park":
        case "unpark": {
          // Already where it was asked to go (a second tap, another phone): nothing to do.
          if (item.parked === (action === "park")) return json({ ok: true });
          if (action === "unpark" && item.stranded)
            return json({ error: "It was parked in a Tern session that has closed since, so Tern can't bring it back. You can still open it here, or close it." }, 409);
          // Pages stay put, as parking one is untried; one parked on the desktop may come back.
          if (item.page && action === "park") return json({ error: "Pages can't be parked from here" }, 409);
          // The state `item` came from read this `tern ls`, so it knows the Tern.
          const native = (await getState()).parkFiles;
          // Before Tern 1.0.2 a parked file block dropped out of `tern ls`: the phone could neither see nor unpark it.
          if (item.doc && action === "park" && !native)
            return json({ error: "Files and notes can't be parked from here before Tern 1.0.2: update Tern" }, 409);
          // An unpark may name the Tern session whose new tab takes the pane.
          const session = action === "unpark" ? await launchSession(body) : null;
          if (session && "status" in session) return json(session.body, session.status);
          return done(await parkPane(block, action === "park", session?.id ?? null, native));
        }
        case "keys": {
          const keys = arr(body.keys).map((k) => str(k));
          // Refused keys leave a hibernated session asleep.
          const error = keys.every((k) => KEYS[k] === true) ? await wakePane(item) : null;
          return done(error ?? (await sendKeys(block, keys)));
        }
        case "type": {
          // Live typing into a terminal's own prompt: erase what changed, then type the rest.
          const back = Math.max(Math.trunc(num(body.back)), 0);
          if (!Number.isSafeInteger(back)) return json({ error: "bad backspace count" }, 400);
          for (let remaining = back; remaining > 0; remaining -= 500) {
            const error = await sendKeys(block, Array(Math.min(remaining, 500)).fill("Backspace"));
            if (error) return done(error);
          }
          const text = str(body.text);
          return done(text ? await sendText(block, text) : null);
        }
        case "submit": {
          const images = promptImages(body.images);
          if (typeof images === "string") return json({ error: images }, 400);
          if (body.id !== undefined && (typeof body.id !== "string" || !SEND_ID.test(body.id))) return json({ error: "bad id" }, 400);
          return done((await wakePane(item)) ?? (await submit(block, str(body.text), images, body.followUp === true, str(body.id))));
        }
        case "continue": {
          // A session stopped on a usage limit: go on now, once the limit resets, or no longer then.
          // Every phone sees the change as the session's `limit` event.
          if (body.cancel === true) {
            cancelContinue(block);
            return json({ ok: true });
          }
          if (body.when !== "reset" && body.when !== "now") return json({ error: "when must be reset or now" }, 400);
          if (body.id !== undefined && (typeof body.id !== "string" || !SEND_ID.test(body.id))) return json({ error: "bad id" }, 400);
          const id = str(body.id);
          // A resend of a Continue now that went (a lost reply) gets its success: the limit is gone by then.
          const resend = body.when === "now" && id !== "" && sentRecently(`${block} ${id}`);
          if (!resend) {
            // The continue goes as a message of the server's own, never through omp's editor.
            if (bridge && bridge.state.protocol < 6) return json({ error: OLD_EXTENSION }, 409);
            const limit = await limitOf(block);
            if (!limit) return json({ error: "this session isn't stopped on a usage limit" }, 409);
            if (body.when === "reset") {
              if (limit.view.resetAt === null) return json({ error: "the reset time isn't known: continue now instead" }, 409);
              const at = limit.view.resetAt + continueAfterMs;
              setContinue(block, { id: crypto.randomUUID(), sessionId: limit.sessionId, entry: limit.stop.id, at });
              return json({ ok: true, at });
            }
          }
          return done(
            await sendOnce(block, id, async () => {
              const error = await steer(block, CONTINUE_TEXT, id);
              if (!error) cancelContinue(block);
              return error;
            }),
          );
        }
        case "stretch": {
          // Opens or closes a stretch of a reply in the pane too (omp's stretch.ts), so the desktop
          // shows what the phone opened and the next prompt's read note counts it.
          const reply = str(body.block);
          const key = str(body.key);
          if (!STRETCH_BLOCK.test(reply) || !key || key.length > 4000) return json({ error: "bad stretch" }, 400);
          if (!bridge?.state.stretch) return json({ error: "this omp doesn't run stretch.ts" }, 409);
          // `deepen`: press ✦ on that (fully open) stretch, so the pane asks its model for more.
          if (body.deepen === true) {
            if (!bridge.state.stretch.deepen) return json({ error: "this omp can't ask for more here" }, 409);
            return done(bridgeError(await bridgeRequest(bridge, { t: "deepen", block: reply, key })));
          }
          return done(bridgeError(await bridgeRequest(bridge, { t: "stretch", block: reply, key, open: body.open === true })));
        }
        case "answer":
          return done(await answer(block, item, body, bridge?.state.omp ?? ""));
        case "approve": {
          // omp's approval dialog in the pane: its approve key (Ctrl+Q by default) allows the call
          // wherever the dialog's cursor sits and whatever the editor holds; Escape denies it. Typed
          // only while the pane still asks about this call, so a key never lands in the editor.
          if (typeof body.allow !== "boolean") return json({ error: "allow must be true or false" }, 400);
          // A Deny's reason: omp's dialog has none, so it goes to the agent as a message of its own once the deny lands.
          const parsed = denyReason(body.allow, body.reason);
          if ("error" in parsed) return json({ error: parsed.error }, 400);
          const { reason } = parsed;
          // Refused before Escape when this omp can't take the reason that way.
          if (reason && (!bridge || bridge.state.protocol < 6))
            return json({ error: bridge ? OLD_EXTENSION : "a deny's reason needs an omp session connected to tern-mobile" }, 409);
          // The last report can trail omp (the dialog closed on the desktop a moment ago): a fresh
          // snapshot settles it. An extension before protocol 5 reports no approvals to settle.
          if (bridge && bridge.state.protocol >= 5 && !(await bridgeRequest(bridge, { t: "sync" }))) return done("omp did not answer");
          const view = await approvalView(block);
          // A second answer to the same call (another phone, a retry) would land in what comes after the dialog.
          const last = answeredApprovals.get(block);
          if (!view || view.id !== str(body.id) || (last?.id === view.id && Date.now() - last.at < ANSWER_DEDUP_MS))
            return json({ error: "omp no longer asks about this call" }, 409);
          if (body.allow && !view.args) return json({ error: "the transcript doesn't show this call: approve it in the Tern pane" }, 409);
          const mark = { id: view.id, at: Date.now() };
          answeredApprovals.set(block, mark);
          const error = await pressKeys(block, [body.allow ? "ctrl+q" : "Escape"]);
          // Not typed: the call still waits, and a retry may answer it.
          if (error && answeredApprovals.get(block) === mark) answeredApprovals.delete(block);
          if (error || !reason) return done(error);
          // The deny landed and the turn goes on: the reason steers it, past the editor and any dialog
          // that opened next (omp also denies a call that waits when a steer arrives).
          const unsent = await steer(block, reason);
          // Not resent by a retry (the call is answered): the phone says so, and the reason can go as a message.
          return unsent ? json({ error: `Denied, but the reason didn't reach omp (${unsent}): send it as a message.`, denied: true }, 502) : json({ ok: true });
        }
        case "draft":
          if (!bridge) return json({ error: "no bridge" }, 409);
          if (body.expectedSessionId !== undefined && typeof body.expectedSessionId !== "string")
            return json({ error: "bad expected session" }, 400);
          if (body.expectedSessionId !== undefined && body.expectedSessionId !== bridge.state.sessionId)
            return json({ error: "session changed" }, 409);
          if (body.expectedText !== undefined && typeof body.expectedText !== "string")
            return json({ error: "bad expected draft" }, 400);
          if (body.expectedText !== undefined && body.expectedText !== bridge.state.text)
            return json({ error: "draft changed" }, 409);
          // `expected`: omp sets the draft only if its editor still holds what the phone saw.
          return done(bridgeError(await bridgeRequest(bridge, {
            t: "set",
            text: str(body.text),
            ...(typeof body.expectedText === "string" && { expected: body.expectedText }),
          })));
        case "model": {
          // A Ctrl+P role (its model and thinking), or any model omp lists: `provider/id`.
          const spec = body.role !== undefined ? (await ompSettings()).roles.find((r) => r.role === str(body.role))?.spec : str(body.spec);
          if (!spec || !spec.includes("/")) return json({ error: "unknown model" }, 400);
          if (!bridge) return json({ error: "no bridge" }, 409);
          invalidateState();
          return done(bridgeError(await bridgeRequest(bridge, { t: "model", spec })));
        }
        case "models": {
          // The picker's full list; the same on every session, so one fetch serves a few minutes.
          if (!bridge) return json({ error: "no bridge" }, 409);
          if (bridge.state.caps?.models === false) return json({ error: "this omp can't list its models (update omp)" }, 409);
          if (!modelsCache || Date.now() - modelsCache.at > MODELS_TTL_MS) {
            const r = await bridgeRequest(bridge, { t: "models" });
            const error = bridgeError(r);
            if (error) return done(error);
            modelsCache = { at: Date.now(), value: arr(r?.models) };
          }
          return json({ models: modelsCache.value });
        }
        case "thinking":
          if (!bridge) return json({ error: "no bridge" }, 409);
          return done(bridgeError(await bridgeRequest(bridge, { t: "thinking", level: str(body.level) })));
        case "tier":
          if (!bridge) return json({ error: "no bridge" }, 409);
          if (bridge.state.caps?.tiers === false) return json({ error: "this omp has no service tiers (update omp)" }, 409);
          return done(bridgeError(await bridgeRequest(bridge, { t: "tier", tier: str(body.tier) })));
        case "complete": {
          // omp's own autocomplete (slash commands, /skill:…, @files) for the phone's text.
          if (!bridge) return json({ error: "no bridge" }, 409);
          const r = await bridgeRequest(bridge, { t: "complete", text: str(body.text) });
          const error = bridgeError(r);
          if (error) return done(error);
          return json({ prefix: str(r?.prefix), items: arr(r?.items).map(obj).map((i) => ({ value: str(i.value), label: str(i.label), description: str(i.description) })) });
        }
        case "completion": {
          // Applies a picked suggestion in omp, which also sets the desktop draft; returns the new text.
          if (!bridge) return json({ error: "no bridge" }, 409);
          const r = await bridgeRequest(bridge, { t: "apply", text: str(body.text), value: str(body.value), label: str(body.label), prefix: str(body.prefix) });
          if (r?.error) return done(bridgeError(r));
          if (!r || typeof r.text !== "string") return json({ error: "omp did not apply it" }, 502);
          return json({ text: r.text });
        }
      }
    }

    if (path === "/api/new") {
      const cwd = str(body.cwd);
      if (!isAbsolute(cwd) || !existsSync(cwd) || !statSync(cwd).isDirectory())
        return json({ error: "cwd must be an existing directory" }, 400);
      const session = await launchSession(body);
      if (session && "status" in session) return json(session.body, session.status);
      const r = await newAgentTab(cwd, ["omp"], session?.name ?? null);
      return json(r.body, r.status);
    }
    if (path === "/api/closed/resume" || path === "/api/closed/dismiss") {
      const id = str(body.id);
      if (!/^[\w-]+$/.test(id)) return json({ error: "bad session id" }, 400);
      if (path.endsWith("/dismiss")) {
        dismissed.add(id);
        return json({ ok: true });
      }
      const agent = CLOSED_AGENTS.find((a) => a === (body.agent ?? "omp"));
      if (!agent) return json({ error: "unknown agent" }, 400);
      const session = await launchSession(body);
      if (session && "status" in session) return json(session.body, session.status);
      const key = `${agent}:${id}`;
      let pending = resuming.get(key);
      if (!pending) {
        pending = resumeSession(agent, id, body.force === true, session?.name ?? null).finally(() => resuming.delete(key));
        resuming.set(key, pending);
      }
      const r = await pending;
      return json(r.body, r.status);
    }
    return json({ error: "not found" }, 404);
  }

  function bridgeAuthorized(req: Request): boolean {
    return sameToken(req.headers.get("x-tern-mobile-bridge") ?? "", BRIDGE_TOKEN);
  }

  /** Whether a request's `Host` header (port aside) names this server; a missing or malformed one doesn't. */
  function knownHost(host: string | null): boolean {
    const name = /^(\[[\d:a-f.]+\]|[\w.-]+)(?::\d{1,5})?$/i.exec(host ?? "")?.[1];
    return !!name && HOSTS.has(name.toLowerCase().replace(/\.$/, ""));
  }

  /** Every bridge connection per pane; the newest is the pane's bridge. */
  const paneSockets = new Map<string, Set<ServerWebSocket<{ pane: string | null }>>>();

  /** The pane's call is gone with its connection; phones hang up their side. */
  function endVoice(pane: string, b: Bridge, reason: string) {
    if (b.voice) setVoice(pane, b, { ...b.voice, ended: true, error: reason });
  }

  /**
   * A different session must not inherit the previous one's transient output or finish timer, nor
   * the continue set for the old one (kept while the server itself stops, so a restart keeps it).
   */
  function resetPane(pane: string) {
    clearTimeout(doneTimers.get(pane));
    doneTimers.delete(pane);
    if (!stopped) cancelContinue(pane);
    emit(pane, "live", { text: "", done: false });
    emit(pane, "queued", []);
    emit(pane, "run", null);
    emit(pane, "stretch", null);
    emit(pane, "context", null);
    emit(pane, "approval", null);
    // A banner look still running for the old session is not sent after this.
    nextLimitLook(pane);
    emit(pane, "limit", null);
    forgetAsk(pane);
  }

  /** A connection stopped speaking for its pane: its pending requests fail now, not at their timeout. */
  function abandonRequests(b: Bridge) {
    for (const settle of b.waiting.values()) settle(null);
    b.waiting.clear();
  }

  /** A connection now speaks for `pane`: its state starts over until it reports. */
  function registerBridge(pane: string, ws: ServerWebSocket<{ pane: string | null }>) {
    const previous = bridges.get(pane);
    if (previous) {
      previous.ws.send(JSON.stringify({ t: "watch", on: false }));
      tellCalls(previous.ws, 0);
      abandonRequests(previous);
      // Only the pane's bridge reaches the phone: a call on the old connection can't be steered.
      if (previous.voice) previous.ws.send(JSON.stringify({ t: "hangup", seq: 0 }));
      endVoice(pane, previous, "another omp took over this pane");
      resetPane(pane);
    }
    bridges.set(pane, {
      ws,
      state: emptyState(Date.now()),
      waiting: new Map(),
      live: null,
      restart: "unasked",
      voice: null,
    });
    invalidateState();
    // A fresh connection starts without `call_user`; tell it whether calls can ring (a change already told every bridge).
    if (!refreshCalls()) tellCalls(ws, callsRing);
    // A fresh connection starts unwatched; tell it if a phone already looks at this pane.
    if (paneListeners.has(pane)) tellWatched(pane);
  }

  /**
   * Forgets a connection. When it was the pane's bridge, the pane's newest other connection takes
   * over: older extensions bridged an omp's subagents too, under the same pane, and one exiting
   * left the main session unbridged. `sync` makes the survivor report at once (every extension
   * version answers an unknown command with a snapshot).
   */
  function dropSocket(ws: ServerWebSocket<{ pane: string | null }>) {
    const pane = ws.data.pane;
    if (!pane) return;
    const set = paneSockets.get(pane);
    set?.delete(ws);
    if (!set?.size) paneSockets.delete(pane);
    if (bridges.get(pane)?.ws !== ws) return;
    abandonRequests(bridges.get(pane)!);
    endVoice(pane, bridges.get(pane)!, "omp disconnected");
    resetPane(pane);
    bridges.delete(pane);
    const next = set?.size ? [...set].at(-1) : undefined;
    if (next) {
      registerBridge(pane, next);
      next.send(JSON.stringify({ t: "sync" }));
      return;
    }
    // The pane's omp exited or crashed: `tern ls` tells whether the block is gone or still starting.
    invalidateTree();
    notifyBridge(pane);
  }

  /** Ends everything this server started; safe to call twice. */
  async function stop() {
    if (stopped) return;
    stopped = true;
    cancelRetry?.();
    clearInterval(safety);
    clearInterval(callValidation);
    for (const timer of doneTimers.values()) clearTimeout(timer);
    ternEvents?.kill();
    for (const timer of voiceOrphans.values()) clearTimeout(timer);
    for (const c of phoneCalls.values()) clearTimeout(c.timer);
    for (const timer of appointmentTimers.values()) clearTimeout(timer);
    historyWatcher?.close();
    waiting.stop();
    updates.stop();
    stopPresence?.();
    distWatcher?.close();
    callConfigWatcher?.close();
    for (const finish of [...openStreams]) finish();
    await server?.stop(true);
    clearTimeout(stateTimer ?? undefined);
    clearTimeout(recapTimer ?? undefined);
    historyDb?.close();
    await following;
  }

  let server: Server<{ pane: string | null }> | undefined;
  try {
    server = Bun.serve<{ pane: string | null }>({
      hostname: "127.0.0.1",
      port: PORT,
      idleTimeout: 0, // SSE streams stay open
      async fetch(req, server) {
        if (!knownHost(req.headers.get("host"))) return new Response("unknown host: add it to TERN_AWUI_HOSTS", { status: 403 });
        const url = new URL(req.url);
        // omp sessions on this machine; Tailscale Serve requests always carry a login header.
        if (url.pathname === "/bridge" && !req.headers.get("tailscale-user-login")) {
          if (!bridgeAuthorized(req)) return new Response("forbidden", { status: 403 });
          return server.upgrade(req, { data: { pane: null } }) ? undefined : new Response("upgrade failed", { status: 400 });
        }
        const login = req.headers.get("tailscale-user-login");
        if (ALLOW.length && !(login && ALLOW.includes(login))) return new Response("forbidden", { status: 403 });
        if (url.pathname.startsWith("/api/")) return handleApi(req, url);
        // A share posted before the service worker took the page (sw.js normally answers it): the share is lost, the app opens.
        if (url.pathname === "/share") return new Response(null, { status: 303, headers: { location: "/" } });
        const rel = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
        if (rel.includes("..")) return new Response("bad path", { status: 400 });
        const index = Bun.file(join(DIST, "index.html"));
        if (!(await index.exists())) return new Response("not built: run `bun run build`", { status: 404 });
        const found = Bun.file(join(DIST, rel));
        // Client-side routes get the app.
        const name = (await found.exists()) ? rel : "index.html";
        const file = name === rel ? found : index;
        // build.ts writes `<file>.br` beside each text file; neither Bun.serve nor tailscale serve compresses.
        // `br;q=0` is a refusal.
        const takesBr = (req.headers.get("accept-encoding") ?? "").split(",").some((entry) => {
          const [coding, ...params] = entry.split(";").map((p) => p.trim().toLowerCase());
          const q = params.find((p) => p.startsWith("q="));
          return coding === "br" && (!q || Number(q.slice(2)) > 0);
        });
        const br = takesBr ? Bun.file(join(DIST, `${name}.br`)) : null;
        const body = br && (await br.exists()) ? br : file;
        const headers: Record<string, string> = { "content-type": file.type, vary: "accept-encoding", "content-security-policy": CSP };
        if (body !== file) headers["content-encoding"] = "br";
        // Chunks, the font's too, are named by their content: a new build gets new names.
        if (/^(chunk-[a-z0-9]+\.js|symbols\/[0-9a-f]+-[0-9a-f]{8}\.woff2)$/.test(name)) headers["cache-control"] = "public, max-age=31536000, immutable";
        else {
          headers["cache-control"] = "no-cache";
          // The build id hashes every file in dist/: an unchanged build answers a revalidation with 304.
          const id = buildId();
          if (id) {
            headers.etag = `"${id}${body === file ? "" : "-br"}"`;
            if (req.headers.get("if-none-match") === headers.etag) return new Response(null, { status: 304, headers });
          }
        }
        return new Response(body, { headers });
      },
      websocket: {
        message(ws, raw) {
          let msg: Obj;
          try {
            msg = obj(JSON.parse(String(raw)));
          } catch {
            return;
          }
          if (msg.t === "btw" && ws.data.pane) {
            if (bridges.get(ws.data.pane)?.ws !== ws) return;
            const payload = { id: str(msg.id), text: str(msg.text), done: msg.done === true, error: str(msg.error) };
            emit(ws.data.pane, "btw", payload);
            return;
          }
          if (msg.t === "call") {
            const id = msg.id;
            const reason = str(msg.reason).trim().slice(0, CALL_REASON_MAX);
            if (typeof id !== "string" || !SEND_ID.test(id)) {
              // Only an id the extension can match is worth an answer.
              if (typeof id === "string" && id.length <= 64) return replyCall(ws, id, reason, "failed", "the call's id is malformed");
              return console.error("call: dropped a call frame with an unusable id");
            }
            if (phoneCalls.has(id)) return console.error(`call: ignored a second call frame for ${id}`);
            void placeCall(ws, id, reason).catch((error) => {
              console.error("call failed", error);
              // A call that already rings ends (and replies) on its own.
              if (!phoneCalls.has(id)) replyCall(ws, id, reason, "failed", "the tern-awui server failed to place the call");
            });
            return;
          }
          if (msg.t === "call-cancel") {
            const c = phoneCalls.get(str(msg.id));
            if (c?.ws === ws) endCall(c, "cancelled", "cancelled", "the agent cancelled the call");
            return;
          }
          if (msg.t === "voice" && ws.data.pane) {
            const b = bridges.get(ws.data.pane);
            if (!b || b.ws !== ws) return;
            // An end with no call known (a start that failed before any phase) is nothing to announce.
            if (msg.end === true && !b.voice) return;
            setVoice(ws.data.pane, b, foldVoice(b.voice, msg));
            return;
          }
          if (msg.t === "live" && ws.data.pane) {
            const b = bridges.get(ws.data.pane);
            if (!b || b.ws !== ws) return;
            const payload = { text: str(msg.text), done: msg.done === true };
            b.live = payload.done ? null : payload;
            emit(ws.data.pane, "live", payload);
            return;
          }
          if (msg.t === "reply" && typeof msg.seq === "number") {
            const b = ws.data.pane ? bridges.get(ws.data.pane) : undefined;
            if (b?.ws !== ws) return;
            b?.waiting.get(msg.seq)?.(msg);
            b?.waiting.delete(msg.seq);
            return;
          }
          if (msg.t !== "state" || !/^\d+$/.test(str(msg.pane))) return;
          const pane = str(msg.pane);
          if (ws.data.pane !== pane) {
            if (ws.data.pane) dropSocket(ws);
            ws.data.pane = pane;
            const set = paneSockets.get(pane) ?? new Set();
            paneSockets.set(pane, set.add(ws));
            registerBridge(pane, ws);
          }
          const b = bridges.get(pane);
          if (!b || b.ws !== ws) return;
          const before = b.state;
          b.state = parseBridgeState(msg, before, Date.now());
          seen.add(b.state.sessionId);
          // Running again ends a dismissal: once closed, the session is back in the Closed tab.
          dismissed.delete(b.state.sessionId);
          const status = b.state.status;
          const changedSession = Boolean(before.sessionId) && before.sessionId !== b.state.sessionId;
          if (changedSession) {
            b.live = null;
            // The extension hangs up the old session's call; phones hear it now.
            endVoice(pane, b, "omp switched sessions");
            resetPane(pane);
          }
          if (changedSession || status === "working") markSeen(pane);
          // A rewind moves the leaf without writing to the file: the open chat must re-read. A new
          // entry moves it too, and the row's last prompt and time come from the transcript.
          if (before.leaf !== b.state.leaf) {
            emit(pane, "leaf", null);
            invalidateState();
            // The question may have reached the transcript only now.
            if (status === "blocked" && askUnseen.delete(pane)) void noteAsk(pane, b.state.sessionId, false);
          }
          if (JSON.stringify(before.queued) !== JSON.stringify(b.state.queued)) emit(pane, "queued", b.state.queued);
          if (JSON.stringify(before.run) !== JSON.stringify(b.state.run)) emit(pane, "run", b.state.run);
          if (JSON.stringify(before.stretch) !== JSON.stringify(b.state.stretch)) emit(pane, "stretch", b.state.stretch);
          // While blocked, a moved leaf can bring the call's arguments into the transcript. Only phones
          // watching the pane need it; one opening the session works it out then.
          const approvalMoved = before.approval?.id !== b.state.approval?.id || before.status !== status || (status === "blocked" && before.leaf !== b.state.leaf);
          if (approvalMoved && paneListeners.get(pane)?.size) {
            // The arguments come from the transcript; a newer report may have moved on meanwhile.
            const asked = { id: b.state.approval?.id, status, leaf: b.state.leaf };
            void approvalView(pane).then((view) => {
              const now = bridges.get(pane)?.state;
              if (now?.approval?.id === asked.id && now?.status === asked.status && now?.leaf === asked.leaf) emit(pane, "approval", view);
            });
          }
          // The gauge moves every 2 s while omp works: it goes to that pane's phones, without rebuilding the list.
          // A new session's reset cleared it, so it goes again even when the numbers match.
          if (changedSession || JSON.stringify(before.context) !== JSON.stringify(b.state.context)) publishContext(pane, b);
          if (listChanged(before, b.state)) invalidateState();
          // Idle on a usage limit, or past one: the banner follows; a continue set for it goes, or is dropped once the session moved on.
          if (changedSession || before.status !== status || before.leaf !== b.state.leaf) {
            publishLimit(pane);
            if (appointments.has(pane)) void reviewContinue(pane);
          }
          // `before.status` is empty on a fresh connection: a restarted omp is not a finished turn.
          if (!changedSession && before.status && before.status !== status) onStatusChange(pane, before.status, status, b.state.sessionId);
          // A fresh connection (or session) that is already blocked: its question, without announcing it again.
          else if ((changedSession || !before.status) && status === "blocked") void noteAsk(pane, b.state.sessionId);
          if (!before.status) resumeAsk(pane, b.state);
          notifyBridge(pane);
          if (typeof msg.seq === "number") {
            b.waiting.get(msg.seq)?.(msg);
            b.waiting.delete(msg.seq);
          }
        },
        close(ws) {
          dropCalls(ws);
          dropSocket(ws);
        },
      },
    });
  } catch (err) {
    // The port is taken, say: nothing may keep running.
    void stop();
    throw err;
  }
  return { port: server.port!, allow: ALLOW, held: () => heldNotes.size, stop };
}

if (import.meta.main) {
  const { port, allow } = startServer();
  console.log(
    `tern-mobile on http://127.0.0.1:${port} ${allow.length ? `allow=${allow.join(",")}` : "(no login check: whoever reaches this port controls your terminals)"}`,
  );
}
