import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { Voice } from "./api";
import { fakeClock, settle } from "./fakes";

GlobalRegistrator.register({ url: "http://localhost/" });
afterAll(() => GlobalRegistrator.unregister());
// Static imports would bind Preact to the environment before the DOM is registered.
const { render } = await import("preact");
const { act } = await import("preact/test-utils");
const { chunkContext, useAnsweredCall, useVoiceCall, VoiceBar, WAKE_HOLD_MS } = await import("./voice");

const restore: (() => void)[] = [];
function property(target: object, key: PropertyKey, value: unknown) {
  const old = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, writable: true, value });
  restore.push(() => (old ? Object.defineProperty(target, key, old) : Reflect.deleteProperty(target, key)));
}

/** The peer's `oai-events` channel: what the page sent once `open` fired; `receive` delivers a server event. */
class FakeChannel {
  sent: { type: string; channel: string; content: { type: string; text: string }[] }[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  constructor(readonly label: string) {}
  send(data: string) { this.sent.push(JSON.parse(data)); }
  receive(type: string) { this.onmessage?.({ data: JSON.stringify({ type, session: { id: "s1" } }) }); }
}

/** WebAudio as far as the beep uses it: `tones` counts started oscillators. */
class FakeAudioContext {
  static all: FakeAudioContext[] = [];
  currentTime = 0;
  destination = {};
  resumed = false;
  closed = false;
  tones = 0;
  constructor() {
    FakeAudioContext.all.push(this);
  }
  async resume() { this.resumed = true; }
  async close() { this.closed = true; }
  createGain() {
    return { gain: { setValueAtTime() {}, linearRampToValueAtTime() {} }, connect() {} };
  }
  createOscillator() {
    return { frequency: { value: 0 }, connect() {}, start: () => void this.tones++, stop() {} };
  }
}

/** A WebRTC peer that offers at once; `gathering` holds its ICE candidates until `finishGathering`. */
class FakePeer extends EventTarget {
  static all: FakePeer[] = [];
  static gathering = false;
  iceGatheringState = FakePeer.gathering ? "gathering" : "complete";
  connectionState = "new";
  localDescription: RTCSessionDescriptionInit | null = null;
  remote: RTCSessionDescriptionInit | null = null;
  closed = false;
  onconnectionstatechange: (() => void) | null = null;
  ontrack: (() => void) | null = null;
  constructor() {
    super();
    FakePeer.all.push(this);
  }
  channels: FakeChannel[] = [];
  addTrack() {}
  createDataChannel(label: string) {
    const channel = new FakeChannel(label);
    this.channels.push(channel);
    return channel;
  }
  async createOffer() { return { type: "offer", sdp: "v=0 offer" }; }
  async setLocalDescription(d: RTCSessionDescriptionInit) { this.localDescription = d; }
  async setRemoteDescription(d: RTCSessionDescriptionInit) { this.remote = d; }
  close() { this.closed = true; }
  finishGathering() {
    this.iceGatheringState = "complete";
    this.dispatchEvent(new Event("icegatheringstatechange"));
  }
}

type Post = { url: string; body: Record<string, unknown> };
let posts: Post[];
let reply: (post: Post) => Response | Promise<Response>;
let track: { enabled: boolean; stop: ReturnType<typeof mock> };
let root: HTMLElement;
beforeEach(() => {
  posts = [];
  reply = () => Response.json({ ok: true });
  FakePeer.all = [];
  FakePeer.gathering = false;
  track = { enabled: true, stop: mock(() => {}) };
  property(globalThis, "RTCPeerConnection", FakePeer);
  property(navigator, "mediaDevices", { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) });
  property(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const post = { url, body: JSON.parse(String(init.body ?? "{}")) };
    posts.push(post);
    return reply(post);
  });
  root = document.createElement("div");
  document.body.append(root);
});
afterEach(async () => {
  await act(() => render(null, root));
  root.remove();
  for (const undo of restore.splice(0).reverse()) undo();
});

