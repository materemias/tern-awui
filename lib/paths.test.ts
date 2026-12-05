import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { configDir, configMigration, docIcon, installedExtension, migrateConfigDir, ompDataDir, ternNotesDir } from "./paths";

const HOME = "/home/u";
const none = () => false;

describe("configDir", () => {
  test("~/.config/tern-awui on every OS; $TERN_AWUI_CONFIG overrides", () => {
    expect(configDir({}, HOME)).toBe(join(HOME, ".config", "tern-awui"));
    expect(configDir({ TERN_AWUI_CONFIG: "/etc/tm" }, HOME)).toBe("/etc/tm");
  });
});

describe("migrateConfigDir", () => {
  let home = "";
  const legacy = () => join(home, ".config", "tern-mobile");
  const current = () => join(home, ".config", "tern-awui");
  const fresh = () => {
    home = mkdtempSync(join(tmpdir(), "tern-awui-paths-"));
    mkdirSync(legacy(), { recursive: true });
    writeFileSync(join(legacy(), "bridge-token"), "secret");
    writeFileSync(join(legacy(), "bridge.json"), "{}");
  };
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  test("moves the files and leaves a link at the old path that still reaches them; a second run does nothing", () => {
    fresh();
    const lines: string[] = [];
    expect(configMigration(home, {})).toBe("move");
    expect(configDir({}, home)).toBe(legacy());
    migrateConfigDir(home, {}, (l) => lines.push(l));
    expect(configDir({}, home)).toBe(current());
    expect(lstatSync(current()).isDirectory()).toBe(true);
    expect(readFileSync(join(current(), "bridge-token"), "utf8")).toBe("secret");
    expect(lstatSync(legacy()).isSymbolicLink()).toBe(true);
    expect(realpathSync(legacy())).toBe(realpathSync(current()));
    expect(readFileSync(join(legacy(), "bridge.json"), "utf8")).toBe("{}");
    expect(lines).toEqual([`tern-awui: moved ${legacy()} to ${current()}, leaving a link at the old path`]);

    expect(configMigration(home, {})).toBe("none");
    migrateConfigDir(home, {}, (l) => lines.push(l));
    expect(realpathSync(legacy())).toBe(realpathSync(current()));
    expect(readFileSync(join(current(), "bridge-token"), "utf8")).toBe("secret");
    expect(lines).toHaveLength(1);
  });

  test("with both folders present nothing moves, and the warning names both", () => {
    fresh();
    mkdirSync(current());
    const lines: string[] = [];
    expect(configMigration(home, {})).toBe("conflict");
    migrateConfigDir(home, {}, (l) => lines.push(l));
    expect(configDir({}, home)).toBe(current());
    expect(lstatSync(legacy()).isDirectory()).toBe(true);
    expect(existsSync(join(current(), "bridge-token"))).toBe(false);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(legacy());
    expect(lines[0]).toContain(current());
  });

  test("$TERN_AWUI_CONFIG, or no legacy folder, leaves everything as it is", () => {
    fresh();
    expect(configMigration(home, { TERN_AWUI_CONFIG: join(home, "custom") })).toBe("none");
    migrateConfigDir(home, { TERN_AWUI_CONFIG: join(home, "custom") }, () => {});
    expect(lstatSync(legacy()).isDirectory()).toBe(true);
    expect(existsSync(current())).toBe(false);
    rmSync(legacy(), { recursive: true });
    expect(configMigration(home, {})).toBe("none");
    migrateConfigDir(home, {}, () => {});
    expect(existsSync(current())).toBe(false);
  });

  test("a dry run only says what it would do", () => {
    fresh();
    const lines: string[] = [];
    migrateConfigDir(home, {}, (l) => lines.push(l), true);
    expect(lstatSync(legacy()).isDirectory()).toBe(true);
    expect(existsSync(current())).toBe(false);
    expect(lines).toEqual([`[dry-run] move ${legacy()} to ${current()}, linking the old path to it`]);
  });

  // Windows ignores a folder's mode bits, so chmod can't make the rename fail there.
  test.skipIf(process.platform === "win32")("a failed rename moves nothing, logs why once, and the config stays usable in the legacy folder", () => {
    fresh();
    chmodSync(join(home, ".config"), 0o500);
    const lines: string[] = [];
    try {
      migrateConfigDir(home, {}, (l) => lines.push(l));
    } finally {
      chmodSync(join(home, ".config"), 0o700);
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`could not move ${legacy()} to ${current()}`);
    expect(configDir({}, home)).toBe(legacy());
    expect(readFileSync(join(configDir({}, home), "bridge-token"), "utf8")).toBe("secret");
  });

  test("a link that can't be made moves the folder back, so the config stays in the legacy folder", () => {
    fresh();
    const lines: string[] = [];
    migrateConfigDir(home, {}, (l) => lines.push(l), false, () => {
      throw new Error("EPERM");
    });
    expect(lines).toEqual([`tern-awui: could not link ${legacy()} to ${current()} (EPERM); moved it back and still using ${legacy()}`]);
    expect(lstatSync(legacy()).isDirectory()).toBe(true);
    expect(existsSync(current())).toBe(false);
    expect(readFileSync(join(configDir({}, home), "bridge-token"), "utf8")).toBe("secret");
  });

  test("a legacy folder that links to a dotfiles directory stays in place and in use", () => {
    fresh();
    const dotfiles = join(home, "dotfiles-tern-mobile");
    renameSync(legacy(), dotfiles);
    symlinkSync(dotfiles, legacy());
    const lines: string[] = [];
    expect(configMigration(home, {})).toBe("linked");
    migrateConfigDir(home, {}, (l) => lines.push(l));
    expect(lines).toEqual([`tern-awui: ${legacy()} is a link to ${realpathSync(dotfiles)}; left in place and still used`]);
    expect(lstatSync(legacy()).isSymbolicLink()).toBe(true);
    expect(existsSync(current())).toBe(false);
    expect(configDir({}, home)).toBe(legacy());
    expect(readFileSync(join(configDir({}, home), "bridge-token"), "utf8")).toBe("secret");
  });
});

