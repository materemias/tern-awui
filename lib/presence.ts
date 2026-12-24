// Whether the user is at the desktop. Linux: the compositor's idle notifications, through a minimal
// Wayland client for `ext_idle_notifier_v1` version 2 (KWin and others) that opens no window and polls
// nothing. GNOME, macOS and Windows only answer how long ago the last input was, so they are asked now
// and then.
import { dlopen } from "bun:ffi";
import { createConnection } from "node:net";
import { isAbsolute, join } from "node:path";

type Env = Record<string, string | undefined>;

/** `since`: when they left, the last keyboard or mouse input as far as it is known (ms). */
export type Presence = { atDesk: true } | { atDesk: false; since: number };

/** No desktop session yet, or it ended: looked for again after this. */
const RETRY_MS = 60_000;
/** GNOME, macOS and Windows: how soon a return to the desktop is noticed. */
const RETURN_POLL_MS = 5000;

// Object ids of this client; the protocol wants new ones in order.
const DISPLAY = 1;
const REGISTRY = 2;
const LISTED = 3;
const SEAT = 4;
const NOTIFIER = 5;
const IDLE = 6;

const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};
/** A Wayland string: its length with the closing NUL, then the bytes padded to 4. */
const text = (s: string) => {
  const length = Buffer.byteLength(s) + 1;
  const b = Buffer.alloc(4 + Math.ceil(length / 4) * 4);
  b.writeUInt32LE(length);
  b.write(s, 4);
  return b;
};
const message = (object: number, opcode: number, ...args: Buffer[]) => {
  const body = Buffer.concat(args);
  return Buffer.concat([u32(object), u32((((8 + body.length) << 16) | opcode) >>> 0), body]);
};

/**
 * The desktop's Wayland socket. The user manager knows the session's current one, also when this
 * service started before the login or outlived one; without systemd the server's own environment says.
 */
async function waylandSocket(env: Env): Promise<string | null> {
  let shown = "";
  try {
    const proc = Bun.spawn(["systemctl", "--user", "show-environment"], { env, stdout: "pipe", stderr: "ignore", timeout: 5000 });
    shown = await new Response(proc.stdout).text();
  } catch {}
  const name = /^WAYLAND_DISPLAY=(.+)$/m.exec(shown)?.[1] ?? env.WAYLAND_DISPLAY;
  if (!name) return null;
  if (isAbsolute(name)) return name;
  return env.XDG_RUNTIME_DIR ? join(env.XDG_RUNTIME_DIR, name) : null;
}

/**
 * Follows one compositor until its connection ends: at the desk at first, away after `idleMs`
 * without input. Reports nothing when it can't tell. Returns the disconnect; `closed` runs once,
 * and says whether anything was reported.
 */
export function followIdle(socketPath: string, idleMs: number, report: (p: Presence) => void, closed: (told: boolean) => void): () => void {
  const socket = createConnection(socketPath);
  let pending: Buffer = Buffer.alloc(0);
  let seat: number | null = null;
  let notifier: number | null = null;
  let told = false;

  const event = (object: number, opcode: number, args: Buffer) => {
    if (object === REGISTRY && opcode === 0) {
      // Name, string (its length, then the padded bytes), version.
      if (args.length < 8 || args.length < 12 + Math.ceil(args.readUInt32LE(4) / 4) * 4) return void socket.destroy();
      const length = args.readUInt32LE(4);
      const iface = args.toString("utf8", 8, 8 + length - 1);
      const name = args.readUInt32LE(0);
      if (iface === "wl_seat") seat ??= name;
      // Version 1 heeds idle inhibitors: a playing video would keep someone at the desk who left.
      else if (iface === "ext_idle_notifier_v1" && args.readUInt32LE(args.length - 4) >= 2) notifier = name;
    } else if (object === LISTED) {
      if (seat === null || notifier === null) return void socket.destroy();
      socket.write(Buffer.concat([
        message(REGISTRY, 0, u32(seat), text("wl_seat"), u32(1), u32(SEAT)),
        message(REGISTRY, 0, u32(notifier), text("ext_idle_notifier_v1"), u32(2), u32(NOTIFIER)),
        // get_input_idle_notification: input alone counts.
        message(NOTIFIER, 2, u32(IDLE), u32(idleMs), u32(SEAT)),
      ]));
      told = true;
      report({ atDesk: true });
    } else if (object === IDLE) report(opcode === 1 ? { atDesk: true } : { atDesk: false, since: Date.now() - idleMs });
    else if (object === DISPLAY && opcode === 0) socket.destroy(); // a protocol error
  };

  // wl_display.get_registry, then wl_display.sync: its answer comes once every global is listed.
  socket.on("connect", () => socket.write(Buffer.concat([message(DISPLAY, 1, u32(REGISTRY)), message(DISPLAY, 0, u32(LISTED))])));
  socket.on("data", (chunk: Buffer) => {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    while (pending.length >= 8 && !socket.destroyed) {
      const word = pending.readUInt32LE(4);
      const size = word >>> 16;
      if (size < 8) return void socket.destroy();
      if (pending.length < size) return;
      const args = pending.subarray(8, size);
      const object = pending.readUInt32LE(0);
      pending = pending.subarray(size);
      event(object, word & 0xffff, args);
    }
  });
  socket.on("error", () => {}); // "close" follows
  socket.on("close", () => closed(told));
  return () => void socket.destroy();
}