let errors: (string | null)[] = [];
function Host({ voice = null, block = "5" }: { voice?: Voice | null; block?: string }) {
  const call = useVoiceCall(block, voice, (e) => errors.push(e));
  return (
    <>
      <output>{call.state}</output>
      <button id="start" onClick={() => void call.start()} />
      <button id="hangup" onClick={call.hangup} />
    </>
  );
}
const show = (props: { voice?: Voice | null; block?: string } = {}) => act(async () => { render(<Host {...props} />, root); await settle(); });
const press = (id: string) => act(async () => { root.querySelector<HTMLButtonElement>(`#${id}`)!.click(); await settle(); });
const state = () => root.querySelector("output")!.textContent;
const offers = () => posts.filter((p) => p.url.endsWith("/voice"));
const hangups = () => posts.filter((p) => p.url.endsWith("/hangup"));
const call = (over: Partial<Voice>): Voice => ({ phase: "listening", user: "", assistant: "", ended: false, error: "", attempt: "", ...over });
beforeEach(() => { errors = []; });

test("leaving while the microphone prompt is open: a late grant stops its tracks and starts no call", async () => {
  const grant = Promise.withResolvers<MediaStream>();
  property(navigator, "mediaDevices", { getUserMedia: () => grant.promise });
  await show();
  await press("start");
  expect(state()).toBe("starting");
  await act(() => render(null, root));
  await act(async () => {
    grant.resolve({ getTracks: () => [track], getAudioTracks: () => [track] } as unknown as MediaStream);
    await grant.promise;
  });
  expect(track.stop).toHaveBeenCalledTimes(1);
  expect(FakePeer.all).toEqual([]);
  expect(posts).toEqual([]);
});

test("a call answered by omp is on; the offer names its attempt and the phone's hang-up names it too", async () => {
  reply = (p) => Response.json(p.url.endsWith("/voice") ? { sdp: "v=0 answer" } : { ok: true });
  await show();
  await press("start");
  expect(state()).toBe("on");
  const attempt = offers()[0].body.attempt;
  expect(offers()).toEqual([{ url: "/api/blocks/5/voice", body: { sdp: "v=0 offer", attempt } }]);
  expect(FakePeer.all[0].remote).toEqual({ type: "answer", sdp: "v=0 answer" });
  await press("hangup");
  expect(state()).toBe("idle");
  expect(hangups()).toEqual([{ url: "/api/blocks/5/hangup", body: { attempt } }]);
  expect(track.stop).toHaveBeenCalled();
});

test("a browser that refuses an AudioContext still starts the call, without its beep", async () => {
  property(globalThis, "AudioContext", class {
    constructor() {
      throw new Error("NotAllowedError");
    }
  });
  reply = (p) => Response.json(p.url.endsWith("/voice") ? { sdp: "v=0 answer" } : { ok: true });
  await show();
  await press("start");
  expect(state()).toBe("on");
  expect(offers()).toHaveLength(1);
});

test("once its channel opens, the phone tells the voice model why the agent called, then the session's context, in pieces of at most 500 bytes", async () => {
  const reason = "Prod is down. I need your OK to roll back.";
  const heading = "What this session has been working on (most recent last):\n";
  // 498 bytes with the heading, then a 4-byte emoji that would straddle the 500-byte line, then a 2-byte "é".
  const ascii = `User: ${"x".repeat(498 - heading.length - 6)}`;
  const context = `${ascii}😀é`;
  reply = (p) => Response.json(p.url.endsWith("/voice") ? { sdp: "v=0 answer", context, reason } : { ok: true });
  await show();
  await press("start");
  const channel = FakePeer.all[0].channels[0];
  expect(channel.label).toBe("oai-events");
  expect(channel.sent).toEqual([]);
  await act(() => channel.onopen!());
  const append = (text: string) => ({ type: "session.context.append", channel: "commentary", content: [{ type: "input_text", text }] });
  expect(channel.sent).toEqual([
    append(`Why you called the user: ${reason}\nWhen the user first speaks, open by saying why you called.`),
    append(`${heading}${ascii}`),
    append("😀é"),
  ]);
  expect(new TextEncoder().encode(`${heading}${ascii}`).length).toBe(498);
  // A long context: every piece within 500 bytes, and together the whole text.
  const long = "Assistant: ünïcödé 😀 ".repeat(200);
  const pieces = chunkContext(long);
  expect(pieces.join("")).toBe(long);
  for (const piece of pieces) {
    expect(new TextEncoder().encode(piece).length).toBeLessThanOrEqual(500);
    expect(piece).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
  }
});

