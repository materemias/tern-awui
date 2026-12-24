import { afterEach, describe, expect, jest, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { followIdle, idleReader, pollIdle, watchDesk, type Presence } from "./presence";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const fn of cleanups.splice(0)) fn(); });

const words = (...n: number[]) => Buffer.from(new Uint32Array(n).buffer);
const event = (object: number, opcode: number, args: Buffer = Buffer.alloc(0)) => Buffer.concat([words(object, ((8 + args.length) << 16) | opcode), args]);
const global = (name: number, iface: string, version: number) => {
  const s = Buffer.alloc(Math.ceil((iface.length + 1) / 4) * 4);
  s.write(iface);
  return event(2, 0, Buffer.concat([words(name, iface.length + 1), s, words(version)]));
};

/** A compositor listing `globals`; `requests` holds each request as [object, opcode, args]. */
async function compositor(globals: Buffer[]) {
  const dir = mkdtempSync(join(tmpdir(), "presence-"));
  const path = join(dir, "wayland");
  const requests: [number, number, Buffer][] = [];
  const connected = Promise.withResolvers<Socket>();
  const asked = Promise.withResolvers<void>();
  const server: Server = createServer((socket) => {
    connected.resolve(socket);
    let pending = Buffer.alloc(0);
    socket.on("error", () => {});
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 8 && pending.length >= pending.readUInt32LE(4) >>> 16) {
        const word = pending.readUInt32LE(4);
        const request: [number, number, Buffer] = [pending.readUInt32LE(0), word & 0xffff, pending.subarray(8, word >>> 16)];
        pending = pending.subarray(word >>> 16);
        requests.push(request);
        if (request[0] === 1 && request[1] === 0) socket.write(Buffer.concat([...globals, event(3, 0, words(0))]));
        if (request[0] === 5) asked.resolve();
      }
    });
  });
  const listening = Promise.withResolvers<void>();
  server.listen(path, listening.resolve);
  await listening.promise;
  cleanups.push(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });
  return { path, requests, socket: connected.promise, asked: asked.promise };
}

/** Follows the compositor; `next` waits for the report after those already taken. */
function follow(path: string) {
  const reports: Presence[] = [];
  let wake = () => {};
  const closed = Promise.withResolvers<void>();
  cleanups.push(followIdle(path, 120_000, (p) => { reports.push(p); wake(); }, closed.resolve));
  const next = async () => {
    while (!reports.length) {
      const reported = Promise.withResolvers<void>();
      wake = reported.resolve;
      await reported.promise;
    }
    return reports.shift()!;
  };
  return { reports, next, closed: closed.promise };
}

// Windows has no Unix sockets at file paths, and no Wayland.
const linux = test.skipIf(process.platform === "win32");

describe("pollIdle", () => {
  /** A desktop whose last input was at `input`; null while the system doesn't say. */
  const desktop = (start: number) => {
    jest.useFakeTimers({ now: start });
    cleanups.push(() => jest.useRealTimers());
    const d = { input: start as number | null, reads: 0, reports: [] as Presence[] };
    cleanups.push(pollIdle(() => { d.reads++; return d.input === null ? null : Date.now() - d.input; }, 120_000, (p) => d.reports.push(p)));
    return d;
  };

  test("away exactly after the idle time, back within seconds, few reads while at the desk", () => {
    const start = 1_800_000_000_000;
    const d = desktop(start);
    expect(d.reports).toEqual([{ atDesk: true }]);
    // Input a minute in moves the deadline by that minute.
    jest.advanceTimersByTime(60_000);
    d.input = Date.now();
    jest.advanceTimersByTime(119_999);
    expect(d.reports).toHaveLength(1);
    jest.advanceTimersByTime(1);
    expect(d.reports.slice(1)).toEqual([{ atDesk: false, since: start + 60_000 }]);
    expect(d.reads).toBe(3);
    d.input = Date.now();
    jest.advanceTimersByTime(5000);
    expect(d.reports.slice(2)).toEqual([{ atDesk: true }]);
  });

  test("a system that stops answering counts as away", () => {
    const d = desktop(1_800_000_000_000);
    d.input = null;
    jest.advanceTimersByTime(120_000);
    expect(d.reports.map((p) => p.atDesk)).toEqual([true, false]);
  });
});

// macOS and Windows never ask GNOME.
test.skipIf(process.platform !== "linux")("GNOME, whose compositor has no idle notifications, is asked over D-Bus until it goes away", async () => {
  const c = await compositor([global(1, "wl_seat", 9)]);
  const bin = dirname(c.path);
  // busctl prints a method's uint64 answer as "t <value>", and nothing without the service.
  writeFileSync(join(bin, "busctl"), '#!/bin/sh\n[ "$7" = GetIdletime ] && exec /bin/cat "$0.out"\n', { mode: 0o755 });
  writeFileSync(join(bin, "busctl.out"), "t 40\n");
  const here = Promise.withResolvers<Presence>();
  const gone = Promise.withResolvers<Presence>();
  cleanups.push(watchDesk({ PATH: bin, WAYLAND_DISPLAY: c.path }, 300, (p) => (p.atDesk ? here : gone).resolve(p)));
  expect(await here.promise).toEqual({ atDesk: true });
  writeFileSync(join(bin, "busctl.out"), "");
  expect((await gone.promise).atDesk).toBe(false);
});

// Runs on CI's macOS and Windows machines: the real system call.
test.skipIf(process.platform !== "darwin" && process.platform !== "win32")("the system says how long ago the last input was", () => {
  const idle = idleReader()!();
  expect(idle).toBeNumber();
  expect(idle).toBeGreaterThanOrEqual(0);
});

linux("at the desk until the compositor reports idle, back on input, away when the session ends", async () => {
  const c = await compositor([global(7, "wl_output", 4), global(11, "wl_seat", 9), global(21, "ext_idle_notifier_v1", 2)]);
  const f = follow(c.path);
  expect(await f.next()).toEqual({ atDesk: true });
  await c.asked;
  // Input idleness, which a playing video doesn't hold off, on the listed seat.
  expect(c.requests.at(-1)).toEqual([5, 2, words(6, 120_000, 4)]);
  const socket = await c.socket;

  // The next event arrives cut in two.
  const resumed = event(6, 1);
  socket.write(Buffer.concat([event(6, 0), resumed.subarray(0, 5)]));
  const left = await f.next();
  if (left.atDesk) throw new Error("still at the desk");
  // They left when the input stopped, not when the timeout ran out.
  expect(Math.abs(Date.now() - 120_000 - left.since)).toBeLessThan(1000);

  socket.write(resumed.subarray(5));
  expect(await f.next()).toEqual({ atDesk: true });
  socket.destroy();
  expect((await f.next()).atDesk).toBe(false);
  await f.closed;
});

linux("a version 1 compositor gets the older request", async () => {
  const c = await compositor([global(1, "wl_seat", 9), global(2, "ext_idle_notifier_v1", 1)]);
  follow(c.path);
  await c.asked;
  expect(c.requests.at(-1)).toEqual([5, 1, words(6, 120_000, 4)]);
});

linux("a compositor without idle notifications, or none at all, never says at the desk", async () => {
  const c = await compositor([global(1, "wl_seat", 9)]);
  const without = follow(c.path);
  await without.closed;
  const missing = follow(`${c.path}-missing`);
  await missing.closed;
  expect([...without.reports, ...missing.reports]).toEqual([]);
});
