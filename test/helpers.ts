import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const FAKE_AGENT = fileURLToPath(
  new URL("./fake-agent.mjs", import.meta.url),
);
// A file:// URL, not a bare path: generated child modules import this, and on
// Windows an absolute path like D:\... is rejected by the ESM loader as a scheme.
const LOCK_MODULE = new URL(
  "../extensions/lib/session-lock.ts",
  import.meta.url,
).href;

export type FakeBehavior =
  | "normal"
  | "garbage"
  | "hang"
  | "exit-mid"
  | "exit-mid-after-output"
  | "exit-mid-after-tool"
  | "prompt-error"
  | "slow"
  | "slow-first"
  | "ask-fs"
  | "ask-always"
  | "ask-always-only"
  | "ask-permanent-only"
  | "ask-path"
  | "ask-unknown-tool"
  | "modes-only"
  | "hang-init"
  | "ignore-cancel"
  | "keepalive-updates"
  | "keepalive-forever"
  | "keepalive-sessionless"
  | "keepalive-permission"
  | "keepalive-abort"
  | "usage-partial"
  | "usage-split"
  | "config-stale"
  | "client-tools"
  | "client-tools-once"
  | "mcp-tool"
  | "mcp-tool-early-update"
  | "mcp-tool-parked-permission"
  | "no-close"
  | "load-fails"
  // Provider and tool behaviours: reasoning plus a tool call, no permission ask.
  | "provider-multi"
  | "provider-split-usage"
  | "provider-retry"
  | "provider-burst";

export interface FakeAgent {
  /** Spawn spec: run the fake agent under the test runner's own node. */
  command: string;
  args: string[];
  /** Scratch working directory, also the fake session's cwd. */
  dir: string;
  /** Report written by the fake agent when it exits. */
  report: () => FakeReport;
  cleanup: () => void;
}

export interface FakeReport {
  behavior: string;
  methods: string[];
  initialize: {
    clientInfo?: { name?: string; version?: string };
    clientCapabilities?: Record<string, unknown>;
    protocolVersion?: number;
  } | null;
  newSession: { cwd?: string; mcpServers?: unknown[] } | null;
  loadSession: {
    cwd?: string;
    sessionId?: string;
    mcpServers?: unknown[];
  } | null;
  /** Prompt texts this agent received, in order. */
  prompts: string[];
  /** Raw ACP prompt blocks, including inline images. */
  promptContents: Array<Array<Record<string, unknown>>>;
  configOptions: Array<{ configId: string; value: string }>;
  /** Mode ids received through the dedicated session/set_mode method. */
  modes: string[];
  permissionOutcomes: string[];
  cancelReceived: boolean;
  cancelCount: number;
  closeSession: boolean;
  /** Session ids the client opened, in order. */
  newSessionIds: string[];
  /** Session ids the client closed, in order. */
  closedSessionIds: string[];
  unexpectedClientMethods: Array<{
    method: string;
    error?: { code?: number } | null;
  }>;
  /** Client tools this client advertised at initialize. */
  clientCapabilities: Record<string, unknown> | null;
  /** Remote names the fake agent saw from the MCP bridge's tools/list. */
  mcpTools?: string[];
  /** Raw content returned by bridged MCP tools. */
  mcpResults?: Array<Array<Record<string, unknown>>>;
  /** Answers this client gave to the agent's fs and terminal requests. */
  clientToolResults: Array<{
    method: string;
    result?: Record<string, unknown> | null;
    error?: { code?: number; message?: string } | null;
  }>;
}

export function fakeAgent(behavior: FakeBehavior = "normal"): FakeAgent {
  const dir = mkdtempSync(join(tmpdir(), "pi-vibe-acp-"));
  const reportPath = join(dir, "report.json");
  return {
    command: process.execPath,
    args: [FAKE_AGENT, "--behavior", behavior, "--report", reportPath],
    dir,
    report: () => JSON.parse(readFileSync(reportPath, "utf8")) as FakeReport,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** Poll a condition instead of sleeping: a fixed wait is the flake. */
export async function waitFor(
  check: () => boolean,
  label: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) {
      return;
    }
    // eslint-disable-next-line no-await-in-loop -- Polling waits between checks.
    await delay(20);
  }
  throw new Error(`timed out waiting for ${label}`);
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Ask a separate process what it sees: claimable, or owned by whom. */
export async function claimOutside(
  sessionId: string,
): Promise<{ ok: boolean; reason?: string; owner?: { pid: number } }> {
  const source = [
    `import { claimSessionLock, releaseSessionLock } from ${JSON.stringify(LOCK_MODULE)};`,
    `const claim = claimSessionLock(${JSON.stringify(sessionId)});`,
    `process.stdout.write(JSON.stringify(claim) + "\\n");`,
    // A probe must not leave the claim it just took.
    `if (claim.ok) releaseSessionLock(${JSON.stringify(sessionId)});`,
    `process.exit(0);`,
  ].join("\n");
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk.toString("utf8");
  });
  await new Promise<void>((resolve) => {
    child.on("exit", () => resolve());
  });
  return JSON.parse(output.trim() || "{}") as {
    ok: boolean;
    reason?: string;
    owner?: { pid: number };
  };
}