test("a plain call tells the voice model only the session's context, and nothing when there is none", async () => {
  reply = (p) => Response.json(p.url.endsWith("/voice") ? { sdp: "v=0 answer", context: "User: Fix the build" } : { ok: true });
  await show();
  await press("start");
  const channel = FakePeer.all[0].channels[0];
  await act(() => channel.onopen!());
  expect(channel.sent).toEqual([{ type: "session.context.append", channel: "commentary", content: [{ type: "input_text", text: "What this session has been working on (most recent last):\nUser: Fix the build" }] }]);
  await press("hangup");
  reply = (p) => Response.json(p.url.endsWith("/voice") ? { sdp: "v=0 answer", context: "" } : { ok: true });
  await press("start");
  expect(FakePeer.all[1].channels[0].onopen).toBeNull();
});

test("a refused start sends no hang-up; a start omp may have taken ends only its own attempt", async () => {
  reply = (p) => (p.url.endsWith("/voice") ? Response.json({ error: "a voice call is already running" }, { status: 409 }) : Response.json({ ok: true }));
  await show();
  await press("start");
  expect(state()).toBe("idle");
  expect(errors.at(-1)).toBe("a voice call is already running");
  expect(hangups()).toEqual([]);
  reply = (p) => (p.url.endsWith("/voice") ? Response.json({ error: "omp did not start the call" }, { status: 502 }) : Response.json({ ok: true }));
  await press("start");
  expect(hangups()).toEqual([{ url: "/api/blocks/5/hangup", body: { attempt: offers()[1].body.attempt } }]);
});

test("hanging up while the peer gathers candidates sends no offer", async () => {
  FakePeer.gathering = true;
  await show();
  await press("start");
  await press("hangup");
  await act(async () => { FakePeer.all[0].finishGathering(); await settle(); });
  expect(offers()).toEqual([]);
  expect(FakePeer.all[0].closed).toBe(true);
});

test("only this call's reports end it: another call's end is ignored, and a reconnect's 'no call' ends it once seen", async () => {
  reply = (p) => Response.json(p.url.endsWith("/voice") ? { sdp: "v=0 answer" } : { ok: true });
  await show();
  await press("start");
  const attempt = String(offers()[0].body.attempt);
  // A previous call's late end, before this call was reported.
  await show({ voice: call({ attempt: "older", ended: true, error: "old failure" }) });
  expect(state()).toBe("on");
  // Not yet reported, so a 'no call' snapshot may be from before the server knew it.
  await show({ voice: null });
  expect(state()).toBe("on");
  await show({ voice: call({ attempt, phase: "muted" }) });
  expect(track.enabled).toBe(false);
  // The stream dropped and missed the end: reconnecting, the server reports no call.
  await show({ voice: null });
  expect(state()).toBe("idle");
  expect(track.stop).toHaveBeenCalled();
});

test("the call this phone hung up is never shown as another device's while omp's end is on its way", async () => {
  reply = (p) => Response.json(p.url.endsWith("/voice") ? { sdp: "v=0 answer" } : { ok: true });
  function WithBar({ voice }: { voice: Voice | null }) {
    const c = useVoiceCall("5", voice, (e) => errors.push(e));
    return (
      <>
        <button id="start" onClick={() => void c.start()} />
        <VoiceBar voice={voice} call={c} />
      </>
    );
  }
  const showBar = (voice: Voice | null) => act(async () => { render(<WithBar voice={voice} />, root); await settle(); });
  await showBar(null);
  await press("start");
  const attempt = String(offers()[0].body.attempt);
  await showBar(call({ attempt }));
  await act(async () => { root.querySelector<HTMLButtonElement>('[aria-label="Hang up"]')!.click(); await settle(); });
  expect(hangups()).toEqual([{ url: "/api/blocks/5/hangup", body: { attempt } }]);
  // omp still reports the call live until the hang-up reaches it: no bar, not "on another device".
  await showBar(call({ attempt, phase: "thinking" }));
  expect(root.querySelector(".voice")).toBeNull();
  await showBar(null);
  // A call another device starts afterwards still shows as that device's.
  await showBar(call({ attempt: "other" }));
  expect(root.querySelector(".voice-elsewhere")?.textContent).toBe("on another device");
});

