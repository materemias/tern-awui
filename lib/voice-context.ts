import { parse as parseStretch, streamingView } from "omp-stretch/stretch-core";
import { plainText } from "./push";

/** The longest one line of a voice call's context may be. */
export const VOICE_CONTEXT_LINE = 600;
/** The most context a voice call gets. */
export const VOICE_CONTEXT_TOTAL = 4000;

/**
 * A session's recent conversation for a voice call's model: its prompts (a `/btw` steer as the
 * user's via /btw, a collab guest's as the guest's) and each turn's final reply, oldest first, one plain line each (markdown stripped
 * as in push bodies, stretches as their short forms), the newest that fit {@link VOICE_CONTEXT_TOTAL}.
 * "" when there is none.
 */
export function voiceContext(entries: readonly { role: string; text?: string; via?: string }[]): string {
  const said: [string, string][] = [];
  let reply = "";
  for (const e of entries) {
    if (e.role === "user") {
      if (reply) said.push(["Assistant", reply]);
      reply = "";
      if (e.text) said.push([e.via === "btw" ? "User via /btw" : e.via === "guest" ? "Guest" : "User", e.text]);
    } else if (e.role === "assistant" && e.text?.trim()) reply = e.text;
  }
  if (reply) said.push(["Assistant", reply]);
  const lines: string[] = [];
  let total = 0;
  for (let i = said.length - 1; i >= 0; i--) {
    const [who, text] = said[i];
    const plain = plainText(who === "Assistant" ? streamingView(parseStretch(text)) : text).replace(/\s+/g, " ").trim();
    const line = `${who}: ${plain.length > VOICE_CONTEXT_LINE ? `${plain.slice(0, VOICE_CONTEXT_LINE - 1)}…` : plain}`;
    total += line.length + 1;
    if (total > VOICE_CONTEXT_TOTAL) break;
    lines.push(line);
  }
  return lines.reverse().join("\n");
}
