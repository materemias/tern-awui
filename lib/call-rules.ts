// Phone calls an agent places with `call_user`: the user's rules (call.json) and the check every
// call passes before any phone rings. The model never decides these; the server does.
import { obj } from "./json";

export type CallRules = {
  /** When the user wants to be called, in their words; the extension puts it in the tool's description. */
  when: string;
  ringSeconds: number;
  minMinutesBetween: number;
  maxPerDay: number;
};

export const DEFAULT_CALL_RULES: CallRules = {
  when: "Call only when I explicitly asked you to call me in this situation, or when you find an emergency that needs my answer right now: a critical incident in a system (production down, data loss, live money at risk), an active attack or security breach, or another matter of the highest priority that can't wait until I'm back at my desk. Unless I asked for it, never call for routine questions, progress updates or finished work.",
  ringSeconds: 45,
  minMinutesBetween: 10,
  maxPerDay: 8,
};

/** Placed calls kept in call-history.json. */
export const CALL_HISTORY_MAX = 50;
const DAY_MS = 24 * 60 * 60_000;

function clamped(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(Math.max(Math.round(value), min), max) : fallback;
}

/** call.json as the server and extension use it: missing or mistyped keys take the defaults, numbers are clamped. */
export function parseCallRules(raw: unknown): CallRules {
  const v = obj(raw);
  const d = DEFAULT_CALL_RULES;
  return {
    when: typeof v.when === "string" && v.when.trim() ? v.when.trim() : d.when,
    ringSeconds: clamped(v.ringSeconds, d.ringSeconds, 10, 180),
    minMinutesBetween: clamped(v.minMinutesBetween, d.minMinutesBetween, 0, 1440),
    maxPerDay: clamped(v.maxPerDay, d.maxPerDay, 1, 50),
  };
}

/** call-history.json: epoch-ms times of placed calls, oldest first; anything else is skipped. */
export function parseCallHistory(raw: unknown): number[] {
  return (Array.isArray(raw) ? raw : []).filter((t): t is number => typeof t === "number" && Number.isFinite(t)).sort((a, b) => a - b);
}

/** The history with a call placed at `now`, the newest `CALL_HISTORY_MAX` kept. */
export function withCall(history: number[], now: number): number[] {
  return [...history, now].slice(-CALL_HISTORY_MAX);
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const startOfDay = (t: number) => {
  const d = new Date(t);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
};
/** `HH:MM` in the server's time zone, the user's, with `tomorrow`/`yesterday` when `t` is not on `now`'s day. */
export const clockTime = (t: number, now: number) => {
  const d = new Date(t);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const days = Math.round((startOfDay(t) - startOfDay(now)) / DAY_MS);
  return days === 1 ? `tomorrow ${hm}` : days === -1 ? `yesterday ${hm}` : hm;
};

/**
 * Why a call may not ring now, as a sentence the agent can relay; null when it may. `limit`: the user's
 * limits stopped it (another call ringing, the gap, the daily cap), so it goes on the missed-call list;
 * otherwise calls aren't set up.
 */
export function callRefusal(input: { rules: CallRules; history: number[]; now: number; ringing: boolean; devices: number; serviceAccount: boolean }): { detail: string; limit: boolean } | null {
  const { rules, history, now } = input;
  if (!input.devices) return { detail: "no phone is registered: open the tern-awui+ app on the phone", limit: false };
  if (!input.serviceAccount) return { detail: "the server has no Firebase service account (firebase-service-account.json)", limit: false };
  if (input.ringing) return { detail: "another call is ringing; only one call rings at a time", limit: true };
  const reasons: string[] = [];
  const last = history.at(-1);
  const gapUntil = last === undefined ? 0 : last + rules.minMinutesBetween * 60_000;
  if (last !== undefined && gapUntil > now)
    reasons.push(`the last call was ${plural(Math.max(Math.floor((now - last) / 60_000), 0), "minute")} ago; calls need ${plural(rules.minMinutesBetween, "minute")} between them`);
  const today = history.filter((t) => now - t < DAY_MS);
  // The cap frees up once enough of today's calls are a day old.
  const capUntil = today.length >= rules.maxPerDay ? today[today.length - rules.maxPerDay] + DAY_MS : 0;
  if (capUntil > now) reasons.push(`${plural(today.length, "call")} in the last 24 hours already; the limit is ${rules.maxPerDay} a day`);
  if (!reasons.length) return null;
  // The later limit decides; rounded up, so the time named never comes before the call may ring.
  const next = clockTime(Math.ceil(Math.max(gapUntil, capUntil) / 60_000) * 60_000, now);
  return { detail: `${reasons.join("; and ")}, so the next can ring from ${next}`, limit: true };
}

/** How a call that didn't reach the user ended: refused by the limits, unanswered, declined, or no phone took the ring. */
export type MissedOutcome = "refused" | "missed" | "declined" | "failed";
/**
 * A call on the missed-call list (call-missed.json), until the user calls back or dismisses it.
 * `sessionId`: the omp session that called, so a callback doesn't reach another session in its pane.
 */
export type MissedCall = { id: string; block: string; sessionId: string; title: string; reason: string; at: number; outcome: MissedOutcome; detail: string };
/** A missed call as the app lists it: `callable` while the session that called still runs and can take a voice call. */
export type MissedCallView = Omit<MissedCall, "sessionId"> & { callable: boolean };
/** Missed calls kept, and for how long: the reason of a day-old call is stale. */
export const MISSED_MAX = 20;
export const MISSED_KEEP_MS = DAY_MS;
const MISSED_OUTCOMES: string[] = ["refused", "missed", "declined", "failed"] satisfies MissedOutcome[];
export const isMissedOutcome = (outcome: string): outcome is MissedOutcome => MISSED_OUTCOMES.includes(outcome);

/** call-missed.json at `now`: well-formed entries younger than a day, oldest first, the newest `MISSED_MAX`. */
export function parseMissedCalls(raw: unknown, now: number): MissedCall[] {
  return (Array.isArray(raw) ? raw : [])
    .map(obj)
    .filter((m) => typeof m.id === "string" && typeof m.block === "string" && typeof m.reason === "string" && typeof m.at === "number" && now - m.at < MISSED_KEEP_MS && isMissedOutcome(String(m.outcome)))
    .map((m) => ({ id: String(m.id), block: String(m.block), sessionId: String(m.sessionId ?? ""), title: String(m.title ?? ""), reason: String(m.reason), at: Number(m.at), outcome: m.outcome as MissedOutcome, detail: String(m.detail ?? "") }))
    .sort((a, b) => a.at - b.at)
    .slice(-MISSED_MAX);
}
