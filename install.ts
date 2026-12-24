// Installs tern-awui as a per-user service: `bun install.ts [--uninstall] [--port N] [--dry-run]`.
// Linux: systemd user unit, macOS: LaunchAgent, Windows: a scheduled task at logon. `plan` is pure (the
// list of file writes and commands for one platform); `execute` carries it out or, with --dry-run, prints it.
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { classifyInstall } from "./lib/extension-check";
import { configMigration, currentConfigDir, defaultConfigDir, legacyConfigDir, migrateConfigDir } from "./lib/paths";

export type Platform = "linux" | "darwin" | "win32";

export interface PlanInput {
  platform: Platform;
  uninstall: boolean;
  home: string;
  /** The checkout (this file's directory). */
  repo: string;
  /** Absolute path of the bun binary (`process.execPath`). */
  bun: string;
  /** Absolute paths of `tern` and `omp`; their folders go first on the service's PATH. Unused when uninstalling. */
  tern: string;
  omp: string;
  tailscale: string;
  /** `~/.omp/agent` unless TERN_AWUI_OMP_DIR. */
  ompDir: string;
  /** `~/.config/tern-awui` unless TERN_AWUI_CONFIG. */
  configDir: string;
  /** Where bridge.json goes: `~/.config/tern-awui` (the default), or the legacy folder while it could not be moved. */
  discoveryDir?: string;
  port: number;
  /** The port the current install published (from bridge.json), if any; a different one is unpublished. */
  installedPort?: number;
  /** Allowed Tailscale logins. Unused when uninstalling. */
  allow: string[];
  /** Host names the server answers to besides loopback: the tailnet name, then TERN_AWUI_HOSTS. Unused when uninstalling. */
  hosts: string[];
  /** Further TERN_AWUI_* settings baked into the service (see PASSTHROUGH_ENV). */
  extraEnv: Record<string, string>;
  /** macOS: the user's uid (launchctl domain `gui/<uid>`). */
  uid: number;
  /** Windows: `DOMAIN\user` the logon trigger and principal name. */
  winUser: string;
}

export type Action =
  /** Creates parent folders; replaces whatever is at `path` (a symlink included) with a real file. */
  | { kind: "write"; path: string; content: string; encoding?: "utf8" | "utf16le" }
  /** Replaces whatever is at `path` with a symlink to `target`. */
  | { kind: "symlink"; path: string; target: string }
  | { kind: "copy"; from: string; to: string }
  /**
   * `ifContent`: only while the file still holds one of these. `keepLinkAwayFrom`: kept while it is a link to
   * a file other than this one (the extension of another checkout).
   */
  | { kind: "remove"; path: string; ifContent?: string[]; keepLinkAwayFrom?: string }
  | { kind: "run"; argv: string[]; cwd?: string; mayFail?: boolean };

const SERVICE_NAME = "tern-awui";
/** The Linux unit's name before 0.3: installs and uninstalls stop and remove it, so it can't hold the port. */
const LEGACY_SERVICE_NAME = "tern-mobile";
const LAUNCHD_LABEL = "dev.tern-awui";
const TASK_NAME = "tern-awui";
/** The Tern plugin's id (tern-plugin/plugin.toml). */
const TERN_PLUGIN_ID = "tern-awui";
const DESCRIPTION = "tern-awui: phone control surface for Tern panes";
/** Settings passed through from the installer's environment into the service when set. */
const PASSTHROUGH_ENV = [
  "TERN_AWUI_CONFIG",
  "TERN_AWUI_OMP_DIR",
  "TERN_AWUI_NOTES_DIR",
  "TERN_AWUI_PROJECTS",
  "TERN_AWUI_VAPID_SUBJECT",
  "TERN_AWUI_UPDATE_CHECK",
  "TERN_AWUI_NOTIFY",
];

/**
 * Written beside `TERN_AWUI_ALLOW` when the installer took it from the Tailscale login, so a re-run
 * follows a changed login instead of keeping the old one as if it had been given. The server ignores it.
 */
const ALLOW_FROM_LOGIN = "TERN_AWUI_ALLOW_FROM_LOGIN";

