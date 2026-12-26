/**
 * Verified Mistral Vibe `agentInfo.version` values for ACP prompt-result usage.
 *
 * ACP documents `PromptResponse.usage` as *this turn alone*; `vibe-acp` 3.2.0
 * changed to report it that way (mistralai/mistral-vibe#1447), while 3.1.x
 * echoed session-cumulative totals. The `usage_update` meta is cumulative in
 * both. An unverified version is never trusted blindly: reconciliation is
 * shape-based, and the version is flagged instead of assumed.
 *
 * Verified sets:
 * - per-turn delta: 3.2.0 (#1447), 3.2.1 (vibe/acp/agent.py `_usage` subtracts
 *   the prompt-start counters), 3.2.4, 3.2.7, 3.2.8, and 3.2.9 (same `_usage`
 *   implementation).
 * - cumulative totals: 3.1.5 (measured on a live two-turn session).
 */
export const PER_TURN_USAGE_VERSIONS: ReadonlySet<string> = new Set([
  "3.2.0",
  "3.2.1",
  "3.2.4",
  "3.2.7",
  "3.2.8",
  "3.2.9",
]);
export const CUMULATIVE_USAGE_VERSIONS: ReadonlySet<string> = new Set([
  "3.1.5",
]);

export type PromptUsageFormat = "per_turn_delta" | "cumulative" | "unknown";

export function classifyPromptUsageFormat(
  agentVersion: string | undefined,
): PromptUsageFormat {
  if (typeof agentVersion !== "string") {
    return "unknown";
  }
  const normalized = agentVersion.trim();
  if (PER_TURN_USAGE_VERSIONS.has(normalized)) {
    return "per_turn_delta";
  }
  if (CUMULATIVE_USAGE_VERSIONS.has(normalized)) {
    return "cumulative";
  }
  return "unknown";
}

export function isVerifiedUsageVersion(
  agentVersion: string | undefined,
): boolean {
  return classifyPromptUsageFormat(agentVersion) !== "unknown";
}

export interface UsageVersionInfo {
  agentVersion?: string;
  format: PromptUsageFormat;
  verified: boolean;
  /** Semantics assumed for an unknown version; reconciliation stays shape-based. */
  assumed?: "per-turn-delta";
}

export function usageVersionInfo(
  agentVersion: string | undefined,
): UsageVersionInfo {
  const format = classifyPromptUsageFormat(agentVersion);
  const version = typeof agentVersion === "string" ? agentVersion.trim() : "";
  return {
    ...(version ? { agentVersion: version } : {}),
    format,
    verified: format !== "unknown",
    ...(format === "unknown" ? { assumed: "per-turn-delta" as const } : {}),
  };
}

/** One `/vibe` status line naming the agent's usage format and verification state. */
export function formatUsageVersionLine(
  agentVersion: string | undefined,
): string {
  const info = usageVersionInfo(agentVersion);
  if (info.verified) {
    const semantics =
      info.format === "per_turn_delta"
        ? "per-turn delta"
        : "session-cumulative totals";
    return `usage format: ${semantics} (vibe-acp ${info.agentVersion} verified)`;
  }
  const label = info.agentVersion ?? "unknown";
  return (
    `usage format: unverified (vibe-acp ${label} not in verified set; ` +
    "counters reconciled by shape, assumed per-turn delta)"
  );
}
