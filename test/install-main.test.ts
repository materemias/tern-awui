import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type MainDeps, main } from "../install";

// The fake tailscale, tern, omp and systemctl are shell scripts, which Windows cannot run from PATH.
const POSIX = process.platform !== "win32";

const STATUS = JSON.stringify({ Self: { DNSName: "box.tail1234.ts.net.", UserID: 7 }, User: { "7": { LoginName: "ann@example.com" } } });

let dir: string, home: string, bin: string, calls: string, repo: string, ompDir: string, configDir: string, out: string[];

/** A fake tool that appends `name argv...` to the calls file; `tailscale status --json` prints `$TS_STATUS`. */
function fake(name: string, body = "") {
  const file = path.join(bin, name);
  writeFileSync(file, `#!/bin/sh\necho "${name} $*" >> "${calls}"\n${body}\nexit 0\n`);
  chmodSync(file, 0o755);
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "install-main-"));
  home = path.join(dir, "home");
  bin = path.join(dir, "bin");
  repo = path.join(dir, "repo");
  ompDir = path.join(dir, "omp");
  configDir = path.join(dir, "config");
  calls = path.join(dir, "calls");
  for (const d of [home, bin, repo]) mkdirSync(d);
  writeFileSync(calls, "");
  fake("tailscale", `[ "$1" = status ] && printf '%s' "$TS_STATUS"; [ "$1" = status ] && exit "\${TS_EXIT:-0}"`);
  for (const t of ["tern", "omp", "systemctl", "launchctl", "bun"]) fake(t);
  out = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function deps(argv: string[], env: Record<string, string> = {}, platform = "linux"): MainDeps {
  return {
    argv,
    env: { PATH: bin, TS_STATUS: STATUS, TERN_AWUI_OMP_DIR: ompDir, TERN_AWUI_CONFIG: configDir, ...env },
    platform,
    home,
    repo,
    bun: path.join(bin, "bun"),
    uid: 1000,
    log: (l) => out.push(l),
  };
}
const recorded = () => readFileSync(calls, "utf8").trim().split("\n").filter(Boolean);
const unit = () => path.join(home, ".config", "systemd", "user", "tern-awui.service");
const extension = () => path.join(ompDir, "extensions", "tern-mobile.ts");

