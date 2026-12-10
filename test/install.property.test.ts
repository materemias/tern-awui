import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fc from "fast-check";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type PlanInput, main, plan } from "../install";

/** A POSIX path segment with what systemd escapes: spaces, `%`, `$`, quotes, backslashes. */
const segment = fc.stringMatching(/^[\w .%$"'\\@é-]{1,8}$/).filter((s) => s !== "." && s !== "..");
const absPath = fc.array(segment, { minLength: 1, maxLength: 4 }).map((parts) => `/${parts.join("/")}`);

const linuxInput = fc
  .record({ home: absPath, repo: absPath, bunDir: absPath, configDir: absPath, port: fc.integer({ min: 1, max: 65535 }) })
  .map(
    ({ home, repo, bunDir, configDir, port }): PlanInput => ({
      platform: "linux",
      uninstall: false,
      home,
      repo,
      bun: `${bunDir}/bun`,
      tern: "/usr/bin/tern",
      omp: "/usr/bin/omp",
      tailscale: "/usr/bin/tailscale",
      ompDir: `${home}/.omp/agent`,
      configDir,
      port,
      allow: ["ann@example.com"],
      hosts: ["box.tail1234.ts.net"],
      extraEnv: {},
      uid: 1000,
      winUser: "",
    }),
  );

// db3d401: whatever the paths, the systemd unit starts the server under the name tern-awui (which no scheduler rule for bun matches), through a link to bun the install makes before the restart and the uninstall removes
test("the systemd unit runs bun through a link named tern-awui that the install makes and the uninstall removes", () => {
  fc.assert(
    fc.property(linuxInput, (input) => {
      const actions = plan(input);
      const unit = actions.find((a) => a.kind === "write" && a.path.endsWith("/tern-awui.service"));
      const quoted = unit?.kind === "write" ? /^ExecStart="((?:[^"\\]|\\.)*)" /m.exec(unit.content)?.[1] : undefined;
      expect(quoted).toBeDefined();
      // The program as systemd reads it: backslash escapes, then `%%` for `%`; `$` is literal in the executable.
      const program = quoted!.replace(/\\(.)/g, "$1").replaceAll("%%", "%");
      expect(path.posix.basename(program)).toBe("tern-awui");
      const link = actions.findIndex((a) => a.kind === "symlink" && a.path === program);
      expect(actions[link]).toEqual({ kind: "symlink", path: program, target: input.bun });
      const restart = actions.findIndex((a) => a.kind === "run" && a.argv.join(" ") === "systemctl --user restart tern-awui.service");
      expect(link).toBeLessThan(restart);
      expect(plan({ ...input, uninstall: true })).toContainEqual({ kind: "remove", path: program });
    }),
  );
});

// The fake tailscale, tern and omp are shell scripts, which Windows cannot run from PATH.
describe.skipIf(process.platform === "win32")("main: the port", () => {
  const STATUS = JSON.stringify({ Self: { DNSName: "box.tail1234.ts.net.", UserID: 7 }, User: { "7": { LoginName: "ann@example.com" } } });
  let dir: string, bin: string;
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "install-property-"));
    bin = path.join(dir, "bin");
    mkdirSync(bin);
    for (const [name, body] of [["tailscale", `[ "$1" = status ] && printf '%s' "$TS_STATUS"`], ["tern", ""], ["omp", ""]]) {
      writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\nexit 0\n`);
      chmodSync(path.join(bin, name), 0o755);
    }
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const port = fc.oneof({ weight: 1, arbitrary: fc.constant(4380) }, { weight: 3, arbitrary: fc.integer({ min: 1, max: 65535 }) });
  /** A re-run over an install that published `bridge` (bridge.json) and kept `unit` (its service file); mostly without --port. */
  const caseArb = fc.record({
    uninstall: fc.boolean(),
    flag: fc.oneof({ weight: 3, arbitrary: fc.constant(undefined) }, { weight: 1, arbitrary: port }),
    env: fc.oneof({ weight: 1, arbitrary: fc.constant(undefined) }, { weight: 2, arbitrary: fc.constant("") }, { weight: 1, arbitrary: port.map(String) }),
    bridge: fc.option(port, { nil: undefined }),
    unit: fc.option(port, { nil: undefined }),
  });

  // 3ae3eb6: TERN_AWUI_PORT set empty puts an install back on 4380, past the port the current install published; an uninstall still unpublishes that port
  test("the port is --port, else TERN_AWUI_PORT (set empty: 4380 on install), else the kept one, else the published one", () => {
    let run = 0;
    fc.assert(
      fc.property(caseArb, (c) => {
        const home = path.join(dir, `home${run++}`);
        const configDir = path.join(home, "config");
        if (c.bridge !== undefined) {
          const bridge = { endpoint: `ws://127.0.0.1:${c.bridge}/bridge`, tokenFile: path.join(configDir, "bridge-token") };
          mkdirSync(path.join(home, ".config", "tern-awui"), { recursive: true });
          writeFileSync(path.join(home, ".config", "tern-awui", "bridge.json"), JSON.stringify(bridge));
        }
        if (c.unit !== undefined) {
          mkdirSync(path.join(home, ".config", "systemd", "user"), { recursive: true });
          writeFileSync(path.join(home, ".config", "systemd", "user", "tern-awui.service"), `[Service]\nEnvironment="TERN_AWUI_PORT=${c.unit}"\n`);
        }
        const out: string[] = [];
        main({
          argv: ["--dry-run", ...(c.uninstall ? ["--uninstall"] : []), ...(c.flag === undefined ? [] : ["--port", String(c.flag)])],
          env: { PATH: bin, TS_STATUS: STATUS, TERN_AWUI_CONFIG: configDir, TERN_AWUI_OMP_DIR: path.join(home, "omp"), ...(c.env === undefined ? {} : { TERN_AWUI_PORT: c.env }) },
          platform: "linux",
          home,
          repo: path.join(dir, "repo"),
          bun: path.join(bin, "bun"),
          uid: 1000,
          log: (line) => out.push(line),
        });
        const served = out.flatMap((l) => /serve --bg --https=(\d+) /.exec(l)?.slice(1) ?? []).map(Number);
        const unpublished = out.flatMap((l) => /serve --https=(\d+) off/.exec(l)?.slice(1) ?? []).map(Number);
        const kept = c.env === undefined && c.unit !== 4380 ? c.unit : undefined;
        const expected = c.flag ?? (c.env ? Number(c.env) : undefined) ?? kept ?? (c.env === "" && !c.uninstall ? 4380 : (c.bridge ?? 4380));
        if (c.uninstall) {
          expect(served).toEqual([]);
          expect(unpublished).toEqual([expected]);
        } else {
          expect(served).toEqual([expected]);
          expect(unpublished).toEqual(c.bridge !== undefined && c.bridge !== expected ? [c.bridge] : []);
        }
      }),
      { numRuns: 100 },
    );
  });
});