/**
 * Claim a Vibe session from a separate process, the way a second Pi would.
 *
 * Only a real second process can stand in for one: the claim records the owning
 * pid and its start time, so an in-process fake could never look like another
 * owner.
 */
export async function holdClaimOutside(
  sessionId: string,
): Promise<{ pid: number; stop: () => Promise<void> }> {
  const source = [
    `import { claimSessionLock } from ${JSON.stringify(LOCK_MODULE)};`,
    `const claim = claimSessionLock(${JSON.stringify(sessionId)});`,
    `process.stdout.write(JSON.stringify(claim) + "\\n");`,
    `process.stdin.resume();`,
    `process.stdin.on("end", () => process.exit(0));`,
  ].join("\n");
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk.toString("utf8");
  });
  await waitFor(
    () => output.includes("\n"),
    `the helper process to report its claim (${output})`,
  );
  const claim = JSON.parse(output.trim()) as { ok?: boolean; reason?: string };
  if (claim.ok !== true) {
    child.kill("SIGKILL");
    throw new Error(
      `the helper process could not claim ${sessionId}: ${output.trim()}`,
    );
  }
  const exited = new Promise<void>((resolve) => {
    child.on("exit", () => resolve());
  });
  return {
    pid: child.pid ?? 0,
    stop: async () => {
      // Closing stdin asks it to leave; a process that ignores that is killed so
      // a failing assertion cannot leave a holder behind.
      child.stdin.end();
      const timer = setTimeout(() => child.kill("SIGKILL"), 2_000);
      await exited;
      clearTimeout(timer);
    },
  };
}

/**
 * Race a separate process for a claim and keep whatever it won until stopped.
 *
 * Unlike `holdClaimOutside` this reports a refusal instead of failing, which is
 * what a concurrency test needs: the losers must be counted, not hidden.
 */
export async function raceClaimOutside(sessionId: string): Promise<{
  pid: number;
  claim: { ok: boolean; reason?: string; owner?: { pid: number } };
  stop: () => Promise<void>;
}> {
  const source = [
    `import { claimSessionLock } from ${JSON.stringify(LOCK_MODULE)};`,
    `const claim = claimSessionLock(${JSON.stringify(sessionId)});`,
    `process.stdout.write(JSON.stringify(claim) + "\\n");`,
    `process.stdin.resume();`,
    `process.stdin.on("end", () => process.exit(0));`,
  ].join("\n");
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk.toString("utf8");
  });
  await waitFor(
    () => output.includes("\n"),
    `the racing process to report its claim (${output})`,
  );
  const claim = JSON.parse(output.trim()) as {
    ok: boolean;
    reason?: string;
    owner?: { pid: number };
  };
  const exited = new Promise<void>((resolve) => {
    child.on("exit", () => resolve());
  });
  return {
    pid: child.pid ?? 0,
    claim,
    stop: async () => {
      child.stdin.end();
      const timer = setTimeout(() => child.kill("SIGKILL"), 2_000);
      await exited;
      clearTimeout(timer);
    },
  };
}

/** Leave a claim behind from a process that has already exited. */
export async function leaveStaleClaimOutside(
  sessionId: string,
): Promise<number> {
  const source = [
    `import { claimSessionLock } from ${JSON.stringify(LOCK_MODULE)};`,
    `process.stdout.write(JSON.stringify(claimSessionLock(${JSON.stringify(sessionId)})) + "\\n");`,
    `process.exit(0);`,
  ].join("\n");
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk.toString("utf8");
  });
  await new Promise<void>((resolve) => {
    child.on("exit", () => resolve());
  });
  const claim = JSON.parse(output.trim() || "{}") as { ok?: boolean };
  if (claim.ok !== true) {
    throw new Error(
      `the helper process could not claim ${sessionId}: ${output.trim()}`,
    );
  }
  return child.pid ?? 0;
}
