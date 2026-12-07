// Voice calls: omp's live mode (`/live`) with the phone as its microphone and speaker. The phone's
// WebRTC peer carries the audio to OpenAI; omp signals the call (through the bridge) and runs what
// the voice model hands off as ordinary turns of the session, which the chat then shows.
import { useEffect, useRef, useState } from "preact/hooks";
import { postJson, type Voice } from "./api";
import { holdStream, useWakeLock } from "./hooks";
import { ANSWERED_CALL_EVENT, dropParam, parseRoute } from "./lib";
import { buzz } from "./parts";

/** How long the offer waits for the phone's network candidates before it goes with what it has. */
const ICE_WAIT_MS = 1500;

/** What the phone shows for each of omp's live phases (a call with the phone's audio has no `speaking`). */
export const PHASE_LABEL: Record<string, string> = {
  connecting: "Connecting…",
  listening: "Listening",
  working: "Agent working",
  muted: "Muted",
  error: "Voice error",
};

/** `seen`: the stream has reported this call (tagged with its `attempt`) at least once. `beep`: sounds once the voice model hears the user. */
type Call = { block: string; attempt: string; seen: boolean; pc: RTCPeerConnection; mic: MediaStream; audio: HTMLAudioElement; beep: Beep; release: () => void };
/** `starting`: asking for the microphone and waiting for omp's answer; `on`: audio flows. */
export type CallState = "idle" | "starting" | "on";
/**
 * The phone's side of a session's voice call (`useVoiceCall`). `flowing`: audio flows (omp's phase left connecting, or the peer connected).
 * `hungUp`: the attempt this page last ended; omp may still report it live for a moment.
 */
export type VoiceCall = { state: CallState; flowing: boolean; muted: boolean; hungUp: string | null; toggleMute(): void; start(phoneCall?: string): Promise<void>; hangup(): void };

/** The call omp runs on the session, unless it ended or this page hung it up (its end has not arrived yet). */
export function liveVoice(voice: Voice | null, call: VoiceCall): Voice | null {
  return voice && !voice.ended && voice.attempt !== call.hungUp ? voice : null;
}

/**
 * The session screen's call (`useSessionCall`): the call, whether omp takes one, and its error line.
 * `cancelAnswer`: an answered agent call that hasn't started yet never will.
 */
export type SessionCall = VoiceCall & { voiceable: boolean; error: string | null; setError(error: string | null): void; cancelAnswer(): void };

/** The tern-awui+ app's WebView bridge (android/); absent in a browser. */
/**
 * `callState`: "starting" while the microphone, the offer and omp's signaling run; "on" once audio
 * flows; "idle" after either. `unlock()` and `close()` (leaves call-only mode and moves the app back
 * behind the lock screen) and `beep()` (a short tone on the call's audio path) came later: an older
 * Call app lacks them.
 */
type AndroidBridge = { callState(state: CallState): void; setSpeaker(on: boolean): void; isSpeaker(): boolean; unlock?(): void; close?(): void; beep?(): void; takeShare?(): string | null };
declare global {
  interface Window {
    TernAwuiAndroid?: AndroidBridge;
    /** Defined while this page runs a call: the Call app's ongoing-call notification hangs up through it. */
    ternAwuiHangup?: () => void;
    /** Defined in call-only mode: the Call app calls it once the phone is unlocked (`unlock()`), or when it leaves the mode after a call ended. */
    ternAwuiUnlocked?: () => void;
    /** The tern-awui+ app calls it when another app shared something to it while this page is open (see share.ts). */
    ternAwuiShare?: () => void;
  }
}

/** Resolves once the peer has gathered its candidates, or after `ms`. */
function iceGathered(pc: RTCPeerConnection, ms: number): Promise<void> {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  const { promise, resolve } = Promise.withResolvers<void>();
  const check = () => {
    if (pc.iceGatheringState === "complete") done();
  };
  const done = () => {
    clearTimeout(timer);
    pc.removeEventListener("icegatheringstatechange", check);
    resolve();
  };
  const timer = setTimeout(done, ms);
  pc.addEventListener("icegatheringstatechange", check);
  return promise;
}

/** Why the microphone couldn't open, as the user can act on it. */
export function micError(err: unknown): string {
  const name = err instanceof DOMException ? err.name : "";
  if (name === "NotAllowedError") return "Microphone blocked: allow it in the site settings";
  if (name === "NotFoundError") return "No microphone found";
  return `Microphone failed: ${err instanceof Error ? err.message : String(err)}`;
}

