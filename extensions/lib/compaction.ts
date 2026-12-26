import { AcpError } from "./acp-client.js";
import type { AcpSessionUpdate } from "./protocol.js";

/**
 * Pi-first compaction helpers.
 *
 * Vibe's default `auto_compact_threshold` sits well below the model's context
 * window (`min(256_000, window - 60_000)`), which causes Vibe to compact its
 * internal history silently before Pi does — diverging from Pi's transcript.
 *
 * Two layers keep Pi in charge of compaction:
 * 1. Raise Vibe's `auto_compact_threshold` in the staged `config.toml` to the
 *    maximum Vibe permits (`window - min(24_000, ceil(window / 4))`).
 * 2. If Vibe still starts internal compaction (or fails compaction with ACP
 *    code `-31006`), cancel the turn, drop the tainted Vibe session, and report
 *    a context-overflow error that Pi's `isContextOverflow()` recognizes so Pi
 *    compacts its own transcript and retries on a fresh Vibe session.
 */

const VIBE_MIN_CONTEXT_WINDOW = 13_334;
const VIBE_SUMMARY_HEADROOM_CAP = 24_000;
const VIBE_COMPACTION_FAILED_CODE = -31006;

/**
 * Error message emitted when Vibe attempts internal compaction.
 *
 * Matches `@earendil-works/pi-ai`'s `isContextOverflow()` (`/context window exceeded/i`)
 * without matching any `NON_OVERFLOW_PATTERNS`, so Pi runs its own compaction
 * and retries against a fresh Vibe session.
 */
export const VIBE_COMPACTION_OVERFLOW_MESSAGE =
  "Context window exceeded: Vibe attempted internal compaction; compact in Pi to continue.";

const COMPACTION_TITLE_RE =
  /^(?:compacting conversation history|compacted conversation history|compaction failed)\b/i;

/**
 * Compute the highest `auto_compact_threshold` Vibe accepts for `contextWindow`,
 * matching Vibe's `threshold_bounds()` (`window - min(24_000, ceil(window / 4))`).
 * Returns `undefined` when `contextWindow` is missing or below Vibe's minimum.
 */
export function maxVibeAutoCompactThreshold(
  contextWindow: number | undefined,
): number | undefined {
  if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow)) {
    return undefined;
  }
  const window = Math.trunc(contextWindow);
  if (window < VIBE_MIN_CONTEXT_WINDOW) {
    return undefined;
  }
  const headroom = Math.min(VIBE_SUMMARY_HEADROOM_CAP, Math.ceil(window / 4));
  return window - headroom;
}

/** Escape a string for a TOML basic quoted string (`"..."`). */
function tomlQuote(value: string): string {
  return JSON.stringify(value);
}

/**
 * Patch `auto_compact_threshold` for `modelAlias` in a staged `config.toml`.
 *
 * Appends a sparse `[[models]]` override block (which Vibe merges onto its
 * built-in or user-defined model by `alias`). If the file already ends without
 * a newline, one is added first.
 */
export function patchConfigAutoCompactThreshold(
  toml: string,
  modelAlias: string,
  threshold: number,
): string {
  const alias = modelAlias.trim();
  const safeThreshold = Math.trunc(threshold);
  if (!alias || !Number.isFinite(safeThreshold) || safeThreshold <= 0) {
    return toml;
  }

  const prefix =
    toml.length === 0 ? "" : toml.endsWith("\n") ? `${toml}\n` : `${toml}\n\n`;
  return (
    `${prefix}[[models]]\n` +
    `alias = ${tomlQuote(alias)}\n` +
    `auto_compact_threshold = ${safeThreshold}\n`
  );
}

/**
 * Whether an ACP `session/update` signals that Vibe started or ran internal
 * conversation compaction.
 */
export function isVibeCompactionUpdate(update: AcpSessionUpdate): boolean {
  if (
    update.sessionUpdate !== "tool_call" &&
    update.sessionUpdate !== "tool_call_update"
  ) {
    return false;
  }
  const meta = update._meta ?? update.fieldMeta;
  if (
    meta &&
    typeof meta === "object" &&
    meta.checkpoint_kind === "compaction"
  ) {
    return true;
  }
  const title = typeof update.title === "string" ? update.title.trim() : "";
  return title.length > 0 && COMPACTION_TITLE_RE.test(title);
}

/** Whether an error from `vibe-acp` represents a Vibe compaction failure. */
export function isVibeCompactionError(error: unknown): boolean {
  if (error instanceof AcpError && error.code === VIBE_COMPACTION_FAILED_CODE) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error ?? "");
  return (
    /\bcompaction failed\b/i.test(message) ||
    /\brun \/compact to summarize\b/i.test(message)
  );
}
