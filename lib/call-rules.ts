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
  minMinutesBetween: 30,
  maxPerDay: 4,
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

/** Why a call may not ring now, as a sentence the agent can relay; null when it may. */
export function callRefusal(input: { rules: CallRules; history: number[]; now: number; ringing: boolean; devices: number; serviceAccount: boolean }): string | null {
  const { rules, history, now } = input;
  if (input.ringing) return "another call is ringing; only one call rings at a time";
  if (!input.devices) return "no phone is registered: open the tern-awui+ app on the phone";
  if (!input.serviceAccount) return "the server has no Firebase service account (firebase-service-account.json)";
  const last = history.at(-1);
  if (last !== undefined && now - last < rules.minMinutesBetween * 60_000) {
    const ago = Math.max(Math.floor((now - last) / 60_000), 0);
    return `the last call was ${plural(ago, "minute")} ago; calls need ${plural(rules.minMinutesBetween, "minute")} between them`;
  }
  const today = history.filter((t) => now - t < DAY_MS).length;
  if (today >= rules.maxPerDay) return `${plural(today, "call")} in the last 24 hours already; the limit is ${rules.maxPerDay} a day`;
  return null;
}
