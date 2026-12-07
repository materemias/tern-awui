// Calls an agent placed that didn't reach you, on top of the session list: the whole reason, Call back
// (the session's voice call, as if the phone had rung and you answered) and Dismiss.
import { useEffect, useState } from "preact/hooks";
import { postReply, type MissedCall } from "./api";
import { age, ANSWERED_CALL_EVENT, dropParam } from "./lib";

const OUTCOME: Record<MissedCall["outcome"], string> = { refused: "Not rung", missed: "Missed", declined: "Declined", failed: "Didn't reach the phone" };

/**
 * Calls back: the server opens the call as answered, and the session's page starts its voice call
 * (`?call=<id>`, see useAnsweredCall). Null once the session opens, else why it can't.
 */
export async function callBack(id: string): Promise<string | null> {
  const { error, body } = await postReply(`/api/call/${encodeURIComponent(id)}/callback`, {});
  if (error) return error;
  const route = `#/b/${String(body.block)}`;
  const open = location.hash === route;
  // The route first, so `?call=` lands on the session's history entry, not the list's: Back must not start it again.
  location.hash = route;
  const params = new URLSearchParams(location.search);
  params.set("call", id);
  history.replaceState(history.state, "", `${location.pathname}?${params}${route}`);
  if (open) dispatchEvent(new Event(ANSWERED_CALL_EVENT));
  return null;
}

/** `?callback=<id>`: the tern-awui+ app's Call back on a missed-call notification; it calls back once. */
function useCallbackParam() {
  useEffect(() => {
    const id = new URLSearchParams(location.search).get("callback");
    if (!id) return;
    dropParam("callback");
    void callBack(id).then((error) => error && alert(`Call back failed: ${error}`));
  }, []);
}

export function MissedCalls({ calls, now }: { calls: MissedCall[]; now: number }) {
  useCallbackParam();
  const [busy, setBusy] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  if (!calls.length) return null;

  async function act(c: MissedCall, action: "callback" | "dismiss") {
    setBusy(c.id);
    const error = action === "callback" ? await callBack(c.id) : (await postReply(`/api/call/${encodeURIComponent(c.id)}/dismiss`, {})).error;
    setBusy(null);
    if (error) alert(`${action === "callback" ? "Call back" : "Dismiss"} failed: ${error}`);
  }

  return (
    <section class="missed" aria-label="Missed calls">
      {calls.map((c) => (
        <article key={c.id} class="missed-call">
          <header class="missed-head">
            <svg viewBox="0 0 20 20" aria-hidden="true" class="missed-icon">
              <path d="M6.2 2.8 8 6.4c.3.6.1 1.3-.4 1.7l-1.1.9a9 9 0 0 0 4.5 4.5l.9-1.1c.4-.5 1.1-.7 1.7-.4l3.6 1.8c.6.3.9 1 .7 1.6l-.5 1.4c-.3.9-1.2 1.4-2.1 1.3C8.6 17.5 2.5 11.4 1.9 4.6c-.1-.9.4-1.8 1.3-2.1l1.4-.5c.6-.2 1.3.1 1.6.8Z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" />
            </svg>
            <b class="missed-title">{c.title}</b>
            <span class="muted missed-when">
              {OUTCOME[c.outcome]} · {age(c.at, now)} ago
            </span>
          </header>
          {/* Folded to a few lines; a tap reads the whole reason. */}
          <p class={`missed-reason${open === c.id ? " open" : ""}`} onClick={() => setOpen(open === c.id ? null : c.id)}>
            {c.reason}
          </p>
          {(c.outcome === "refused" || c.outcome === "failed") && <p class="missed-detail muted">{c.detail}</p>}
          <div class="missed-actions">
            <button type="button" class="missed-back" disabled={busy === c.id || !c.callable} title={c.callable ? "Start the session's voice call about this" : "The session that called isn't running any more"} onClick={() => act(c, "callback")}>
              Call back
            </button>
            <button type="button" class="missed-dismiss" disabled={busy === c.id} onClick={() => act(c, "dismiss")}>
              Dismiss
            </button>
          </div>
        </article>
      ))}
    </section>
  );
}
