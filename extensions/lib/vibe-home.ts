import { randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  type FSWatcher,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  watch,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { patchConfigAutoCompactThreshold } from "./compaction.js";
import { readEnvVar } from "./env.js";

/**
 * Private per-worker `VIBE_HOME` staging.
 *
 * Vibe writes model and thinking changes back to `$VIBE_HOME/config.toml`.
 * Running each ACP worker (and each discovery/doctor probe) against a staged
 * private `VIBE_HOME` keeps the user's `~/.vibe/config.toml` untouched even if
 * Pi crashes or runs concurrent sessions, while still honoring the user's
 * configured providers, auth, and persisted session logs.
 */

export interface StagedVibeHome {
  /** Absolute path to the private staged `VIBE_HOME` directory. */
  readonly path: string;
  /** Resolved source Vibe home that this staged directory mirrored. */
  readonly sourceHome: string;
  /** Remove the staged directory without touching any symlinked source files. */
  dispose(): void;
}

export interface StageVibeHomeOptions {
  env?: NodeJS.ProcessEnv;
  sourceHome?: string;
  /**
   * Link `$STAGED/logs/session` to `$SOURCE/logs/session` so `session/load`
   * across Pi restarts and `cache-report` continue to see the session logs.
   * Defaults to `true`; probes pass `false` so they leave no session logs.
   */
  shareSessions?: boolean;
  /** Active model alias to patch `auto_compact_threshold` for in staged `config.toml`. */
  model?: string;
  /** Maximum `auto_compact_threshold` to stage so Pi compacts before Vibe does. */
  autoCompactThreshold?: number;
}

export interface BuildStagedVibeEnvOptions {
  baseEnv?: NodeJS.ProcessEnv;
  stagedHome: string;
  mode: "provider" | "probe" | "delegation";
  /** True when Pi's MCP tool bridge is active on a provider session. */
  bridge?: boolean;
  /** True when Vibe's native tools are disabled via the bundled `pi-bridge` profile. */
  bridgeOnly?: boolean;
}

/**
 * Files copied into the staged home as private `0600` regular files:
 * - `config.toml`: Vibe mutates it when switching model/thinking.
 * - `oidc_tokens.json`, `mcp_oauth_tokens.json`, and
 *   `oidc_tokens.sealed.json`: Vibe's `FileTokenStore` opens token files with
 *   `O_NOFOLLOW` and rejects symlinks on POSIX. On Windows the keyring holds
 *   only the shared AES key (`cli-oidc:v1:key`) while OIDC tokens are
 *   encrypted into `oidc_tokens.sealed.json` with a constant AAD, so the sealed
 *   file is not bound to its path and copying it into the staged home keeps
 *   the signed-in session.
 */
const COPIED_FILES = [
  "config.toml",
  "oidc_tokens.json",
  "oidc_tokens.sealed.json",
  "mcp_oauth_tokens.json",
] as const;

/**
 * Copied token-store files kept equal to the source home while a staged home exists.
 *
 * Vibe rotates refresh tokens, so a copy that refreshes leaves every other copy with a rejected token, and Vibe
 * then deletes that copy's sign-in. A change in the staged home is therefore written to the source home at once, and
 * a change at the source, such as a new login or another worker's refresh, replaces the staged copy. The source wins
 * when both changed, and a file missing at the source is never recreated, so a logout stays a logout.
 */
const TOKEN_FILES = [
  "oidc_tokens.json",
  "oidc_tokens.sealed.json",
  "mcp_oauth_tokens.json",
] as const;

/**
 * Vibe's lock around an OIDC refresh with the file store. Vibe places it beside the token file and opens it through
 * symlinks, so linking it makes all homes refresh one at a time.
 */
const OIDC_REFRESH_LOCK = ".oidc_tokens.json.refresh.lock";

/**
 * Files symlinked into the staged home without reading their contents:
 * - `.env`: API key file; stat-only symlink so credential bytes are never copied.
 * - `auth_mechanism.json`, `trusted_folders.toml`, and startup caches.
 */
const SYMLINKED_FILES = [
  ".env",
  "auth_mechanism.json",
  "trusted_folders.toml",
  "model_catalog_cache.json",
  "whoami_cache.json",
  "managed_config_cache.json",
] as const;

/**
 * Resolve the user's Vibe home the same way Vibe does: `$VIBE_HOME` when set
 * and non-empty (expanding a leading `~`), `~/.vibe` otherwise.
 */
export function resolveVibeHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = readEnvVar(env, "VIBE_HOME")?.trim();
  const home = readEnvVar(env, "HOME")?.trim() || homedir();
  if (configured) {
    return resolve(expandHome(configured, home));
  }
  return join(home, ".vibe");
}