test("a hang-up that fails to arrive shows the still-live call again, with its Hang up", async () => {
  reply = (p) => (p.url.endsWith("/voice") ? Response.json({ sdp: "v=0 answer" }) : new Response("down", { status: 502 }));
  function WithBar({ voice }: { voice: Voice | null }) {
    const c = useVoiceCall("5", voice, (e) => errors.push(e));
    return (
      <>
        <button id="start" onClick={() => void c.start()} />
        <VoiceBar voice={voice} call={c} />
      </>
    );
  }
  const showBar = (voice: Voice | null) => act(async () => { render(<WithBar voice={voice} />, root); await settle(); });
  await showBar(null);
  await press("start");
  const attempt = String(offers()[0].body.attempt);
  await showBar(call({ attempt }));
  await act(async () => { root.querySelector<HTMLButtonElement>('[aria-label="Hang up"]')!.click(); await settle(); });
  expect(hangups()).toHaveLength(1);
  await showBar(call({ attempt, phase: "thinking" }));
  expect(root.querySelector(".voice")).not.toBeNull();
  expect(root.querySelector('[aria-label="Hang up"]')).not.toBeNull();
});

test("black screen: brushes and short taps leave it dark, a still hold brings the call back, and the session swipe never sees its touches", async () => {
  const bar = (state: "idle" | "on") => <VoiceBar voice={call({})} call={{ state, flowing: state === "on", muted: false, hungUp: null, toggleMute() {}, start: async () => {}, hangup() {} }} />;
  const pocket = () => root.querySelector(".pocket");
  const pointer = (type: string, x = 100, y = 100) => act(() => void pocket()!.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: x, clientY: y })));
  const clock = fakeClock();
  restore.push(() => clock.restore());
  await act(() => render(bar("on"), root));
  await act(() => root.querySelector<HTMLButtonElement>('[aria-label="Black screen (microphone stays on)"]')!.click());
  const swiped = mock(() => {});
  root.addEventListener("touchstart", swiped);
  pocket()!.dispatchEvent(new Event("touchstart", { bubbles: true }));
  expect(swiped).not.toHaveBeenCalled();
  // A tap, then a hold that drifts like fabric: still dark.
  await pointer("pointerdown");
  await pointer("pointerup");
  await pointer("pointerdown");
  await pointer("pointermove", 140, 100);
  await act(() => clock.advance(WAKE_HOLD_MS + 50));
  expect(pocket()).not.toBeNull();
  await pointer("pointerdown");
  await act(() => clock.advance(WAKE_HOLD_MS + 50));
  expect(pocket()).toBeNull();
  // Dark again, then the call ends: the next call starts lit.
  await act(() => root.querySelector<HTMLButtonElement>('[aria-label="Black screen (microphone stays on)"]')!.click());
  await act(() => render(bar("idle"), root));
  await act(() => render(bar("on"), root));
  expect(pocket()).toBeNull();
});

function Answering({ ready, block = "5" }: { ready: boolean; block?: string }) {
  const call = useVoiceCall(block, null, (e) => errors.push(e));
  useAnsweredCall(block, ready, (id) => void call.start(id));
  return <output>{call.state}</output>;
}
// The start runs from an effect, which act flushes once its callback is done: a second act lets it finish.
const answering = async (props: { ready: boolean; block?: string }) => {
  await act(() => render(<Answering {...props} />, root));
  await act(settle);
};

test("opened to answer an agent's call: the session's voice call starts once it can, names the call, and the URL forgets it", async () => {
  reply = (p) => Response.json(p.url.endsWith("/voice") ? { sdp: "v=0 answer" } : { ok: true });
  restore.push(() => history.replaceState(null, "", "/"));
  history.replaceState(null, "", "/?call=call-1&x=1#/b/7");
  // Another session, or this one before it can take voice: nothing starts.
  await answering({ ready: true });
  await answering({ ready: false, block: "7" });
  expect(offers()).toEqual([]);
  await answering({ ready: true, block: "7" });
  expect(offers()).toEqual([{ url: "/api/blocks/7/voice", body: { sdp: "v=0 offer", attempt: offers()[0].body.attempt, call: "call-1" } }]);
  expect(state()).toBe("on");
  expect(location.search).toBe("?x=1");
  expect(location.hash).toBe("#/b/7");
  await answering({ ready: false, block: "7" });
  await answering({ ready: true, block: "7" });
  expect(offers()).toHaveLength(1);
});