describe.skipIf(!POSIX)("main: linux", () => {
  test("--dry-run prints every action and changes nothing", () => {
    main(deps(["--dry-run"]));
    // Only the read-only status probe ran.
    expect(recorded()).toEqual(["tailscale status --json"]);
    expect(existsSync(path.join(home, ".config"))).toBe(false);
    expect(existsSync(ompDir)).toBe(false);
    const actions = out.filter((l) => l.startsWith("[dry-run] "));
    expect(actions).toHaveLength(12);
    expect(actions.join("\n")).toContain(unit());
    expect(actions.join("\n")).toContain(extension());
    expect(actions.at(-1)).toContain("serve --bg --https=4380 http://127.0.0.1:4380");
    expect(out.at(-1)).toBe("\nwould serve: https://box.tail1234.ts.net:4380/");
  });

  test("a real run writes the unit and symlink, calls the tools in order and prints the plain app URL", () => {
    main(deps([], { TERN_AWUI_NOTES_DIR: "/notes" }));
    const u = readFileSync(unit(), "utf8");
    expect(u).toContain("TERN_AWUI_ALLOW=ann@example.com");
    expect(u).toContain("TERN_AWUI_HOSTS=box.tail1234.ts.net\"");
    expect(u).toContain("TERN_AWUI_PORT=4380");
    expect(u).toContain("TERN_AWUI_NOTES_DIR=/notes");
    expect(u).toContain(`TERN_AWUI_OMP_DIR=${ompDir}`);
    expect(lstatSync(extension()).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(path.join(home, ".config", "tern-awui", "bridge.json"), "utf8"))).toEqual({
      endpoint: "ws://127.0.0.1:4380/bridge",
      tokenFile: path.join(configDir, "bridge-token"),
    });
    expect(readlinkSync(extension())).toBe(path.join(repo, "omp-extension", "tern-mobile.ts"));
    expect(recorded()).toEqual([
      "tailscale status --json",
      "bun build.ts",
      `tern plugin link ${path.join(repo, "tern-plugin")}`,
      "systemctl --user disable --now tern-mobile.service",
      "systemctl --user daemon-reload",
      "systemctl --user enable tern-awui.service",
      "systemctl --user restart tern-awui.service",
      "tailscale serve --bg --https=4380 http://127.0.0.1:4380",
    ]);
    expect(out.at(-1)).toBe("\nOpen this on the phone (signed in to Tailscale as an allowed login): https://box.tail1234.ts.net:4380/");
  });

  test("--uninstall reverses the install without needing tern, omp or tailscale status", () => {
    main(deps([]));
    writeFileSync(calls, "");
    rmSync(path.join(bin, "tern"));
    rmSync(path.join(bin, "omp"));
    main(deps(["--uninstall"]));
    expect(existsSync(unit())).toBe(false);
    expect(() => lstatSync(extension())).toThrow();
    expect(recorded()).toEqual([
      "systemctl --user disable --now tern-awui.service",
      "systemctl --user disable --now tern-mobile.service",
      "systemctl --user daemon-reload",
      "tailscale serve --https=4380 off",
    ]);
    expect(out.at(-1)).toBe("\ntern-awui uninstalled (config and tokens kept)");
  });

  test("--uninstall still removes the service after tailscale was removed", () => {
    main(deps([]));
    rmSync(path.join(bin, "tailscale"));
    main(deps(["--uninstall"]));
    expect(existsSync(unit())).toBe(false);
    expect(() => lstatSync(extension())).toThrow();
    expect(existsSync(path.join(home, ".config", "tern-awui", "bridge.json"))).toBe(false);
    expect(out.some((line) => line.includes("warning:"))).toBe(true);
  });

  test("uninstall preserves discovery belonging to another configuration", () => {
    main(deps([]));
    const discovery = path.join(home, ".config", "tern-awui", "bridge.json");
    const other = '{"endpoint":"ws://127.0.0.1:5999/bridge","tokenFile":"/another/config/bridge-token"}\n';
    writeFileSync(discovery, other);
    main(deps(["--uninstall"]));
    expect(readFileSync(discovery, "utf8")).toBe(other);
  });

  test("uninstall without a port turns off the installed one and removes its discovery", () => {
    main(deps(["--port", "5123"]));
    writeFileSync(calls, "");
    main(deps(["--uninstall"]));
    expect(recorded().at(-1)).toBe("tailscale serve --https=5123 off");
    expect(existsSync(path.join(home, ".config", "tern-awui", "bridge.json"))).toBe(false);
  });

  test("reinstalling on a new port unpublishes the old one (shown in a dry run too)", () => {
    main(deps([]));
    main(deps(["--dry-run", "--port", "5123"]));
    expect(out.filter((l) => l.startsWith("[dry-run] ")).join("\n")).toContain("serve --https=4380 off");
    writeFileSync(calls, "");
    main(deps(["--port", "5123"]));
    expect(recorded().slice(-2)).toEqual(["tailscale serve --https=4380 off", "tailscale serve --bg --https=5123 http://127.0.0.1:5123"]);
  });

  test("a relative TERN_AWUI_PROJECTS path resolves against the installer's cwd; a bare command stays", () => {
    main(deps(["--dry-run"], { TERN_AWUI_PROJECTS: "bin/projects" }));
    expect(out.join("\n")).toContain(`TERN_AWUI_PROJECTS=${path.resolve("bin/projects")}`);
    out = [];
    main(deps(["--dry-run"], { TERN_AWUI_PROJECTS: "list-projects" }));
    expect(out.join("\n")).toContain("TERN_AWUI_PROJECTS=list-projects");
  });

  test("uninstall keeps an extension link to another checkout", () => {
    main(deps([]));
    const other = path.join(dir, "other-checkout", "omp-extension", "tern-mobile.ts");
    mkdirSync(path.dirname(other), { recursive: true });
    writeFileSync(other, "// the other checkout's extension\n");
    rmSync(extension());
    symlinkSync(other, extension());
    main(deps(["--uninstall"]));
    expect(readlinkSync(extension())).toBe(other);
    expect(out).toContain(`kept ${extension()}: it links to another checkout`);
  });

  test("--uninstall --dry-run removes nothing", () => {
    main(deps([]));
    writeFileSync(calls, "");
    main(deps(["--uninstall", "--dry-run"]));
    expect(existsSync(unit())).toBe(true);
    expect(recorded()).toEqual([]);
    expect(out.at(-1)).toBe("\nwould uninstall tern-awui");
  });

  test("--port flows into the unit, tailscale serve and the URL", () => {
    main(deps(["--port", "5123"], { TERN_AWUI_PORT: "6000" }));
    expect(readFileSync(unit(), "utf8")).toContain("TERN_AWUI_PORT=5123");
    expect(recorded()).toContain("tailscale serve --bg --https=5123 http://127.0.0.1:5123");
    expect(JSON.parse(readFileSync(path.join(home, ".config", "tern-awui", "bridge.json"), "utf8"))).toEqual({
      endpoint: "ws://127.0.0.1:5123/bridge",
      tokenFile: path.join(configDir, "bridge-token"),
    });
    expect(out.at(-1)).toEndWith(": https://box.tail1234.ts.net:5123/");
    writeFileSync(calls, "");
    main(deps(["--uninstall", "--port=5123"]));
    expect(recorded()).toContain("tailscale serve --https=5123 off");
  });

  test("TERN_AWUI_PORT is used without --port, and rejected when not a port", () => {
    main(deps(["--dry-run"], { TERN_AWUI_PORT: "4999" }));
    expect(out.at(-1)).toEndWith(":4999/");
    expect(() => main(deps(["--dry-run"], { TERN_AWUI_PORT: "99999" }))).toThrow("TERN_AWUI_PORT: not a port: 99999");
  });

  test("TERN_AWUI_ALLOW overrides the tailscale login, trimmed and split", () => {
    main(deps([], { TERN_AWUI_ALLOW: " bob@example.com , ,carl@example.com" }));
    expect(readFileSync(unit(), "utf8")).toContain("TERN_AWUI_ALLOW=bob@example.com,carl@example.com");
  });

  test("relative configured paths keep their installer working-directory meaning in the service", () => {
    const notes = path.join(dir, "notes");
    main(deps([], {
      TERN_AWUI_CONFIG: path.relative(process.cwd(), configDir),
      TERN_AWUI_OMP_DIR: path.relative(process.cwd(), ompDir),
      TERN_AWUI_NOTES_DIR: path.relative(process.cwd(), notes),
    }));
    const u = readFileSync(unit(), "utf8");
    expect(u).toContain(`TERN_AWUI_CONFIG=${configDir}`);
    expect(u).toContain(`TERN_AWUI_OMP_DIR=${ompDir}`);
    expect(u).toContain(`TERN_AWUI_NOTES_DIR=${notes}`);
    expect(readlinkSync(extension())).toBe(path.join(repo, "omp-extension", "tern-mobile.ts"));
    expect(JSON.parse(readFileSync(path.join(home, ".config", "tern-awui", "bridge.json"), "utf8")).tokenFile).toBe(path.join(configDir, "bridge-token"));
  });

  test("defaults ompDir and configDir under HOME when the env leaves them unset", () => {
    const d = deps(["--dry-run"]);
    delete d.env.TERN_AWUI_OMP_DIR;
    delete d.env.TERN_AWUI_CONFIG;
    main(d);
    expect(out.join("\n")).toContain(path.join(home, ".omp", "agent", "extensions", "tern-mobile.ts"));
    expect(out.join("\n")).not.toContain("TERN_AWUI_CONFIG");
  });

  test("a re-run keeps the current install's port and settings; the environment still overrides them", () => {
    main(deps(["--port", "5123"], { TERN_AWUI_ALLOW: "bob@example.com", TERN_AWUI_HOSTS: "extra.example", TERN_AWUI_NOTES_DIR: "/notes" }));
    out = [];
    writeFileSync(calls, "");
    // The machine was renamed since: its old tailnet name goes, the given host stays.
    const renamed = JSON.stringify({ Self: { DNSName: "new.tail1234.ts.net.", UserID: 7 }, User: { "7": { LoginName: "ann@example.com" } } });
    main(deps([], { TS_STATUS: renamed }));
    const u = readFileSync(unit(), "utf8");
    expect(u).toContain("TERN_AWUI_PORT=5123");
    expect(u).toContain("TERN_AWUI_ALLOW=bob@example.com");
    expect(u).toContain('TERN_AWUI_HOSTS=new.tail1234.ts.net,extra.example"');
    expect(u).toContain("TERN_AWUI_NOTES_DIR=/notes");
    expect(recorded().at(-1)).toBe("tailscale serve --bg --https=5123 http://127.0.0.1:5123");
    expect(recorded()).not.toContain("tailscale serve --https=5123 off");
    expect(out[0]).toContain("TERN_AWUI_PORT=5123 TERN_AWUI_ALLOW=bob@example.com TERN_AWUI_HOSTS=extra.example TERN_AWUI_NOTES_DIR=/notes");
    main(deps([], { TERN_AWUI_ALLOW: "carl@example.com" }));
    expect(readFileSync(unit(), "utf8")).toContain("TERN_AWUI_ALLOW=carl@example.com");
  });

  test("a re-run of a default install keeps nothing and says nothing about it", () => {
    main(deps([]));
    out = [];
    main(deps([]));
    expect(out.some((l) => l.includes("Keeping"))).toBe(false);
    expect(readFileSync(unit(), "utf8")).toContain("TERN_AWUI_ALLOW=ann@example.com");
  });

  test("a variable set empty puts a kept setting back to its default", () => {
    main(deps(["--port", "5123"], { TERN_AWUI_HOSTS: "extra.example", TERN_AWUI_NOTES_DIR: "/notes" }));
    main(deps([], { TERN_AWUI_PORT: "", TERN_AWUI_HOSTS: "", TERN_AWUI_NOTES_DIR: "" }));
    const u = readFileSync(unit(), "utf8");
    expect(u).toContain("TERN_AWUI_PORT=4380");
    expect(recorded()).toContain("tailscale serve --https=5123 off");
    expect(u).toContain('TERN_AWUI_HOSTS=box.tail1234.ts.net"');
    expect(u).not.toContain("TERN_AWUI_NOTES_DIR");
  });

  test("allowed logins taken from Tailscale follow a new login; given ones stay", () => {
    const login = (name: string) => JSON.stringify({ Self: { DNSName: "box.tail1234.ts.net.", UserID: 7 }, User: { "7": { LoginName: name } } });
    main(deps([]));
    main(deps([], { TS_STATUS: login("new@example.com") }));
    expect(readFileSync(unit(), "utf8")).toContain("TERN_AWUI_ALLOW=new@example.com");
    main(deps([], { TERN_AWUI_ALLOW: "bob@example.com" }));
    main(deps([], { TS_STATUS: login("other@example.com") }));
    const u = readFileSync(unit(), "utf8");
    expect(u).toContain("TERN_AWUI_ALLOW=bob@example.com");
    expect(u).not.toContain("TERN_AWUI_ALLOW_FROM_LOGIN");
  });

  test("moves an install's ~/.config/tern-mobile to ~/.config/tern-awui first, keeping its port (a dry run only says so)", () => {
    const legacy = path.join(home, ".config", "tern-mobile");
    const current = path.join(home, ".config", "tern-awui");
    mkdirSync(legacy, { recursive: true });
    writeFileSync(path.join(legacy, "bridge-token"), "token");
    writeFileSync(path.join(legacy, "bridge.json"), JSON.stringify({ endpoint: "ws://127.0.0.1:5123/bridge", tokenFile: path.join(legacy, "bridge-token") }));
    const defaults = (argv: string[]) => {
      const d = deps(argv);
      delete d.env.TERN_AWUI_CONFIG;
      return d;
    };
    main(defaults(["--dry-run"]));
    expect(lstatSync(legacy).isDirectory()).toBe(true);
    expect(existsSync(current)).toBe(false);
    expect(out).toContain(`[dry-run] move ${legacy} to ${current}, linking the old path to it`);
    expect(out.at(-1)).toEndWith(":5123/");

    out = [];
    main(defaults([]));
    expect(lstatSync(legacy).isSymbolicLink()).toBe(true);
    expect(readFileSync(path.join(current, "bridge-token"), "utf8")).toBe("token");
    expect(JSON.parse(readFileSync(path.join(current, "bridge.json"), "utf8"))).toEqual({
      endpoint: "ws://127.0.0.1:5123/bridge",
      tokenFile: path.join(current, "bridge-token"),
    });
    expect(readlinkSync(path.join(current, "tern-awui"))).toBe(path.join(bin, "bun"));
    expect(readFileSync(unit(), "utf8")).toContain(`ExecStart="${path.join(current, "tern-awui")}"`);
    expect(recorded().at(-1)).toBe("tailscale serve --bg --https=5123 http://127.0.0.1:5123");

    main(defaults([]));
    expect(lstatSync(legacy).isSymbolicLink()).toBe(true);
    expect(out.filter((l) => l.includes("moved"))).toHaveLength(1);
  });

  test("a dry run with both folders prints the conflict and reads discovery from the new folder", () => {
    const legacy = path.join(home, ".config", "tern-mobile");
    const current = path.join(home, ".config", "tern-awui");
    mkdirSync(legacy, { recursive: true });
    mkdirSync(current);
    writeFileSync(path.join(current, "bridge.json"), JSON.stringify({ endpoint: "ws://127.0.0.1:5124/bridge", tokenFile: path.join(current, "bridge-token") }));
    const d = deps(["--dry-run"]);
    delete d.env.TERN_AWUI_CONFIG;
    main(d);
    expect(out.some((l) => l.includes(`both ${legacy} and ${current} exist`))).toBe(true);
    expect(out.at(-1)).toEndWith(":5124/");
  });

  test("a failed move leaves the install in the legacy folder, still on its port", () => {
    const legacy = path.join(home, ".config", "tern-mobile");
    mkdirSync(legacy, { recursive: true });
    mkdirSync(path.join(home, ".config", "systemd", "user"), { recursive: true });
    writeFileSync(path.join(legacy, "bridge.json"), JSON.stringify({ endpoint: "ws://127.0.0.1:5123/bridge", tokenFile: path.join(legacy, "bridge-token") }));
    const d = deps([]);
    delete d.env.TERN_AWUI_CONFIG;
    chmodSync(path.join(home, ".config"), 0o500);
    try {
      main(d);
    } finally {
      chmodSync(path.join(home, ".config"), 0o700);
    }
    expect(out.some((l) => l.includes(`could not move ${legacy}`))).toBe(true);
    expect(existsSync(path.join(home, ".config", "tern-awui"))).toBe(false);
    expect(JSON.parse(readFileSync(path.join(legacy, "bridge.json"), "utf8")).endpoint).toBe("ws://127.0.0.1:5123/bridge");
    expect(readFileSync(unit(), "utf8")).toContain(`ExecStart="${path.join(legacy, "tern-awui")}"`);
  });

  test("with $TERN_AWUI_CONFIG, an uninstall still finds the port published in the legacy folder", () => {
    const legacy = path.join(home, ".config", "tern-mobile");
    mkdirSync(path.join(home, ".config", "tern-awui"), { recursive: true });
    mkdirSync(legacy);
    writeFileSync(path.join(legacy, "bridge.json"), JSON.stringify({ endpoint: "ws://127.0.0.1:5125/bridge", tokenFile: path.join(legacy, "bridge-token") }));
    main(deps(["--uninstall"]));
    expect(recorded()).toContain("tailscale serve --https=5125 off");
  });

  test("an uninstall right after the server moved the folder removes the bridge.json it moved", () => {
    const legacy = path.join(home, ".config", "tern-mobile");
    const current = path.join(home, ".config", "tern-awui");
    mkdirSync(legacy, { recursive: true });
    writeFileSync(path.join(legacy, "bridge.json"), `${JSON.stringify({ endpoint: "ws://127.0.0.1:5126/bridge", tokenFile: path.join(legacy, "bridge-token") })}\n`);
    const d = deps(["--uninstall"]);
    delete d.env.TERN_AWUI_CONFIG;
    main(d);
    expect(lstatSync(legacy).isSymbolicLink()).toBe(true);
    expect(existsSync(path.join(current, "bridge.json"))).toBe(false);
    expect(recorded()).toContain("tailscale serve --https=5126 off");
  });
});

