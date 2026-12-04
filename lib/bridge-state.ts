// The state snapshots an omp session's tern-mobile extension sends over /bridge.

import { arr, num, obj, str, type Obj } from "./json";

/**
 * The bridge protocol this server speaks; omp-extension/tern-mobile.ts declares the same (a test
 * keeps them equal). 2: the extension reports its `build`. 3: it forwards ✦ presses (`deepen`).
 * 4: it runs voice calls (`voice`, `hangup`). 5: it reports pending tool approvals (`approval`).
 * 6: a `send` with `keepDraft` leaves omp's editor as it is (a deny's reason, a usage-limit continue).
 * 7: phone calls (`call`, `call-cancel`; a `voice` start may carry the call's reason).
 * 8: the server says whether a phone can ring (`calls`); `call_user` is offered only then.
 */
export const PROTOCOL = 8;

/** `status`: blocked while an ask dialog or tool approval waits on the user; `since` when it last changed. */
export type BridgeState = {
  sessionId: string;
  text: string;
  model: string;
  thinking: string;
  status: string;
  since: number;
  /** Context-window use, as omp's status line estimates it. */
  context: Context | null;
  /** Prompts waiting in omp's queue, oldest first: steers, or follow-ups held until the turn ends. */
  queued: Queued[];
  /** Background jobs running for the session: subagents (`task`, `eval`) and backgrounded bash. */
  jobs: Job[];
  /** The running turn as omp's working row shows it; null when idle or from older extensions. */
  run: Run | null;
  /** The session's current leaf entry: after a rewind it sits earlier than the file's last line. */
  leaf: string;
  /** The current model's thinking levels ("off" first) and serving tiers ("" = standard). */
  levels: string[];
  tiers: string[];
  tier: string;
  /** The extension's bridge protocol; 0 for extensions from before versioning. */
  protocol: number;
  /** The extension's build id (see lib/extension-check.ts); "" when it sent none or couldn't read its file. */
  build: string;
  /** The omp release the session runs (`19.0.0`); "" when the extension couldn't tell or predates reporting it. */
  omp: string;
  /** What this omp supports, from the extension's feature detection; null when it sent none. */
  caps: Caps | null;
  /** Open stretches of the session's replies, from omp's stretch.ts; null when it isn't loaded. */
  stretch: StretchState | null;
  /** The tool approval omp's pane shows now; null when none is pending or the extension predates protocol 5. */
  approval: Approval | null;
};
/**
 * `open`: stretch keys drawn open, per reply block (`<message timestamp>.<content index>`); `off`:
 * the session turned stretches off (`/stretch off`), so replies show every long form. `deepen`: a ✦
 * press can run in the pane; `answers`: its ✦ answers per block, `running`: presses still waiting.
 */
export type StretchState = {
  off: boolean;
  open: Record<string, string[]>;
  deepen: boolean;
  answers: Record<string, { key: string; text: string }[]>;
  running: Record<string, { key: string; seconds: number; partial: string }[]>;
};
export type Context = { tokens: number; window: number; percent: number };
/** A tool call omp asks the user to allow, as the extension reports it: `reason` why it asks (a restricted folder), "" for its approval mode. */
export type Approval = { id: string; tool: string; reason: string };
/** An approval as phones get it (`approval` stream event): the call's arguments whole from the transcript, `i` left out, each value as text; null when the transcript doesn't show the call. */
export type ApprovalView = Approval & { args: { key: string; value: string }[] | null };
/** The longest reason a phone's Deny sends on to the agent. */
export const MAX_DENY_REASON = 4000;
/** A phone's approve request's `reason`, trimmed ("" for none), or why it is refused. */
export function denyReason(allow: boolean, raw: unknown): { reason: string } | { error: string } {
  if (raw !== undefined && typeof raw !== "string") return { error: "bad reason" };
  const reason = (raw ?? "").trim();
  if (reason && allow) return { error: "only a deny takes a reason" };
  if (reason.length > MAX_DENY_REASON) return { error: "reason too long" };
  return { reason };
}
/** A pending approval as one line, the way a blocked row or a notification asks it. */
export function approvalQuestion(a: Approval): string {
  return `Allow ${a.tool}?${a.reason ? ` ${a.reason}` : ""}`;
}
/** The context gauge as phones get it (`context` stream event); `compactAt`: percent of the window where omp auto-compacts, null when off. */
export type ContextUse = Context & { compactAt: number | null };
type Queued = { text: string; followUp: boolean };
/** `since`: when the turn started (ms); `intent`: what its current tool call does, "" before the first. */
export type Run = { since: number; intent: string };
export type Job = { id: string; type: string; label: string; agent: string; since: number };
const CAPS = ["models", "tiers", "jobs", "queue", "rewind", "btw", "complete", "levels", "voice"] as const;
export type Caps = Record<(typeof CAPS)[number], boolean>;

/**
 * A voice call the extension runs through omp's live mode, with its audio on a phone's WebRTC peer.
 * `phase`: omp's live phase (`connecting`, `listening`, `working`, `muted`, `error`); `muted` asks
 * the phone to silence its microphone. `user`/`assistant`: the latest line each side said.
 * `ended`: the call is over (sent once, with the failure that ended it in `error`). `attempt`: the
 * starting phone's id for the call, so that phone knows the call is its own ("" when unknown).
 */
export type Voice = { phase: string; user: string; assistant: string; ended: boolean; error: string; attempt: string };

/** A transcript line goes to phones at most this long. */
const VOICE_TEXT_MAX = 2000;
/** The failure that ended a call goes to phones at most this long. */
const VOICE_ERROR_MAX = 500;