/** The "you can talk now" tone: `play` sounds it, `close` frees its audio. */
type Beep = { play(): void; close(): void };

/** The tone: short, quiet, with a soft start and end so it doesn't click. */
const BEEP_MS = 150;
const BEEP_HZ = 880;
const BEEP_GAIN = 0.08;
const BEEP_RAMP_S = 0.02;

/**
 * Made in the tap that starts a call, where browsers let an audio context start. Inside the Call app
 * the app beeps on the call's own audio path (earpiece or headset); a browser, and an older app
 * without `beep()`, play it through WebAudio.
 */
function prepareBeep(): Beep {
  const bridge = window.TernAwuiAndroid;
  if (typeof bridge?.beep === "function") return { play: () => bridge.beep?.(), close() {} };
  let ctx: AudioContext;
  try {
    ctx = new AudioContext();
  } catch {
    return { play() {}, close() {} }; // no WebAudio (or none allowed): the call goes on without its beep
  }
  void ctx.resume().catch(() => {});
  return {
    play() {
      const t = ctx.currentTime;
      const end = t + BEEP_MS / 1000;
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0, t);
      gain.gain.linearRampToValueAtTime(BEEP_GAIN, t + BEEP_RAMP_S);
      gain.gain.setValueAtTime(BEEP_GAIN, end - BEEP_RAMP_S);
      gain.gain.linearRampToValueAtTime(0, end);
      gain.connect(ctx.destination);
      const tone = ctx.createOscillator();
      tone.frequency.value = BEEP_HZ;
      tone.connect(gain);
      tone.start(t);
      tone.stop(end);
    },
    close: () => void ctx.close().catch(() => {}),
  };
}

/**
 * The realtime server's events that report its session on the call's `oai-events` channel
 * (`session.started` from omp's Frameless Bidi endpoint, `session.created`/`session.updated` from
 * an OpenAI-style one). The channel only carries them once the peer's media path is up, so from
 * the first one the voice model hears the microphone; omp's own phase turns `listening` as soon as
 * its sideband connects, before the phone's audio arrives.
 */
const SESSION_EVENTS: Record<string, true> = { "session.started": true, "session.created": true, "session.updated": true };

/** Whether an `oai-events` message is the realtime session reporting itself live. */
function sessionLive(data: unknown): boolean {
  if (typeof data !== "string") return false;
  try {
    const type: unknown = JSON.parse(data)?.type;
    return typeof type === "string" && SESSION_EVENTS[type] === true;
  } catch {
    return false;
  }
}

/** The most a `session.context.append` may carry, in UTF-8 bytes (omp's `CONTEXT_CHUNK_BYTES`). */
const CONTEXT_CHUNK_BYTES = 500;

/** `text` in pieces of at most {@link CONTEXT_CHUNK_BYTES} UTF-8 bytes, never cut inside a character. */
export function chunkContext(text: string): string[] {
  const chunks: string[] = [];
  let start = 0;
  let bytes = 0;
  for (let i = 0; i < text.length; ) {
    const code = text.codePointAt(i)!;
    const size = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (bytes + size > CONTEXT_CHUNK_BYTES) {
      chunks.push(text.slice(start, i));
      start = i;
      bytes = 0;
    }
    bytes += size;
    i += code > 0xffff ? 2 : 1;
  }
  if (start < text.length) chunks.push(text.slice(start));
  return chunks;
}

/**
 * What the phone tells the voice model once its `oai-events` channel opens, as commentary: why the
 * agent called (an answered `call_user`), then what the session has been working on.
 */
export function contextAppends(context: string, reason?: string): string[] {
  const texts: string[] = [];
  if (reason) texts.push(`Why you called the user: ${reason}\nWhen the user first speaks, open by saying why you called.`);
  if (context) texts.push(`What this session has been working on (most recent last):\n${context}`);
  return texts.flatMap(chunkContext).map((text) => JSON.stringify({ type: "session.context.append", channel: "commentary", content: [{ type: "input_text", text }] }));
}