/** Where each platform's service file goes: the unit, the LaunchAgent and the Windows launcher. */
function serviceFiles(platform: Platform, home: string, configDir: string): Record<Platform, string> {
  const p = pathFor(platform);
  return {
    linux: p.join(home, ".config", "systemd", "user", `${SERVICE_NAME}.service`),
    darwin: p.join(home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`),
    win32: p.join(configDir, "tern-awui.vbs"),
  };
}

function pathFor(platform: Platform): typeof path.posix {
  return platform === "win32" ? path.win32 : path.posix;
}

/** The service's PATH entries: the folders of tern, omp and bun, then the system defaults. */
function servicePath(input: PlanInput): string[] {
  const p = pathFor(input.platform);
  const dirs = [input.tern, input.omp, input.bun].map((f) => p.dirname(f));
  if (input.platform === "darwin") dirs.push("/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin");
  else if (input.platform === "linux") dirs.push("/usr/local/bin", "/usr/bin", "/bin");
  return [...new Set(dirs)];
}

function serviceEnv(input: PlanInput): [string, string][] {
  return [
    ["TERN_AWUI_PORT", String(input.port)],
    ["TERN_AWUI_ALLOW", input.allow.join(",")],
    ["TERN_AWUI_HOSTS", input.hosts.join(",")],
    ...Object.entries(input.extraEnv),
  ];
}

// systemd: `%` starts a specifier everywhere; inside double quotes `\` and `"` are escaped; ExecStart arguments expand `$` (the executable does not).
const sdSpec = (s: string) => s.replaceAll("%", "%%");
const sdQuote = (s: string) => `"${sdSpec(s).replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
const sdExecArg = (s: string) => sdQuote(s).replaceAll("$", "$$$$");

/**
 * The unit runs bun through `<configDir>/tern-awui`, a link to it: the process is then named tern-awui, so a
 * scheduler rule for `bun` (ananicy-cpp files bun under BG_CPUIO: nice 16, SCHED_IDLE) leaves it alone.
 */
function bunAlias(input: PlanInput): string {
  return path.posix.join(input.configDir, "tern-awui");
}

function systemdUnit(input: PlanInput): string {
  const server = path.posix.join(input.repo, "server.ts");
  const env = [["PATH", servicePath(input).join(":")] as [string, string], ...serviceEnv(input)];
  return [
    "[Unit]",
    `Description=${DESCRIPTION}`,
    "After=default.target",
    "",
    "[Service]",
    `WorkingDirectory=${sdSpec(input.repo)}`,
    ...env.map(([k, v]) => `Environment=${sdQuote(`${k}=${v}`)}`),
    `ExecStart=${sdQuote(bunAlias(input))} ${sdExecArg(server)}`,
    "Restart=on-failure",
    "RestartSec=3",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

const xmlEscape = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");

function launchdPlist(input: PlanInput): string {
  const str = (s: string) => `<string>${xmlEscape(s)}</string>`;
  const log = path.posix.join(input.home, "Library", "Logs", "tern-awui.log");
  const env = [["PATH", servicePath(input).join(":")] as [string, string], ...serviceEnv(input)];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    `  <key>Label</key>${str(LAUNCHD_LABEL)}`,
    "  <key>ProgramArguments</key>",
    `  <array>${str(input.bun)}${str(path.posix.join(input.repo, "server.ts"))}</array>`,
    `  <key>WorkingDirectory</key>${str(input.repo)}`,
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    ...env.map(([k, v]) => `    <key>${xmlEscape(k)}</key>${str(v)}`),
    "  </dict>",
    "  <key>RunAtLoad</key><true/>",
    "  <key>KeepAlive</key><true/>",
    "  <key>ThrottleInterval</key><integer>3</integer>",
    `  <key>StandardOutPath</key>${str(log)}`,
    `  <key>StandardErrorPath</key>${str(log)}`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

const vbsString = (s: string) => `"${s.replaceAll('"', '""')}"`;

/** Runs bun with no window and restarts it 3 s after it exits, like systemd's Restart= and launchd's KeepAlive. */
function windowsLauncher(input: PlanInput): string {
  const server = path.win32.join(input.repo, "server.ts");
  const cmd = `"${input.bun}" "${server}"`;
  return [
    "' tern-awui launcher, written by install.ts. Started at logon by the scheduled task tern-awui.",
    'Set sh = CreateObject("WScript.Shell")',
    `sh.CurrentDirectory = ${vbsString(input.repo)}`,
    'Set env = sh.Environment("Process")',
    `env("PATH") = ${vbsString(servicePath(input).join(";") + ";")} & env("PATH")`,
    ...serviceEnv(input).map(([k, v]) => `env(${vbsString(k)}) = ${vbsString(v)}`),
    "Do",
    `  sh.Run ${vbsString(cmd)}, 0, True`,
    "  WScript.Sleep 3000",
    "Loop",
    "",
  ].join("\r\n");
}

/** Task Scheduler XML: a logon trigger for this user only (no admin needed) and no 72-hour run limit. */
function windowsTask(input: PlanInput, launcher: string): string {
  const user = xmlEscape(input.winUser);
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    `  <RegistrationInfo><Description>${xmlEscape(DESCRIPTION)}</Description></RegistrationInfo>`,
    `  <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${user}</UserId></LogonTrigger></Triggers>`,
    `  <Principals><Principal id="Author"><UserId>${user}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>`,
    "  <Settings>",
    "    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
    "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    "    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
    // Normal priority; the default 7 (below normal) starves the server, and the tern/git/omp it runs, under load.
    "    <Priority>5</Priority>",
    "    <Enabled>true</Enabled>",
    "  </Settings>",
    '  <Actions Context="Author">',
    `    <Exec><Command>wscript.exe</Command><Arguments>${xmlEscape(`//B //NoLogo "${launcher}"`)}</Arguments></Exec>`,
    "  </Actions>",
    "</Task>",
    "",
  ].join("\r\n");
}

/** PowerShell single-quoted literal: only `'` needs escaping (doubled). */
export function psString(s: string): string {
  return `'${s.replaceAll("'", "''")}'`;
}

type OurProcesses = { bun: string; server: string; launcher: string };

/**
 * Stops only tern-awui's own processes: bun (by name or our bun path) with our server.ts as an argument, and
 * wscript/cscript with our .vbs as an argument (the launcher; its bun outlives `schtasks /End`). Excludes
 * this helper ($PID), whose own command line contains both paths, and e.g. an editor open on server.ts.
 * Never stops by port: on install, anything still listening afterwards is someone else's, so it fails instead.
 */
export function windowsStopScript(port: number, ours: OurProcesses, checkConflict: boolean): string {
  const lines = [
    // Paths are case-insensitive on Windows; an argument is the exact path, quoted or space-delimited.
    "function Test-Arg($c, $p) { $c = $c.ToLowerInvariant(); $p = $p.ToLowerInvariant(); $c.Contains('\"' + $p + '\"') -or $c.EndsWith(' ' + $p) -or $c.Contains(' ' + $p + ' ') }",
    `$bun = ${psString(ours.bun)}; $server = ${psString(ours.server)}; $vbs = ${psString(ours.launcher)}`,
    "$mine = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and (" +
      "(($_.Name -eq 'bun.exe' -or $_.ExecutablePath -eq $bun) -and (Test-Arg $_.CommandLine $server)) -or " +
      "(@('wscript.exe', 'cscript.exe') -contains $_.Name -and (Test-Arg $_.CommandLine $vbs))) })",
    "$mine | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
  ];
  if (checkConflict) {
    lines.push(
      "if ($mine.Count -gt 0) { Start-Sleep -Seconds 1 }",
      // Only loopback and wildcard listeners: Tailscale serve (kernel mode) holds the port on the 100.x/fd7a: address.
      `$held = @(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.LocalAddress -in @('127.0.0.1', '0.0.0.0', '::', '::1') } | ForEach-Object { $_.OwningProcess } | Sort-Object -Unique)`,
      `if ($held.Count -gt 0) { [Console]::Error.WriteLine("Port ${port} is in use by another program (PID $($held -join ', ')); stop it or pick another --port."); exit 1 }`,
    );
  }
  return lines.join("; ");
}

function windowsStopServer(port: number, ours: OurProcesses, install: boolean): Action {
  const ps = windowsStopScript(port, ours, install);
  return { kind: "run", argv: ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", ps], ...(install ? {} : { mayFail: true }) };
}

export function plan(input: PlanInput): Action[] {
  const p = pathFor(input.platform);
  const extension = p.join(input.ompDir, "extensions", "tern-mobile.ts");
  const extensionSource = p.join(input.repo, "omp-extension", "tern-mobile.ts");
  const discovery = p.join(input.discoveryDir ?? defaultConfigDir(input.home, p.join), "bridge.json");
  const discoveryFor = (dir: string) => `${JSON.stringify({ endpoint: `ws://127.0.0.1:${input.port}/bridge`, tokenFile: p.join(dir, "bridge-token") })}\n`;
  const discoveryContent = discoveryFor(input.configDir);
  // An install from before the config move still names its token by the old path.
  const legacyDiscovery = input.configDir === defaultConfigDir(input.home, p.join) ? [discoveryFor(legacyConfigDir(input.home, p.join))] : [];
  const serveOn: Action = { kind: "run", argv: [input.tailscale, "serve", "--bg", `--https=${input.port}`, `http://127.0.0.1:${input.port}`] };
  const serveOff: Action = { kind: "run", argv: [input.tailscale, "serve", `--https=${input.port}`, "off"], mayFail: true };
  const ternPlugin = (verb: "link" | "unlink", what: string): Action => ({ kind: "run", argv: [input.tern, "plugin", verb, what], mayFail: true });

  const { linux: unit, darwin: plist, win32: launcher } = serviceFiles(input.platform, input.home, input.configDir);
  const systemctl = (...args: string[]): Extract<Action, { kind: "run" }> => ({ kind: "run", argv: ["systemctl", "--user", ...args] });
  const dropLegacyUnit: Action[] = [
    { ...systemctl("disable", "--now", `${LEGACY_SERVICE_NAME}.service`), mayFail: true },
    { kind: "remove", path: p.join(input.home, ".config", "systemd", "user", `${LEGACY_SERVICE_NAME}.service`) },
  ];
  const bootout: Action = { kind: "run", argv: ["launchctl", "bootout", `gui/${input.uid}/${LAUNCHD_LABEL}`], mayFail: true };
  const taskXml = p.join(input.configDir, "tern-awui-task.xml");
  const endTask: Action = { kind: "run", argv: ["schtasks", "/End", "/TN", TASK_NAME], mayFail: true };
  const ours: OurProcesses = { bun: input.bun, server: p.join(input.repo, "server.ts"), launcher };

  if (input.uninstall) {
    const service: Action[] =
      input.platform === "linux"
        ? [
            { ...systemctl("disable", "--now", `${SERVICE_NAME}.service`), mayFail: true },
            { kind: "remove", path: unit },
            { kind: "remove", path: bunAlias(input) },
            ...dropLegacyUnit,
            systemctl("daemon-reload"),
          ]
        : input.platform === "darwin"
          ? [bootout, { kind: "remove", path: plist }]
          : [
              endTask,
              windowsStopServer(input.port, ours, false),
              { kind: "run", argv: ["schtasks", "/Delete", "/TN", TASK_NAME, "/F"], mayFail: true },
              { kind: "remove", path: launcher },
              { kind: "remove", path: taskXml },
            ];
    return [
      ...service,
      { kind: "remove", path: extension, keepLinkAwayFrom: extensionSource },
      { kind: "remove", path: discovery, ifContent: [discoveryContent, ...legacyDiscovery] },
      ternPlugin("unlink", TERN_PLUGIN_ID),
      serveOff,
    ];
  }

  const actions: Action[] = [
    { kind: "run", argv: [input.bun, "build.ts"], cwd: input.repo },
    input.platform === "win32"
      ? { kind: "copy", from: extensionSource, to: extension }
      : { kind: "symlink", path: extension, target: extensionSource },
    { kind: "write", path: discovery, content: discoveryContent },
    // Parks and unparks panes for the phone. An older Tern without plugins only loses that.
    ternPlugin("link", p.join(input.repo, "tern-plugin")),
  ];
  if (input.platform === "linux") {
    actions.push(
      ...dropLegacyUnit,
      { kind: "symlink", path: bunAlias(input), target: input.bun },
      { kind: "write", path: unit, content: systemdUnit(input) },
      systemctl("daemon-reload"),
      systemctl("enable", `${SERVICE_NAME}.service`),
      // restart, not `enable --now`: a re-run applies the new unit to a running server.
      systemctl("restart", `${SERVICE_NAME}.service`),
    );
  } else if (input.platform === "darwin") {
    actions.push(
      { kind: "write", path: plist, content: launchdPlist(input) },
      bootout,
      { kind: "run", argv: ["launchctl", "bootstrap", `gui/${input.uid}`, plist] },
    );
  } else {
    actions.push(
      // UTF-16 with a BOM: what wscript and schtasks read reliably for non-ASCII paths.
      { kind: "write", path: launcher, content: windowsLauncher(input), encoding: "utf16le" },
      { kind: "write", path: taskXml, content: windowsTask(input, launcher), encoding: "utf16le" },
      endTask,
      windowsStopServer(input.port, ours, true),
      { kind: "run", argv: ["schtasks", "/Create", "/TN", TASK_NAME, "/XML", taskXml, "/F"] },
      { kind: "run", argv: ["schtasks", "/Run", "/TN", TASK_NAME] },
    );
  }
  if (input.installedPort !== undefined && input.installedPort !== input.port)
    actions.push({ kind: "run", argv: [input.tailscale, "serve", `--https=${input.installedPort}`, "off"], mayFail: true });
  actions.push(serveOn);
  return actions;
}

function quoteArg(a: string): string {
  return /^[\w@%+=:,./\\-]+$/.test(a) ? a : `'${a.replaceAll("'", `'\\''`)}'`;
}

function describe(a: Action): string {
  switch (a.kind) {
    case "write":
      return `write ${a.path}${a.encoding === "utf16le" ? " (UTF-16LE)" : ""}\n${a.content.replace(/\r?\n$/, "").replace(/^/gm, "    ")}`;
    case "symlink":
      return `symlink ${a.path} -> ${a.target}`;
    case "copy":
      return `copy ${a.from} -> ${a.to}`;
    case "remove":
      return `remove ${a.path}${a.ifContent === undefined ? "" : " (only if its content still matches this installation)"}${a.keepLinkAwayFrom === undefined ? "" : " (kept if it links to another checkout)"}`;
    case "run":
      return `run ${a.argv.map(quoteArg).join(" ")}${a.cwd ? `  (in ${a.cwd})` : ""}${a.mayFail ? "  (failure ignored)" : ""}`;
  }
}

function replace(file: string): void {
  // lstat: a dangling symlink still has to go; rmSync then removes the link, never its target.
  try {
    lstatSync(file);
  } catch {
    return;
  }
  rmSync(file, { force: true });
}

/** Carries out the actions in order. */
export function execute(actions: Action[], opts: { dryRun: boolean; log?: (line: string) => void; env?: Record<string, string | undefined> }): void {
  const log = opts.log ?? console.log;
  for (const a of actions) {
    log(`${opts.dryRun ? "[dry-run] " : ""}${describe(a)}`);
    if (opts.dryRun) continue;
    switch (a.kind) {
      case "write": {
        mkdirSync(path.dirname(a.path), { recursive: true });
        replace(a.path);
        const body = a.encoding === "utf16le" ? Buffer.from(`\ufeff${a.content}`, "utf16le") : a.content;
        writeFileSync(a.path, body);
        break;
      }
      case "symlink":
        mkdirSync(path.dirname(a.path), { recursive: true });
        replace(a.path);
        symlinkSync(a.target, a.path);
        break;
      case "copy":
        mkdirSync(path.dirname(a.to), { recursive: true });
        replace(a.to);
        copyFileSync(a.from, a.to);
        break;
      case "remove":
        if (a.ifContent !== undefined && (!existsSync(a.path) || !a.ifContent.includes(readFileSync(a.path, "utf8")))) break;
        if (a.keepLinkAwayFrom !== undefined && classifyInstall(a.path, a.keepLinkAwayFrom).status === "foreign") {
          log(`kept ${a.path}: it links to another checkout`);
          break;
        }
        replace(a.path);
        break;
      case "run": {
        try {
          const r = Bun.spawnSync(a.argv, { cwd: a.cwd, env: opts.env, stdout: "inherit", stderr: "inherit" });
          if (r.exitCode !== 0) throw new Error(`${a.argv.join(" ")} exited with ${r.exitCode}`);
        } catch (error) {
          if (!a.mayFail) throw error;
          log(`warning: ${error instanceof Error ? error.message : String(error)}`);
        }
        break;
      }
    }
  }
}

export interface Args {
  uninstall: boolean;
  dryRun: boolean;
  port?: number;
}

export function parseArgs(argv: string[]): Args {
  const args: Args = { uninstall: false, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--uninstall") args.uninstall = true;
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--port" || a.startsWith("--port=")) {
      const v = a === "--port" ? argv[++i] : a.slice("--port=".length);
      args.port = parsePort(v, "--port");
    } else throw new Error(`unknown argument: ${a} (usage: bun install.ts [--uninstall] [--port N] [--dry-run])`);
  }
  return args;
}

function parsePort(v: string | undefined, what: string): number {
  const n = Number(v);
  if (!v || !Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${what}: not a port: ${v}`);
  return n;
}

/** The app's address on the tailnet, as `tailscale serve` publishes it. */
export function appUrl(dnsName: string, port: number): string {
  return `https://${dnsName.replace(/\.$/, "")}:${port}/`;
}

/** `.Self.DNSName` and the login of the device's own user from `tailscale status --json`. */
export function parseTailscaleStatus(json: string): { dnsName: string; login: string } {
  const s = JSON.parse(json) as { Self?: { DNSName?: string; UserID?: number }; User?: Record<string, { LoginName?: string }> };
  const dnsName = s.Self?.DNSName ?? "";
  const login = s.Self?.UserID === undefined ? "" : (s.User?.[String(s.Self.UserID)]?.LoginName ?? "");
  if (!dnsName) throw new Error("tailscale status: no Self.DNSName (is MagicDNS on and the device logged in?)");
  return { dnsName, login };
}

function which(name: string, platform: Platform, PATH: string | undefined, optional = false): string {
  const found = Bun.which(name, { PATH }) ?? (platform === "darwin" && name === "tailscale" ? "/Applications/Tailscale.app/Contents/MacOS/Tailscale" : null);
  if (!found && !optional) throw new Error(`${name} not found on PATH`);
  return found ?? name;
}

/** bridge.json's port and token file, each when readable. */
function readDiscovery(file: string): { port?: number; tokenFile?: string } {
  try {
    const d = JSON.parse(readFileSync(file, "utf8")) as { endpoint?: string; tokenFile?: string };
    const port = Number(/^ws:\/\/127\.0\.0\.1:(\d+)\/bridge$/.exec(d.endpoint ?? "")?.[1]);
    return { port: Number.isInteger(port) && port > 0 ? port : undefined, tokenFile: typeof d.tokenFile === "string" ? d.tokenFile : undefined };
  } catch {
    return {};
  }
}

const xmlUnescape = (s: string) =>
  s.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&amp;", "&");

/**
 * The `TERN_AWUI_*` settings in a service file this installer wrote: the systemd unit's `Environment=`
 * lines, the LaunchAgent's `EnvironmentVariables` or the Windows launcher's `env(…) = …` lines, each
 * unescaped the way `systemdUnit`, `launchdPlist` and `windowsLauncher` escape them.
 */
export function parseServiceSettings(platform: Platform, text: string): Record<string, string> {
  const pairs: [string, string][] = [];
  for (const line of text.split(/\r?\n/)) {
    if (platform === "linux") {
      const m = /^Environment="((?:[^"\\]|\\.)*)"$/.exec(line);
      if (!m) continue;
      const kv = m[1].replace(/\\(.)/g, "$1").replaceAll("%%", "%");
      const eq = kv.indexOf("=");
      if (eq > 0) pairs.push([kv.slice(0, eq), kv.slice(eq + 1)]);
    } else if (platform === "darwin") {
      const m = /^\s*<key>([^<]*)<\/key><string>([^<]*)<\/string>$/.exec(line);
      if (m) pairs.push([xmlUnescape(m[1]), xmlUnescape(m[2])]);
    } else {
      const m = /^env\("((?:[^"]|"")*)"\) = "((?:[^"]|"")*)"$/.exec(line);
      if (m) pairs.push([m[1].replaceAll('""', '"'), m[2].replaceAll('""', '"')]);
    }
  }
  return Object.fromEntries(pairs.filter(([k]) => k.startsWith("TERN_AWUI_")));
}