describe.skipIf(!POSIX)("main: errors", () => {
  for (const tool of ["tailscale", "tern", "omp"]) {
    test(`missing ${tool} is a clear error and nothing is written`, () => {
      rmSync(path.join(bin, tool));
      expect(() => main(deps([]))).toThrow(`${tool} not found on PATH`);
      expect(existsSync(path.join(home, ".config"))).toBe(false);
    });
  }

  test("tailscale status failure is reported", () => {
    expect(() => main(deps([], { TS_EXIT: "3" }))).toThrow("tailscale status failed");
  });

  test("no login and no TERN_AWUI_ALLOW refuses to install an open server", () => {
    expect(() => main(deps([], { TS_STATUS: JSON.stringify({ Self: { DNSName: "box.ts.net." } }) }))).toThrow("no allowed login");
    expect(existsSync(unit())).toBe(false);
  });

  test("a failing systemctl stops the run before tailscale serve", () => {
    fake("systemctl", "exit 1");
    expect(() => main(deps([]))).toThrow("systemctl --user daemon-reload exited with 1");
    expect(recorded().some((l) => l.startsWith("tailscale serve"))).toBe(false);
  });

  test("unsupported platform and unknown arguments", () => {
    expect(() => main(deps([], {}, "freebsd"))).toThrow("unsupported platform: freebsd");
    expect(() => main(deps(["--force"]))).toThrow("unknown argument: --force");
  });

  test("CLI prints the error and exits 1", () => {
    const r = Bun.spawnSync([process.execPath, path.join(import.meta.dir, "..", "install.ts"), "--bogus"], {
      env: { PATH: bin, HOME: home },
      stderr: "pipe",
    });
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain("install.ts: unknown argument: --bogus");
  });
});

describe.skipIf(!POSIX)("main: other platforms at plan level (dry run)", () => {
  test("darwin plans a LaunchAgent for the user's uid", () => {
    main(deps(["--dry-run"], {}, "darwin"));
    const text = out.join("\n");
    expect(text).toContain(path.join(home, "Library", "LaunchAgents", "dev.tern-awui.plist"));
    expect(text).toContain("launchctl bootstrap gui/1000");
    expect(recorded()).toEqual(["tailscale status --json"]);
  });

  test("darwin falls back to the Tailscale app bundle when tailscale is not on PATH", () => {
    rmSync(path.join(bin, "tailscale"));
    main(deps(["--uninstall", "--dry-run"], {}, "darwin"));
    expect(out.join("\n")).toContain("/Applications/Tailscale.app/Contents/MacOS/Tailscale serve --https=4380 off");
  });

  test("win32 names the scheduled task's user from USERDOMAIN\\USERNAME", () => {
    main(deps(["--dry-run"], { USERDOMAIN: "CORP", USERNAME: "ann" }, "win32"));
    expect(out.some((l) => l.includes("schtasks /Create"))).toBe(true);
    expect(existsSync(configDir)).toBe(false);
  });
});