function expandHome(target: string, home: string): string {
  if (target === "~") {
    return home;
  }
  if (target.startsWith("~/") || target.startsWith("~\\")) {
    return join(home, target.slice(2));
  }
  return target;
}

function tryChmod(target: string, mode: number): void {
  try {
    chmodSync(target, mode);
  } catch {
    // Windows and some virtual filesystems do not support POSIX chmod.
  }
}

function isReadableFile(target: string): boolean {
  try {
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

function readIfFile(target: string): Buffer | undefined {
  return isReadableFile(target) ? readFileSync(target) : undefined;
}

function replacePrivateFile(target: string, content: Buffer): void {
  const temp = join(
    dirname(target),
    `.${basename(target)}.${process.pid}.${randomUUID()}.tmp`,
  );
  try {
    writeFileSync(temp, content, { mode: 0o600 });
    tryChmod(temp, 0o600);
    renameSync(temp, target);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

function linkRefreshLock(sourceHome: string, stagedPath: string): void {
  if (process.platform === "win32") {
    return;
  }
  try {
    const lock = join(sourceHome, OIDC_REFRESH_LOCK);
    writeFileSync(lock, "", { flag: "a", mode: 0o600 });
    symlinkSync(lock, join(stagedPath, OIDC_REFRESH_LOCK));
  } catch {
    // Best-effort: without the shared lock, Vibe still reloads a token that another home refreshed.
  }
}

/** Keep the token files of a staged home and its source equal until `stop()`, which syncs once more. */
function syncTokens(
  sourceHome: string,
  stagedPath: string,
  synced: Map<string, Buffer>,
): { stop(): void } {
  const sync = (name: string): void => {
    try {
      const sourceFile = join(sourceHome, name);
      const source = readIfFile(sourceFile);
      if (!source) {
        return;
      }
      const last = synced.get(name);
      const stagedFile = join(stagedPath, name);
      if (!last || !source.equals(last)) {
        replacePrivateFile(stagedFile, source);
        synced.set(name, source);
        return;
      }
      const staged = readIfFile(stagedFile);
      if (!staged || staged.equals(last)) {
        return;
      }
      replacePrivateFile(sourceFile, staged);
      synced.set(name, staged);
    } catch {
      // Best-effort: the next change or dispose tries again.
    }
  };
  const syncAll = (): void => TOKEN_FILES.forEach(sync);

  const watchers: FSWatcher[] = [];
  for (const home of [sourceHome, stagedPath]) {
    try {
      const watcher = watch(home, { persistent: false }, (_event, name) => {
        if (name === null) {
          syncAll();
        } else if ((TOKEN_FILES as readonly string[]).includes(name)) {
          sync(name);
        }
      });
      watcher.on("error", () => watcher.close());
      watchers.push(watcher);
    } catch {
      // Without a watcher, tokens still sync on dispose.
    }
  }
  // Catches a change made between the copy and the watchers.
  syncAll();
  return {
    stop() {
      for (const watcher of watchers) {
        watcher.close();
      }
      syncAll();
    },
  };
}

/**
 * Create an isolated `0700` Vibe home directory mirrored from `sourceHome`.
 *
 * The caller owns `dispose()` and should invoke it when the child process exits.
 */
export function stageVibeHome(
  options: StageVibeHomeOptions = {},
): StagedVibeHome {
  const sourceHome = options.sourceHome
    ? resolve(options.sourceHome)
    : resolveVibeHome(options.env ?? process.env);
  const stagedPath = mkdtempSync(join(tmpdir(), "pi-vibe-home-"));
  tryChmod(stagedPath, 0o700);
  const syncedTokens = new Map<string, Buffer>();

  try {
    if (existsSync(sourceHome)) {
      for (const name of COPIED_FILES) {
        const src = join(sourceHome, name);
        if (!isReadableFile(src)) {
          continue;
        }
        const dst = join(stagedPath, name);
        copyFileSync(src, dst);
        tryChmod(dst, 0o600);
        if ((TOKEN_FILES as readonly string[]).includes(name)) {
          syncedTokens.set(name, readFileSync(dst));
        }
      }

      linkRefreshLock(sourceHome, stagedPath);

      for (const name of SYMLINKED_FILES) {
        const src = join(sourceHome, name);
        if (!existsSync(src)) {
          continue;
        }
        try {
          symlinkSync(src, join(stagedPath, name));
        } catch {
          // Best-effort: skip if symlinks are unavailable on this filesystem.
        }
      }

      if (options.shareSessions !== false) {
        const sourceSessionLogs = join(sourceHome, "logs", "session");
        try {
          mkdirSync(sourceSessionLogs, { recursive: true });
          const stagedLogs = join(stagedPath, "logs");
          mkdirSync(stagedLogs, { recursive: true });
          tryChmod(stagedLogs, 0o700);
          symlinkSync(
            sourceSessionLogs,
            join(stagedLogs, "session"),
            process.platform === "win32" ? "junction" : "dir",
          );
        } catch {
          // Fall back to private session logs inside the staged directory.
        }
      }
    }

    if (options.model && options.autoCompactThreshold) {
      const configPath = join(stagedPath, "config.toml");
      const current = existsSync(configPath)
        ? readFileSync(configPath, "utf8")
        : "";
      const patched = patchConfigAutoCompactThreshold(
        current,
        options.model,
        options.autoCompactThreshold,
      );
      if (patched !== current) {
        writeFileSync(configPath, patched, "utf8");
        tryChmod(configPath, 0o600);
      }
    }
  } catch (error) {
    rmSync(stagedPath, { recursive: true, force: true });
    throw error;
  }

  const tokens = syncTokens(sourceHome, stagedPath, syncedTokens);

  let disposed = false;
  return {
    path: stagedPath,
    sourceHome,
    dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      tokens.stop();
      try {
        rmSync(stagedPath, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup on shutdown.
      }
    },
  };
}

/**
 * Build the child-process environment for a staged `VIBE_HOME`, pinning
 * isolation flags appropriate to the launch mode while preserving auth,
 * OS keyring access, and caller-supplied `VIBE_DEFAULT_AGENT` / `VIBE_AGENT_PATHS`.
 */
export function buildStagedVibeEnv(
  options: BuildStagedVibeEnvOptions,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...process.env, ...options.baseEnv };
  // Drop any case-variant of VIBE_HOME before setting the staged path.
  for (const key of Object.keys(merged)) {
    if (key.toUpperCase() === "VIBE_HOME" && key !== "VIBE_HOME") {
      delete merged[key];
    }
  }

  merged.VIBE_HOME = options.stagedHome;
  merged.VIBE_ENABLE_UPDATE_CHECKS = "false";
  merged.VIBE_ENABLE_AUTO_UPDATE = "false";
  merged.VIBE_ENABLE_TELEMETRY = "false";
  merged.VIBE_SESSION_LOGGING__GENERATE_TITLES = "false";

  if (options.mode === "probe") {
    merged.VIBE_SESSION_LOGGING__ENABLED = "false";
    merged.VIBE_INCLUDE_PROJECT_CONTEXT = "false";
    merged.VIBE_ENABLE_MCP = "false";
    merged.VIBE_ENABLE_CONNECTORS = "false";
  } else if (options.mode === "provider") {
    if (options.bridge !== false) {
      // Pi already supplies project instructions (AGENTS.md, skills, cwd) in the system prompt.
      merged.VIBE_INCLUDE_PROJECT_CONTEXT = "false";
      merged.VIBE_INCLUDE_COMMIT_SIGNATURE = "false";
    }
    if (options.bridgeOnly) {
      merged.VIBE_ENABLE_SUBAGENTS = "false";
      merged.VIBE_ENABLE_BACKGROUND_PROCESSES = "false";
      merged.VIBE_ENABLE_CONNECTORS = "false";
    }
  }

  return merged;
}