/** The current install's settings from its service file; empty when there is none or it can't be read. */
function readInstalledSettings(platform: Platform, home: string, configDir: string): Record<string, string> {
  const file = serviceFiles(platform, home, configDir)[platform];
  try {
    const raw = readFileSync(file);
    // The Windows launcher is UTF-16LE with a BOM.
    const text = platform === "win32" ? raw.toString("utf16le").replace(/^\ufeff/, "") : raw.toString("utf8");
    return parseServiceSettings(platform, text);
  } catch {
    return {};
  }
}

/** What `main` reads from the process; injectable so tests can run it against a temp HOME and fake tools. */
export interface MainDeps {
  argv: string[];
  env: Record<string, string | undefined>;
  platform: string;
  home: string;
  repo: string;
  bun: string;
  uid: number;
  log: (line: string) => void;
}

export function main(deps: MainDeps): void {
  const args = parseArgs(deps.argv);
  const platform = deps.platform;
  if (platform !== "linux" && platform !== "darwin" && platform !== "win32") throw new Error(`unsupported platform: ${platform}`);
  const env = deps.env;
  const home = deps.home;
  const p = pathFor(platform);
  // A re-run (an update) keeps what the current install was given: each setting comes from the
  // flag or environment (set but empty: its default), else from the installed service when it
  // differs from the default there.
  const defaultConfig = defaultConfigDir(home, p.join);
  const legacyConfig = legacyConfigDir(home, p.join);
  // First, so discovery, the service file and the bun link are read and written in the new folder
  // (the plan stops the service only as one of its actions, after these are read).
  const migration = configMigration(home, env);
  migrateConfigDir(home, env, deps.log, args.dryRun);
  const envConfigDir = env.TERN_AWUI_CONFIG ? p.resolve(env.TERN_AWUI_CONFIG) : undefined;
  // Where the files are now: in a dry run, or after a failed move, still the legacy folder.
  const liveConfig = currentConfigDir(home, p.join);
  let discovery = readDiscovery(p.join(liveConfig, "bridge.json"));
  // A relocated config's install from before the rename published its port in the legacy folder.
  const legacyDiscovery = envConfigDir !== undefined && discovery.port === undefined && liveConfig !== legacyConfig;
  if (legacyDiscovery) discovery = readDiscovery(p.join(legacyConfig, "bridge.json"));
  // The folder the install writes to: the new one once the move is done (or, in a dry run, due).
  const baseConfig = args.dryRun && migration === "move" ? defaultConfig : liveConfig;
  // An install from before the move names its token by the old path; where it is once moved.
  const tokenFile = discovery.tokenFile && baseConfig !== legacyConfig && p.dirname(discovery.tokenFile) === legacyConfig ? p.join(defaultConfig, p.basename(discovery.tokenFile)) : discovery.tokenFile;
  // bridge.json names the installed config dir, where the Windows launcher lives (in a dry run, still unmoved).
  const installedDir = discovery.tokenFile ? p.dirname(baseConfig === liveConfig ? tokenFile! : discovery.tokenFile) : liveConfig;
  const installed = readInstalledSettings(platform, home, envConfigDir ?? installedDir);
  // An installed host list starts with the tailnet name of its day, which a renamed machine no
  // longer has: only the names after it were given.
  const givenHosts = installed.TERN_AWUI_HOSTS?.split(",").slice(1).join(",");
  if (givenHosts) installed.TERN_AWUI_HOSTS = givenHosts;
  else delete installed.TERN_AWUI_HOSTS;
  // A list the installer took from the Tailscale login follows the login, not the old value.
  if (installed[ALLOW_FROM_LOGIN] === "1") delete installed.TERN_AWUI_ALLOW;
  const kept = new Set<string>();
  const keep = (key: string, fallback?: string): string | undefined => {
    if (env[key] !== undefined) return env[key] || undefined;
    const value = installed[key];
    if (value === undefined || value === fallback) return undefined;
    kept.add(key);
    return value;
  };
  const configDir = envConfigDir ?? keep("TERN_AWUI_CONFIG") ?? baseConfig;
  // The port the current install published, if bridge.json is still ours (points at our token file).
  const installedPort = legacyDiscovery || tokenFile === p.join(configDir, "bridge-token") ? discovery.port : undefined;
  const portSetting = args.port === undefined ? keep("TERN_AWUI_PORT", "4380") : undefined;
  const portSource = kept.has("TERN_AWUI_PORT") ? "TERN_AWUI_PORT in the installed service" : "TERN_AWUI_PORT";
  // An install with TERN_AWUI_PORT set empty goes back to 4380; an uninstall still finds the published port.
  const resetPort = env.TERN_AWUI_PORT === "" && !args.uninstall;
  const port = args.port ?? (portSetting ? parsePort(portSetting, portSource) : undefined) ?? (resetPort ? undefined : installedPort) ?? 4380;
  const tailscale = which("tailscale", platform, env.PATH, args.uninstall);
  const tern = which("tern", platform, env.PATH, args.uninstall);
  let omp = "", dnsName = "", allow: string[] = [], hosts: string[] = [], allowFromLogin = false;
  if (!args.uninstall) {
    omp = which("omp", platform, env.PATH);
    const r = Bun.spawnSync([tailscale, "status", "--json"], { env, stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`tailscale status failed: ${r.stderr.toString()}`);
    const status = parseTailscaleStatus(r.stdout.toString());
    dnsName = status.dnsName;
    const given = keep("TERN_AWUI_ALLOW", status.login);
    allowFromLogin = given === undefined;
    allow = (given ?? status.login).split(",").map((s) => s.trim()).filter(Boolean);
    if (allow.length === 0) throw new Error("no allowed login: set TERN_AWUI_ALLOW (tailscale reports no user for this device)");
    // Tailscale Serve keeps the browser's Host: the tailnet name.
    const extraHosts = (keep("TERN_AWUI_HOSTS") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    hosts = [...new Set([dnsName.replace(/\.$/, ""), ...extraHosts])];
  }
  const extraEnv = Object.fromEntries(PASSTHROUGH_ENV.flatMap((k) => { const v = keep(k); return v === undefined ? [] : [[k, v]]; }));
  // Resolve before the service changes its working directory to the checkout (a kept value is
  // absolute already).
  for (const key of ["TERN_AWUI_CONFIG", "TERN_AWUI_OMP_DIR", "TERN_AWUI_NOTES_DIR"]) {
    if (extraEnv[key]) extraEnv[key] = p.resolve(extraEnv[key]);
  }
  // A path (not a bare command name looked up on PATH) is relative to the installer's cwd.
  if (extraEnv.TERN_AWUI_PROJECTS && /[/\\]/.test(extraEnv.TERN_AWUI_PROJECTS)) extraEnv.TERN_AWUI_PROJECTS = p.resolve(extraEnv.TERN_AWUI_PROJECTS);
  if (allowFromLogin) extraEnv[ALLOW_FROM_LOGIN] = "1";
  if (kept.size && !args.uninstall) {
    const shown = [...kept].map((k) => `${k}=${k === "TERN_AWUI_PORT" ? port : k === "TERN_AWUI_ALLOW" ? allow.join(",") : installed[k]}`);
    deps.log(`Keeping the current install's ${shown.join(" ")} (pass --port, or set a variable, empty for its default, to change it)\n`);
  }
  const actions = plan({
    platform,
    uninstall: args.uninstall,
    home,
    repo: deps.repo,
    bun: deps.bun,
    tern,
    omp,
    tailscale,
    ompDir: extraEnv.TERN_AWUI_OMP_DIR ?? p.join(home, ".omp", "agent"),
    configDir,
    discoveryDir: baseConfig === legacyConfig ? legacyConfig : defaultConfig,
    port,
    installedPort,
    allow,
    hosts,
    extraEnv,
    uid: deps.uid,
    winUser: env.USERDOMAIN ? `${env.USERDOMAIN}\\${env.USERNAME ?? ""}` : (env.USERNAME ?? ""),
  });
  execute(actions, { dryRun: args.dryRun, log: deps.log, env });
  if (args.uninstall) deps.log(args.dryRun ? "\nwould uninstall tern-awui" : "\ntern-awui uninstalled (config and tokens kept)");
  else deps.log(`\n${args.dryRun ? "would serve" : "Open this on the phone (signed in to Tailscale as an allowed login)"}: ${appUrl(dnsName, port)}`);
}

if (import.meta.main) {
  try {
    main({
      argv: process.argv.slice(2),
      env: process.env,
      platform: process.platform,
      home: homedir(),
      repo: import.meta.dir,
      bun: process.execPath,
      uid: process.getuid?.() ?? 0,
      log: console.log,
    });
  } catch (e) {
    console.error(`install.ts: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