/**
 * Reads the time since the last keyboard or mouse input (ms) from macOS or Windows; the read gives
 * null when the system doesn't say. Null on other systems. Throws when the system library doesn't load.
 */
export function idleReader(platform: NodeJS.Platform = process.platform): (() => number | null) | null {
  if (platform === "darwin") {
    const { symbols } = dlopen("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices", {
      CGEventSourceSecondsSinceLastEventType: { args: ["i32", "u32"], returns: "f64" },
    });
    // kCGEventSourceStateCombinedSessionState, kCGAnyInputEventType: as Chromium asks; needs no permission.
    return () => symbols.CGEventSourceSecondsSinceLastEventType(0, 0xffffffff) * 1000;
  }
  if (platform === "win32") {
    const user32 = dlopen("user32.dll", { GetLastInputInfo: { args: ["ptr"], returns: "i32" } });
    const kernel32 = dlopen("kernel32.dll", { GetTickCount: { args: [], returns: "u32" } });
    // LASTINPUTINFO: its own size, then the tick of the last input.
    const info = new Uint32Array([8, 0]);
    return () => {
      if (!user32.symbols.GetLastInputInfo(info)) return null;
      // Both ticks wrap after 49.7 days. The input's can be slightly ahead, which would read as just under a full turn.
      const idle = (kernel32.symbols.GetTickCount() - info[1]) >>> 0;
      return idle > 2 ** 32 - 60_000 ? 0 : idle;
    };
  }
  return null;
}

/**
 * Follows `idle` as `followIdle` follows a compositor, reporting every read. At the desk it is read
 * again only when the user could first count as away; away, every `RETURN_POLL_MS`. Unknown (null)
 * ends it when there is a `closed` to call, else counts as away. Returns the stop.
 */
export function pollIdle(idle: () => number | null | Promise<number | null>, idleMs: number, report: (p: Presence) => void, closed?: (told: boolean) => void): () => void {
  let told = false;
  let stopped = false;
  let timer: Timer | undefined;
  const take = (ms: number | null) => {
    if (stopped) return;
    if (ms === null && closed) return closed(told);
    told = true;
    const atDesk = ms !== null && ms < idleMs;
    // Set first: the report may stop this.
    timer = setTimeout(check, atDesk ? Math.ceil(idleMs - ms) : RETURN_POLL_MS);
    report(atDesk ? { atDesk } : { atDesk, since: Date.now() - (ms ?? 0) });
  };
  const check = () => {
    const read = idle();
    if (read instanceof Promise) void read.then(take);
    else take(read);
  };
  check();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

/** GNOME's time since the last input (ms), on Wayland and X11: its compositor has no `ext_idle_notifier_v1`. Null elsewhere. */
async function gnomeIdle(env: Env): Promise<number | null> {
  try {
    const argv = ["busctl", "--user", "--auto-start=no", "call", "org.gnome.Mutter.IdleMonitor", "/org/gnome/Mutter/IdleMonitor/Core", "org.gnome.Mutter.IdleMonitor", "GetIdletime"];
    const proc = Bun.spawn(argv, { env, stdout: "pipe", stderr: "ignore", timeout: 5000 });
    const ms = /^t (\d+)$/m.exec(await new Response(proc.stdout).text())?.[1];
    return ms === undefined ? null : Number(ms);
  } catch {
    return null;
  }
}

/**
 * Reports where the user is once that is known, then each time they come to the desktop or leave it
 * (`idleMs` without input, or the desktop session ended). A desktop that can't tell, such as X11
 * without GNOME, counts as left. One that stops answering gets `graceMs` to come back, as a
 * restarting compositor does.
 */
export function watchDesk(env: Env, idleMs: number, report: (p: Presence) => void, graceMs = RETURN_POLL_MS): () => void {
  let stopped = false;
  let atDesk: boolean | undefined;
  const tell = (p: Presence) => {
    if (stopped || p.atDesk === atDesk) return;
    atDesk = p.atDesk;
    report(p);
  };
  if (process.platform !== "linux") {
    try {
      const idle = idleReader();
      if (idle) return pollIdle(idle, idleMs, tell);
    } catch (error) {
      console.error("presence: can't read the desktop's idle time, notifications go at once", error);
    }
    tell({ atDesk: false, since: 0 });
    return () => {};
  }
  let retry: Timer | undefined;
  let disconnect: (() => void) | undefined;
  /** When the desktop last stopped answering: whoever was there may have used it until then. */
  let lostAt = 0;
  const closed = (told: boolean) => {
    if (stopped) return;
    if (told) lostAt = Date.now();
    else tell({ atDesk: false, since: lostAt });
    retry = setTimeout(connect, told ? graceMs : RETRY_MS);
  };
  async function connect() {
    const path = await waylandSocket(env);
    if (stopped) return;
    if (path) disconnect = followIdle(path, idleMs, tell, (told) => (told ? closed(told) : gnome()));
    else gnome();
  }
  /** A desktop that isn't GNOME ends this at the first read. */
  function gnome() {
    if (!stopped) disconnect = pollIdle(() => gnomeIdle(env), idleMs, tell, closed);
  }
  void connect();
  return () => {
    stopped = true;
    clearTimeout(retry);
    disconnect?.();
  };
}