test("inside the Call app: the page reports its call, the app's Hang up ends it, and the bar switches earpiece and loudspeaker", async () => {
  reply = (p) => Response.json(p.url.endsWith("/voice") ? { sdp: "v=0 answer" } : { ok: true });
  const states: string[] = [];
  let speaker = false;
  property(window, "TernAwuiAndroid", { callState: (s: string) => states.push(s), setSpeaker: (on: boolean) => (speaker = on), isSpeaker: () => speaker });
  await show();
  expect(states).toEqual([]);
  expect(window.ternAwuiHangup).toBeUndefined();
  await press("start");
  // Signaled but no audio yet: starting; the peer connecting makes it on.
  expect(states).toEqual(["starting"]);
  const peer = FakePeer.all.at(-1)!;
  peer.connectionState = "connected";
  await act(() => peer.onconnectionstatechange!());
  expect(states).toEqual(["starting", "on"]);
  await act(async () => { window.ternAwuiHangup!(); await settle(); });
  expect(state()).toBe("idle");
  expect(states).toEqual(["starting", "on", "idle"]);
  expect(hangups()).toEqual([{ url: "/api/blocks/5/hangup", body: { attempt: offers()[0].body.attempt } }]);
  expect(window.ternAwuiHangup).toBeUndefined();
  // Leaving the session mid-call tells the app too.
  await press("start");
  await act(() => render(null, root));
  expect(states).toEqual(["starting", "on", "idle", "starting", "idle"]);

  const bar = <VoiceBar voice={call({})} call={{ state: "on", flowing: true, muted: false, hungUp: null, toggleMute() {}, start: async () => {}, hangup() {} }} />;
  await act(() => render(bar, root));
  await act(() => root.querySelector<HTMLButtonElement>('[aria-label="Loudspeaker"]')!.click());
  expect(speaker).toBe(true);
  expect(root.querySelector('[aria-label="Earpiece"]')?.getAttribute("aria-pressed")).toBe("true");
  await act(() => root.querySelector<HTMLButtonElement>('[aria-label="Earpiece"]')!.click());
  expect(speaker).toBe(false);
});

test("the beep sounds once the realtime session reports itself on the call's channel, and only once per call", async () => {
  reply = (p) => Response.json(p.url.endsWith("/voice") ? { sdp: "v=0 answer" } : { ok: true });
  FakeAudioContext.all = [];
  property(globalThis, "AudioContext", FakeAudioContext);
  await show();
  await press("start");
  const [audio] = FakeAudioContext.all;
  expect(audio.resumed).toBe(true);
  const channel = FakePeer.all[0].channels[0];
  // Signaled and on, and the server's other events: not yet.
  expect(state()).toBe("on");
  channel.receive("input_transcript.added");
  channel.onmessage?.({ data: "not json" });
  expect(audio.tones).toBe(0);
  channel.receive("session.started");
  channel.receive("session.updated");
  channel.receive("session.started");
  expect(audio.tones).toBe(1);
  await press("hangup");
  expect(audio.closed).toBe(true);
});

test("inside a Call app that can beep, the app beeps on the call's audio path instead of WebAudio", async () => {
  reply = (p) => Response.json(p.url.endsWith("/voice") ? { sdp: "v=0 answer" } : { ok: true });
  FakeAudioContext.all = [];
  property(globalThis, "AudioContext", FakeAudioContext);
  const beep = mock(() => {});
  property(window, "TernAwuiAndroid", { callState() {}, setSpeaker() {}, isSpeaker: () => false, beep });
  await show();
  await press("start");
  const channel = FakePeer.all[0].channels[0];
  expect(beep).not.toHaveBeenCalled();
  channel.receive("session.created");
  channel.receive("session.created");
  expect(beep).toHaveBeenCalledTimes(1);
  expect(FakeAudioContext.all).toEqual([]);
});

test("an older Call app without beep falls back to WebAudio", async () => {
  reply = (p) => Response.json(p.url.endsWith("/voice") ? { sdp: "v=0 answer" } : { ok: true });
  FakeAudioContext.all = [];
  property(globalThis, "AudioContext", FakeAudioContext);
  property(window, "TernAwuiAndroid", { callState() {}, setSpeaker() {}, isSpeaker: () => false });
  await show();
  await press("start");
  FakePeer.all[0].channels[0].receive("session.started");
  expect(FakeAudioContext.all.map((a) => a.tones)).toEqual([1]);
});

test("in a browser the voice bar has no speaker switch", async () => {
  await act(() => render(<VoiceBar voice={call({})} call={{ state: "on", flowing: true, muted: false, hungUp: null, toggleMute() {}, start: async () => {}, hangup() {} }} />, root));
  expect(root.querySelector('[aria-label="Loudspeaker"]')).toBeNull();
});
