// Where tern-awui, omp and Tern keep their files, per OS. Every function takes the
// environment, home and platform so tests can ask about any OS from any OS.

import { existsSync, lstatSync, realpathSync, renameSync, statSync, symlinkSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";

type Env = Record<string, string | undefined>;
type Join = (...parts: string[]) => string;

/** ~/.config/tern-awui on every OS; `pathJoin` picks the path flavour (the installer plans for other OSes). */
export function defaultConfigDir(home: string, pathJoin: Join = join): string {
  return pathJoin(home, ".config", "tern-awui");
}

/** The config folder of the tern-mobile days; `migrateConfigDir` leaves a link to the new one there. */
export function legacyConfigDir(home: string, pathJoin: Join = join): string {
  return pathJoin(home, ".config", "tern-mobile");
}

const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
const isDir = (path: string) => statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;

/**
 * Where tern-awui's files are now without `$TERN_AWUI_CONFIG`: the legacy folder while it is a
 * directory (or a link to one, as dotfiles set it up) and nothing is at the new path (not moved yet,
 * the move failed, or a link left in place), else the new one. omp-extension/tern-mobile.ts
 * `bridgeSettings` mirrors this rule.
 */
export function currentConfigDir(home: string, pathJoin: Join = join): string {
  const legacy = legacyConfigDir(home, pathJoin);
  const current = defaultConfigDir(home, pathJoin);
  return isDir(legacy) && !exists(current) ? legacy : current;
}

/** tern-awui's own files (tokens, VAPID keys, push subscriptions): `$TERN_AWUI_CONFIG`, else `currentConfigDir`, on every OS. */
export function configDir(env: Env, home: string): string {
  return env.TERN_AWUI_CONFIG || currentConfigDir(home);
}

/**
 * What `migrateConfigDir` finds while `$TERN_AWUI_CONFIG` is unset: `move` when the legacy folder is
 * a real directory and nothing is at the new path; `linked` when it is a link to a directory (not the
 * new folder), which stays in place; `conflict` when the new path holds something else already.
 */
export function configMigration(home: string, env: Env): "move" | "linked" | "conflict" | "none" {
  const legacy = legacyConfigDir(home);
  const current = defaultConfigDir(home);
  if (env.TERN_AWUI_CONFIG || !isDir(legacy)) return "none";
  const link = lstatSync(legacy).isSymbolicLink();
  if (!exists(current)) return link ? "linked" : "move";
  return link && isDir(current) && realpathSync(legacy) === realpathSync(current) ? "none" : "conflict";
}

const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The link at the old path: a junction on Windows (no admin rights needed, absolute target); elsewhere the type is ignored. */
function linkLegacy(to: string, from: string): void {
  symlinkSync(process.platform === "win32" ? to : basename(to), from, "junction");
}

/**
 * Renames ~/.config/tern-mobile to ~/.config/tern-awui and links the old name to it, so omp sessions
 * still running an older extension and a service file not yet rewritten find bridge.json, the token
 * and the bun link there. Idempotent; a conflict changes nothing and logs both paths, a linked legacy
 * folder stays in use. A failed rename leaves the files where they were (`currentConfigDir` keeps
 * using them); a failed link renames the folder back. `dryRun` only logs what it would do.
 */
export function migrateConfigDir(home: string, env: Env, log: (line: string) => void = console.error, dryRun = false, link = linkLegacy): void {
  const kind = configMigration(home, env);
  const from = legacyConfigDir(home);
  const to = defaultConfigDir(home);
  if (kind === "conflict") log(`tern-awui: both ${from} and ${to} exist; using ${to}. Move what you still need from ${from} into it, then delete ${from}.`);
  if (kind === "linked") log(`tern-awui: ${from} is a link to ${realpathSync(from)}; left in place and still used`);
  if (kind !== "move") return;
  if (dryRun) return log(`[dry-run] move ${from} to ${to}, linking the old path to it`);
  try {
    renameSync(from, to);
  } catch (e) {
    return log(`tern-awui: could not move ${from} to ${to} (${reason(e)}); still using ${from}`);
  }
  try {
    link(to, from);
  } catch (e) {
    try {
      renameSync(to, from);
    } catch (back) {
      return log(`tern-awui: moved ${from} to ${to} but could not link the old path (${reason(e)}) nor move it back (${reason(back)}); using ${to}: /restart omp sessions started before this`);
    }
    return log(`tern-awui: could not link ${from} to ${to} (${reason(e)}); moved it back and still using ${from}`);
  }
  log(`tern-awui: moved ${from} to ${to}, leaving a link at the old path`);
}

/** omp's root folder, as omp's resolver (pi-utils `dirs.ts`) places it: ~/<`$PI_CONFIG_DIR` or `.omp`>. */
export function ompRoot(env: Env, home: string): string {
  return join(home, env.PI_CONFIG_DIR || ".omp");
}

/** omp's agent folder (settings, sessions): `$PI_CODING_AGENT_DIR`, else `<ompRoot>/agent`. */
export function ompAgentDir(env: Env, home: string): string {
  return env.PI_CODING_AGENT_DIR ? resolve(env.PI_CODING_AGENT_DIR) : join(ompRoot(env, home), "agent");
}

/**
 * omp's data directory: `sessions/`, `blobs/` and `history.db`. `$TERN_AWUI_OMP_DIR` overrides.
 * Otherwise as omp's own resolver (pi-utils `dirs.ts`, DirResolver) places its "data" files:
 * the agent dir is `$PI_CODING_AGENT_DIR`, else ~/<`$PI_CONFIG_DIR` or `.omp`>/agent; with the
 * default agent dir on Linux and macOS, `$XDG_DATA_HOME/omp` takes over once it exists (omp's
 * XDG migration). Windows always uses the agent dir. Named profiles (`OMP_PROFILE`) are not
 * followed. Only the Linux path has been run; macOS and Windows follow omp's source, unverified.
 */
export function ompDataDir(env: Env, home: string, platform: NodeJS.Platform, exists: (path: string) => boolean = existsSync): string {
  if (env.TERN_AWUI_OMP_DIR) return resolve(env.TERN_AWUI_OMP_DIR);
  const defaultAgent = join(ompRoot(env, home), "agent");
  const agent = ompAgentDir(env, home);
  if (agent === defaultAgent && (platform === "linux" || platform === "darwin") && env.XDG_DATA_HOME) {
    const xdg = join(env.XDG_DATA_HOME, "omp");
    if (exists(xdg)) return xdg;
  }
  return agent;
}

/**
 * Where install.ts puts the omp extension: `extensions/tern-mobile.ts` under `$TERN_AWUI_OMP_DIR`,
 * else under ~/.omp/agent (not the XDG data folder).
 */
export function installedExtension(env: Env, home: string): string {
  return join(env.TERN_AWUI_OMP_DIR ? resolve(env.TERN_AWUI_OMP_DIR) : join(home, ".omp", "agent"), "extensions", "tern-mobile.ts");
}

/**
 * Tern's notes (`note:<id>` → `<dir>/<id>.md`); `$TERN_AWUI_NOTES_DIR` overrides. Linux:
 * `$XDG_STATE_HOME/tern/notes`, else ~/.local/state/tern/notes (verified). macOS and Windows are
 * read off the tern binary's directory lookup (Application Support, %LOCALAPPDATA%, an app
 * folder named "Tern"), not run: unverified.
 */
export function ternNotesDir(env: Env, home: string, platform: NodeJS.Platform): string {
  if (env.TERN_AWUI_NOTES_DIR) return resolve(env.TERN_AWUI_NOTES_DIR);
  if (platform === "darwin") return join(home, "Library", "Application Support", "Tern", "notes");
  if (platform === "win32") return join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "Tern", "notes");
  const state = env.XDG_STATE_HOME && isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : join(home, ".local", "state");
  return join(state, "tern", "notes");
}

/** Claude Code's files (`history.jsonl`, `projects/`): `$CLAUDE_CONFIG_DIR`, else ~/.claude, on every OS. */
export function claudeDir(env: Env, home: string): string {
  return env.CLAUDE_CONFIG_DIR ? resolve(env.CLAUDE_CONFIG_DIR) : join(home, ".claude");
}

/** Codex's files (`history.jsonl`, `session_index.jsonl`, `sessions/`): `$CODEX_HOME`, else ~/.codex, on every OS. */
export function codexDir(env: Env, home: string): string {
  return env.CODEX_HOME ? resolve(env.CODEX_HOME) : join(home, ".codex");
}

/** A Nerd Font glyph for a file block: Tern's notes, Markdown files, anything else. */
export function docIcon(path: string, note: boolean): string {
  if (note) return "\u{F039B}"; // md-note_outline
  return /\.(md|markdown)$/i.test(path) ? "\u{F0354}" /* md-language_markdown */ : "\u{F0219}"; // md-file_document
}