/**
 * The phone's side of a voice call on `block`: `start` opens the microphone and a WebRTC peer and
 * hands its offer to omp; `voice` (the stream's report) ends it, and its `muted` phase (omp's mute
 * key) silences the microphone as the phone's own mute does. Leaving the session hangs up.
 * Each start has an attempt id: the server tags the call with it, so this phone knows which reports
 * are its own, and its automatic hang-ups (a failed start, leaving) can only end its own call.
 */
export function useVoiceCall(block: string, voice: Voice | null, setError: (error: string | null) => void): VoiceCall {
  const call = useRef<Call | null>(null);
  /** The start waiting for the microphone; hanging up or leaving clears it, so a late grant opens nothing. */
  const asking = useRef<object | null>(null);
  const [state, setState] = useState<CallState>("idle");
  const [muted, setMuted] = useState(false);
  /** The peer reached `connected`: audio flows even before omp's next phase. */
  const [linked, setLinked] = useState(false);
  const [hungUp, setHungUp] = useState<string | null>(null);

  const teardown = () => {
    const c = call.current;
    if (!c) return;
    call.current = null;
    c.pc.close();
    for (const track of c.mic.getTracks()) track.stop();
    c.audio.srcObject = null;
    c.release();
    c.beep.close();
    setState("idle");
    setMuted(false);
    setLinked(false);
  };

  /** Asks omp to end `attempt`'s call, if that is the one it runs; a newer call is left alone. */
  const endAttempt = (c: Call, keepalive = false) => {
    setHungUp(c.attempt);
    // A hang-up that didn't arrive left the call running: show it again, with its Hang up.
    const failed = () => setHungUp((h) => (h === c.attempt ? null : h));
    void postJson(`/api/blocks/${c.block}/hangup`, { attempt: c.attempt }, { keepalive }).then((r) => r.ok || failed(), failed);
  };

  /** Ends this phone's call, or its start (a start still asking for the microphone sent nothing yet). */
  const hangupOwn = (keepalive = false) => {
    const c = call.current;
    if (asking.current) {
      asking.current = null;
      setState("idle");
    }
    teardown();
    if (!c) return;
    buzz();
    endAttempt(c, keepalive);
  };

  /** `phoneCall`: the agent's call (`call_user`) the phone answered; omp's voice model is told why it called. */
  const start = async (phoneCall?: string) => {
    if (call.current || asking.current) return;
    if (!navigator.mediaDevices?.getUserMedia || typeof RTCPeerConnection === "undefined") return setError("Voice needs HTTPS and a browser with WebRTC");
    setError(null);
    setState("starting");
    // Made during the tap: some browsers only let audio that a gesture created play.
    const audio = new Audio();
    audio.autoplay = true;
    const beep = prepareBeep();
    const prompt = {};
    asking.current = prompt;
    let mic: MediaStream;
    try {
      mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch (err) {
      beep.close();
      if (asking.current !== prompt) return;
      asking.current = null;
      setState("idle");
      return setError(micError(err));
    }
    // Hung up, or left the session, while the permission prompt was open.
    if (asking.current !== prompt) {
      beep.close();
      for (const track of mic.getTracks()) track.stop();
      return;
    }
    asking.current = null;
    const pc = new RTCPeerConnection();
    const c: Call = { block, attempt: crypto.randomUUID(), seen: false, pc, mic, audio, beep, release: holdStream() };
    call.current = c;
    pc.addTrack(mic.getAudioTracks()[0], mic);
    // OpenAI's realtime peer expects this channel; omp reads the call's events on its own socket,
    // and the phone tells the voice model the session's context over it.
    const events = pc.createDataChannel("oai-events");
    // One beep per call: the first session event, never a later one.
    events.onmessage = (e) => {
      if (call.current !== c || !sessionLive(e.data)) return;
      events.onmessage = null;
      beep.play();
    };
    pc.ontrack = (e) => {
      audio.srcObject = e.streams[0] ?? new MediaStream([e.track]);
      void audio.play().catch(() => {});
    };
    pc.onconnectionstatechange = () => {
      if (call.current === c && pc.connectionState === "connected") setLinked(true);
      if (call.current !== c || (pc.connectionState !== "failed" && pc.connectionState !== "closed")) return;
      setError("Voice connection lost");
      hangupOwn();
    };
    let r: Response | null = null;
    try {
      await pc.setLocalDescription(await pc.createOffer());
      await iceGathered(pc, ICE_WAIT_MS);
      // Hung up while the peer gathered candidates: no offer goes out.
      if (call.current !== c) return;
      r = await postJson(`/api/blocks/${block}/voice`, { sdp: pc.localDescription?.sdp ?? "", attempt: c.attempt, ...(phoneCall && { call: phoneCall }) });
      const data: { sdp?: unknown; error?: string; context?: unknown; reason?: unknown } = await r.json().catch(() => ({}));
      // Hung up while omp signaled: the hang-up may have reached omp before the offer did.
      if (call.current !== c) return void (r.ok && endAttempt(c));
      if (!r.ok || typeof data.sdp !== "string") throw new Error(data.error ?? `HTTP ${r.status}`);
      const appends = contextAppends(typeof data.context === "string" ? data.context : "", typeof data.reason === "string" ? data.reason : undefined);
      if (appends.length)
        events.onopen = () => {
          for (const message of appends) events.send(message);
        };
      await pc.setRemoteDescription({ type: "answer", sdp: data.sdp });
      if (call.current !== c) return;
      setState("on");
      buzz();
    } catch (err) {
      if (call.current !== c) return;
      teardown();
      // A refused offer (another call runs, a bad offer) started nothing; anything else may have.
      if (!r || r.status >= 500 || r.ok) endAttempt(c);
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  // omp ended this phone's call: its stop key, `/live`, a failure, or the session going away. Only
  // reports tagged with this call's attempt count; once one arrived, "no call" (a stream that
  // reconnected after missing the end) ends it too.
  useEffect(() => {
    const c = call.current;
    if (!c) return;
    if (voice?.attempt === c.attempt) {
      if (!voice.ended) return void (c.seen = true);
      teardown();
      if (voice.error) setError(voice.error);
    } else if (!voice && c.seen) {
      teardown();
    }
  }, [voice]);
  // The hung-up attempt's end (or no call at all) arrived: nothing is left to hide.
  useEffect(() => {
    if (hungUp && (!voice || (voice.attempt === hungUp && voice.ended))) setHungUp(null);
  }, [voice]);

  // The microphone is silent while the phone mutes or omp's phase says muted.
  const phase = voice && !voice.ended ? voice.phase : "";
  useEffect(() => {
    for (const track of call.current?.mic.getAudioTracks() ?? []) track.enabled = !muted && phase !== "muted";
  }, [muted, phase, state]);

  // Keeps the screen on through the call (the browser lets go when the page hides; it comes back with it).
  useWakeLock(state !== "idle");

  // The Call app follows this page's call: audio routing, and its ongoing-call notification, whose
  // Hang up calls `ternAwuiHangup`. The first idle is no change.
  const on = state !== "idle";
  const flowing = state === "on" && (linked || (phase !== "" && phase !== "connecting"));
  const native: CallState = !on ? "idle" : flowing ? "on" : "starting";
  const reported = useRef<CallState>("idle");
  useEffect(() => {
    if (native === reported.current) return;
    reported.current = native;
    window.TernAwuiAndroid?.callState(native);
  }, [native]);
  useEffect(() => {
    if (!on) return;
    const hangupHere = () => hangupOwn();
    window.ternAwuiHangup = hangupHere;
    return () => {
      if (window.ternAwuiHangup === hangupHere) delete window.ternAwuiHangup;
    };
  }, [on]);
  // Unmounting ends the call without another render, so the app hears of it here.
  useEffect(
    () => () => {
      if (reported.current !== "idle") window.TernAwuiAndroid?.callState("idle");
      reported.current = "idle";
    },
    [],
  );

  // Leaving the session (or the page) hangs up, so no call talks to nobody.
  useEffect(() => {
    const onHide = () => hangupOwn(true);
    addEventListener("pagehide", onHide);
    return () => {
      removeEventListener("pagehide", onHide);
      hangupOwn();
    };
  }, [block]);

  /** This phone's call, or (none here) the call another device runs on this session. */
  const hangup = () => {
    if (call.current || asking.current) return hangupOwn();
    buzz();
    void postJson(`/api/blocks/${block}/hangup`, {}).catch(() => {});
  };

  return { state, flowing, muted, hungUp, toggleMute: () => setMuted((m) => !m), start, hangup };
}

/**
 * `?call=<id>` before the hash: the Call app opened this session to answer an agent's call, or the
 * missed-call list called back. Once the session can take a voice call, it starts on its own (once: the
 * parameter leaves the URL). A call back on the session already open has no hash change to rerender it,
 * so it sends `ANSWERED_CALL_EVENT`. The returned cancel drops the parameter, so a session that becomes
 * ready later starts nothing.
 */
export function useAnsweredCall(block: string, ready: boolean, start: (phoneCall: string) => void): () => void {
  useEffect(() => {
    const take = () => {
      const id = new URLSearchParams(location.search).get("call");
      if (!id || !ready || location.hash !== `#/b/${block}`) return;
      dropParam("call");
      start(id);
    };
    take();
    addEventListener(ANSWERED_CALL_EVENT, take);
    return () => removeEventListener(ANSWERED_CALL_EVENT, take);
  }, [block, ready]);
  return () => dropParam("call");
}

/**
 * Call-only mode: the Call app answered on the lock screen and opened `?callonly=1#/b/<block>` over it,
 * so the page shows that session's call and nothing that leads elsewhere. The parameter stays in the
 * URL until the phone is unlocked, so a reload over the lock screen stays in the mode. Null in a
 * browser, which has no lock screen to stay inside.
 */
export function callOnlyBlock(): string | null {
  if (!window.TernAwuiAndroid || new URLSearchParams(location.search).get("callonly") !== "1") return null;
  const route = parseRoute(location.hash);
  return route.view === "session" ? route.block : null;
}

/** The call-only session (`callOnlyBlock`) until the Call app reports the phone unlocked; then null. */
export function useCallOnly(): string | null {
  const [block, setBlock] = useState(callOnlyBlock);
  useEffect(() => {
    if (!block) return;
    const unlocked = () => {
      dropParam("callonly");
      setBlock(null);
    };
    window.ternAwuiUnlocked = unlocked;
    return () => {
      if (window.ternAwuiUnlocked === unlocked) delete window.ternAwuiUnlocked;
    };
  }, [block]);
  return block;
}

/**
 * A session's voice call with its error line, owned by the session screen so the call outlives
 * call-only mode ending. `voiceable`: omp reports voice calls (an extension from before caps has none).
 */
export function useSessionCall(block: string, voice: Voice | null, voiceable: boolean): SessionCall {
  const [error, setError] = useState<string | null>(null);
  const call = useVoiceCall(block, voice, setError);
  const cancelAnswer = useAnsweredCall(block, voiceable, (phoneCall) => void call.start(phoneCall));
  return { ...call, voiceable, error, setError, cancelAnswer };
}

/** How long a finger must rest on the black screen to bring the call back: a brush in a pocket doesn't. */
export const WAKE_HOLD_MS = 1000;
/** How far the resting finger may drift before the hold no longer counts. */
const WAKE_SLOP_PX = 20;
/** How long the dim hint stays after the screen goes black or is touched. */
const HINT_MS = 3000;

/**
 * Pocket mode: the screen stays on but shows only black, so the microphone keeps working (Android
 * silences a page's microphone while the screen is off) and touches in a pocket do nothing. Holding
 * a finger still for `WAKE_HOLD_MS` brings the call back. Full screen hides the system bars, and an
 * edge swipe there reveals them instead of going back (which would leave the session and end the call).
 */
function Pocket({ label, onWake }: { label: string; onWake: () => void }) {
  const [hint, setHint] = useState(true);
  const hold = useRef<{ timer: number; x: number; y: number } | null>(null);
  const hintTimer = useRef(0);
  const showHint = () => {
    setHint(true);
    clearTimeout(hintTimer.current);
    hintTimer.current = window.setTimeout(() => setHint(false), HINT_MS);
  };
  const release = () => {
    if (hold.current) clearTimeout(hold.current.timer);
    hold.current = null;
  };
  useEffect(() => {
    showHint();
    let entered = false;
    if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
      document.documentElement.requestFullscreen({ navigationUI: "hide" }).then(() => (entered = true), () => {});
    }
    return () => {
      release();
      clearTimeout(hintTimer.current);
      if (entered && document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    };
  }, []);
  return (
    <div
      class="pocket"
      role="button"
      aria-label="Black screen: hold to show the call"
      // The session's sideways swipe must not see these touches: it would leave the session and end the call.
      onTouchStart={(e) => e.stopPropagation()}
      onTouchMove={(e) => e.stopPropagation()}
      onPointerDown={(e) => {
        showHint();
        release();
        hold.current = { timer: window.setTimeout(onWake, WAKE_HOLD_MS), x: e.clientX, y: e.clientY };
      }}
      onPointerMove={(e) => {
        if (hold.current && Math.hypot(e.clientX - hold.current.x, e.clientY - hold.current.y) > WAKE_SLOP_PX) release();
      }}
      onPointerUp={release}
      onPointerCancel={release}
    >
      <div class={`pocket-hint${hint ? " on" : ""}`}>
        {label}
        <br />
        Hold to show the call
      </div>
    </div>
  );
}

/** The call above the composer: what omp is doing, the last thing each side said, mute, black screen and hang up. */
export function VoiceBar({ voice, call }: { voice: Voice | null; call: VoiceCall }) {
  const [pocket, setPocket] = useState(false);
  const android = window.TernAwuiAndroid;
  const [speaker, setSpeaker] = useState(false);
  const active = liveVoice(voice, call);
  const mine = call.state !== "idle";
  // Each call starts lit, on the route the app picked: the black screen and loudspeaker belong to the call they were turned on in.
  useEffect(() => {
    if (!mine) setPocket(false);
    setSpeaker(android?.isSpeaker() ?? false);
  }, [mine]);
  if (!mine && !active) return null;
  const phase = active?.phase ?? "connecting";
  const muted = mine && (call.muted || phase === "muted");
  const label = muted ? "Muted" : (PHASE_LABEL[phase] ?? phase);
  return (
    <div class={`voice voice-${muted ? "muted" : phase}`}>
      <div class="voice-head">
        <span class="voice-dot" />
        <span class="voice-phase">{label}</span>
        {!mine && <span class="voice-elsewhere">on another device</span>}
        <span class="spacer" />
        {mine && android && (
          <button
            type="button"
            class={`icon-btn${speaker ? " on" : ""}`}
            onClick={() => {
              android.setSpeaker(!speaker);
              setSpeaker(android.isSpeaker());
            }}
            aria-label={speaker ? "Earpiece" : "Loudspeaker"}
            title={speaker ? "Earpiece" : "Loudspeaker"}
            aria-pressed={speaker}
          >
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path d="M3.5 7.5h3l4-3.5v12l-4-3.5h-3Z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" />
              <path d="M13.5 7.2a4 4 0 0 1 0 5.6M15.6 5.1a7 7 0 0 1 0 9.8" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
            </svg>
          </button>
        )}
        {mine && (
          <button type="button" class="icon-btn" onClick={() => setPocket(true)} aria-label="Black screen (microphone stays on)" title="Black screen (microphone stays on)">
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path d="M15.5 12.6A6.5 6.5 0 0 1 7.4 4.5a6.5 6.5 0 1 0 8.1 8.1Z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" />
            </svg>
          </button>
        )}
        {mine && (
          <button type="button" class={`icon-btn${call.muted ? " on" : ""}`} onClick={call.toggleMute} aria-label={call.muted ? "Unmute" : "Mute"} title={call.muted ? "Unmute" : "Mute"} aria-pressed={call.muted}>
            <MicIcon off={call.muted} />
          </button>
        )}
        <button
          type="button"
          class="voice-end"
          onClick={call.hangup}
          aria-label="Hang up"
          title="Hang up"
        >
          <svg viewBox="0 0 20 20" aria-hidden="true">
            <path d="M3 11.5c3.9-3.3 10.1-3.3 14 0l-1.6 2.2-3-1.1v-2a8.6 8.6 0 0 0-4.8 0v2l-3 1.1Z" fill="currentColor" />
          </svg>
        </button>
      </div>
      {mine && pocket && <Pocket label={label} onWake={() => setPocket(false)} />}
      {active?.user && (
        <div class="voice-line voice-user">
          <span class="user-mark">›</span> {active.user}
        </div>
      )}
      {active?.assistant && <div class="voice-line">{active.assistant}</div>}
    </div>
  );
}

export function MicIcon({ off = false }: { off?: boolean }) {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true">
      <rect x="7.25" y="2.5" width="5.5" height="10" rx="2.75" fill="none" stroke="currentColor" stroke-width="1.4" />
      <path d="M4.5 9.5a5.5 5.5 0 0 0 11 0M10 15v2.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
      {off && <path d="m3.5 3.5 13 13" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />}
    </svg>
  );
}