describe("ompDataDir", () => {
  test("~/.omp/agent by default", () => {
    for (const platform of ["linux", "darwin", "win32"] as const) expect(ompDataDir({}, HOME, platform, none)).toBe(join(HOME, ".omp", "agent"));
  });

  test("$TERN_AWUI_OMP_DIR wins over everything", () => {
    expect(ompDataDir({ TERN_AWUI_OMP_DIR: "/data/omp", PI_CODING_AGENT_DIR: "/x", XDG_DATA_HOME: "/xdg" }, HOME, "linux", () => true)).toBe(resolve("/data/omp"));
  });

  test("omp's own overrides: $PI_CODING_AGENT_DIR, $PI_CONFIG_DIR", () => {
    expect(ompDataDir({ PI_CODING_AGENT_DIR: "/agent" }, HOME, "linux", none)).toBe(resolve("/agent"));
    expect(ompDataDir({ PI_CONFIG_DIR: ".pi" }, HOME, "linux", none)).toBe(join(HOME, ".pi", "agent"));
  });

  test("$XDG_DATA_HOME/omp on Linux and macOS once it exists; never on Windows or with a custom agent dir", () => {
    const xdg = join("/xdg", "omp");
    const exists = (p: string) => p === xdg;
    expect(ompDataDir({ XDG_DATA_HOME: "/xdg" }, HOME, "linux", exists)).toBe(xdg);
    expect(ompDataDir({ XDG_DATA_HOME: "/xdg" }, HOME, "darwin", exists)).toBe(xdg);
    expect(ompDataDir({ XDG_DATA_HOME: "/xdg" }, HOME, "linux", none)).toBe(join(HOME, ".omp", "agent"));
    expect(ompDataDir({ XDG_DATA_HOME: "/xdg" }, HOME, "win32", exists)).toBe(join(HOME, ".omp", "agent"));
    expect(ompDataDir({ XDG_DATA_HOME: "/xdg", PI_CODING_AGENT_DIR: "/agent" }, HOME, "linux", exists)).toBe(resolve("/agent"));
  });
});

describe("installedExtension", () => {
  test("where install.ts links or copies it: ~/.omp/agent/extensions, or under $TERN_AWUI_OMP_DIR", () => {
    expect(installedExtension({}, HOME)).toBe(join(HOME, ".omp", "agent", "extensions", "tern-mobile.ts"));
    // omp's XDG data folder holds sessions, not extensions.
    expect(installedExtension({ XDG_DATA_HOME: "/xdg" }, HOME)).toBe(join(HOME, ".omp", "agent", "extensions", "tern-mobile.ts"));
    expect(installedExtension({ TERN_AWUI_OMP_DIR: "/data/omp" }, HOME)).toBe(join(resolve("/data/omp"), "extensions", "tern-mobile.ts"));
  });
});

describe("ternNotesDir", () => {
  test("Linux: $XDG_STATE_HOME/tern/notes, else ~/.local/state/tern/notes (a relative XDG value is ignored)", () => {
    expect(ternNotesDir({}, HOME, "linux")).toBe(join(HOME, ".local", "state", "tern", "notes"));
    expect(ternNotesDir({ XDG_STATE_HOME: "/state" }, HOME, "linux")).toBe(join("/state", "tern", "notes"));
    expect(ternNotesDir({ XDG_STATE_HOME: "state" }, HOME, "linux")).toBe(join(HOME, ".local", "state", "tern", "notes"));
  });

  test("macOS: Application Support; Windows: %LOCALAPPDATA%", () => {
    expect(ternNotesDir({}, HOME, "darwin")).toBe(join(HOME, "Library", "Application Support", "Tern", "notes"));
    expect(ternNotesDir({ LOCALAPPDATA: "/appdata" }, HOME, "win32")).toBe(join("/appdata", "Tern", "notes"));
    expect(ternNotesDir({}, HOME, "win32")).toBe(join(HOME, "AppData", "Local", "Tern", "notes"));
  });

  test("$TERN_AWUI_NOTES_DIR overrides on every OS", () => {
    for (const platform of ["linux", "darwin", "win32"] as const) expect(ternNotesDir({ TERN_AWUI_NOTES_DIR: "/notes" }, HOME, platform)).toBe(resolve("/notes"));
  });
});

describe("docIcon", () => {
  test("notes, Markdown (any case) and other files get distinct glyphs", () => {
    const note = docIcon("/n/abc.md", true);
    const md = docIcon("/p/README.MD", false);
    const other = docIcon("/p/todo.txt", false);
    expect(new Set([note, md, other]).size).toBe(3);
    expect(docIcon("/p/a.markdown", false)).toBe(md);
    expect(docIcon("/p/md", false)).toBe(other);
  });
});