/** The call after one of the extension's `voice` messages: a phase, a transcript line, or the end. */
export function foldVoice(before: Voice | null, msg: Obj): Voice {
  const call = before && !before.ended ? before : { phase: "connecting", user: "", assistant: "", ended: false, error: "", attempt: "" };
  if (msg.end === true) return { ...call, ended: true, error: str(msg.error).slice(0, VOICE_ERROR_MAX) };
  const role = str(msg.role);
  if (role === "user" || role === "assistant") return { ...call, [role]: str(msg.text).slice(-VOICE_TEXT_MAX) };
  const phase = str(msg.phase);
  return phase ? { ...call, phase } : call;
}

/** A connection that hasn't reported yet. */
export function emptyState(now: number): BridgeState {
  return { sessionId: "", text: "", model: "", thinking: "", status: "", since: now, context: null, queued: [], jobs: [], run: null, leaf: "", levels: [], tiers: [], tier: "", protocol: 0, build: "", omp: "", caps: null, stretch: null, approval: null };
}

/** The reported caps; a cap the extension doesn't name (or names oddly) is unsupported. */
function parseCaps(value: unknown): Caps | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const c = obj(value);
  return Object.fromEntries(CAPS.map((k) => [k, c[k] === true])) as Caps;
}

/** A reply block id as stretch.ts names one. */
export const STRETCH_BLOCK = /^\d+\.\d+$/;

/** Per-block lists of a reported field: blocks with malformed ids, rows without a key, and empty blocks dropped. */
function perBlock<T extends { key: string }>(value: unknown, row: (o: Obj) => T): Record<string, T[]> {
  const blocks = Object.entries(obj(value))
    .filter(([block]) => STRETCH_BLOCK.test(block))
    .map(([block, rows]) => [block, arr(rows).map((r) => row(obj(r))).filter((r) => r.key)] as const)
    .filter(([, rows]) => rows.length);
  return Object.fromEntries(blocks);
}

/**
 * The reported stretch state; malformed blocks and keys are dropped. Older stretch.ts sends no ✦
 * fields. `deepen` also needs an extension that forwards presses (protocol 3): an older one passes
 * a newer stretch.ts's `deepen` through but drops the press.
 */
function parseStretch(value: unknown, protocol: number): StretchState | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const s = obj(value);
  const open = Object.entries(obj(s.open))
    .filter(([block]) => STRETCH_BLOCK.test(block))
    .map(([block, keys]) => [block, arr(keys).map((k) => str(k)).filter(Boolean)] as const)
    .filter(([, keys]) => keys.length);
  return {
    off: s.off === true,
    open: Object.fromEntries(open),
    deepen: s.deepen === true && protocol >= 3,
    answers: perBlock(s.answers, (a) => ({ key: str(a.key), text: str(a.text) })),
    running: perBlock(s.running, (r) => ({ key: str(r.key), seconds: num(r.seconds), partial: str(r.partial) })),
  };
}

/** A `state` message as the pane's new state; `since` carries over within one session and status. */
export function parseBridgeState(msg: Obj, before: BridgeState, now: number): BridgeState {
  // Extensions from before `status` existed send only `idle`.
  const status = str(msg.status) || (msg.idle === false ? "working" : "idle");
  const c = obj(msg.context);
  const window = num(c.window);
  const run = obj(msg.run);
  const approval = obj(msg.approval);
  return {
    sessionId: str(msg.sessionId),
    text: str(msg.text),
    model: str(msg.model),
    thinking: str(msg.thinking),
    levels: arr(msg.levels).map((l) => str(l)).filter(Boolean),
    tiers: arr(msg.tiers).map((t) => str(t)),
    tier: str(msg.tier),
    status,
    since: status === before.status && str(msg.sessionId) === before.sessionId ? before.since : now,
    context: window > 0 ? { tokens: num(c.tokens), window, percent: num(c.percent) } : null,
    // Extensions before follow-ups send plain strings (all steers).
    queued: arr(msg.queued)
      .map((q) => (typeof q === "string" ? { text: q, followUp: false } : { text: str(obj(q).text), followUp: obj(q).followUp === true }))
      .filter((q) => q.text),
    jobs: arr(msg.jobs)
      .map(obj)
      .map((j) => ({ id: str(j.id), type: str(j.type), label: str(j.label), agent: str(j.agent), since: num(j.since) }))
      .filter((j) => j.id),
    run: num(run.since) > 0 ? { since: num(run.since), intent: str(run.intent).slice(0, 120) } : null,
    leaf: str(msg.leaf),
    protocol: num(msg.protocol),
    build: str(msg.build),
    omp: /^\d+\.\d+\.\d+$/.exec(str(msg.omp))?.[0] ?? "",
    caps: parseCaps(msg.caps),
    stretch: parseStretch(msg.stretch, num(msg.protocol)),
    approval: str(approval.id) ? { id: str(approval.id), tool: str(approval.tool).slice(0, 120), reason: str(approval.reason).slice(0, 500) } : null,
  };
}

/** Whether the change shows in the list (a draft, the queue or the context gauge alone doesn't). */
export function listChanged(before: BridgeState, after: BridgeState): boolean {
  return (
    before.model !== after.model ||
    before.thinking !== after.thinking ||
    before.tier !== after.tier ||
    before.status !== after.status ||
    before.sessionId !== after.sessionId ||
    before.protocol !== after.protocol ||
    before.build !== after.build ||
    JSON.stringify(before.caps) !== JSON.stringify(after.caps) ||
    JSON.stringify(before.jobs) !== JSON.stringify(after.jobs) ||
    // The row's status line shows what the turn does, or the tool it asks to allow.
    before.run?.intent !== after.run?.intent ||
    before.approval?.id !== after.approval?.id
  );
}
