import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * `scripts/cache-report.mjs` ships and its numbers are quoted in the docs, so its
 * split between provider and delegation sessions is pinned here rather than
 * trusted: both Pi transcript layouts, the dedupe, and the exclusion rules.
 */

const SCRIPT = fileURLToPath(
  new URL("../scripts/cache-report.mjs", import.meta.url),
);
const SYSTEM_PREVIEW =
  "<system_instructions>\n<pi_acp_runtime>You are running as the model behind Pi.\n";

interface Totals {
  sessions: number;
  input: number;
  cached: number;
  uncached: number;
  output: number;
  hitRate: number;
}

interface Report {
  sources: {
    vibeRoot: string;
    piDir: string;
    piTranscripts: number;
    providerContextTokens: number;
  };
  provider: Totals;
  delegation: Totals;
  all: Totals;
}

interface Roots {
  dir: string;
  vibeRoot: string;
  piDir: string;
}

function roots(): Roots {
  const dir = mkdtempSync(join(tmpdir(), "pi-vibe-cache-report-"));
  const vibeRoot = join(dir, "vibe", "logs", "session", "unified");
  const piDir = join(dir, "pi", "sessions");
  mkdirSync(vibeRoot, { recursive: true });
  mkdirSync(piDir, { recursive: true });
  return { dir, vibeRoot, piDir };
}

/** A Vibe session directory as the agent writes it. */
function seedVibeSession(
  vibeRoot: string,
  id: string,
  options: {
    preview: string;
    input: number;
    cached: number;
    output?: number;
    context?: number;
    start?: string;
  },
): void {
  const dir = join(vibeRoot, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "listing-summary.json"),
    JSON.stringify({
      entry: {
        session: {
          id,
          preview: options.preview,
          tokenUsage: {
            inputTokens: options.input,
            cachedInputTokens: options.cached,
            outputTokens: options.output ?? 0,
          },
        },
      },
    }),
  );
  writeFileSync(
    join(dir, "meta.json"),
    JSON.stringify({
      context_tokens: options.context ?? 0,
      start_time: options.start ?? "2026-12-20T10:00:00.000Z",
      end_time: "2026-12-20T10:05:00.000Z",
    }),
  );
}

/** One `vibe` tool result line as Pi writes it into a transcript. */
function seedTranscript(
  path: string,
  results: Array<{
    sessionId: string;
    input: number;
    cached: number;
    output?: number;
  }>,
): void {
  const lines = results.map((result, index) =>
    JSON.stringify({
      timestamp: `2026-12-20T10:0${index}:00.000Z`,
      message: {
        role: "toolResult",
        toolName: "vibe",
        details: {
          sessionId: result.sessionId,
          usage: {
            inputTokens: result.input,
            cachedReadTokens: result.cached,
            outputTokens: result.output ?? 0,
          },
        },
      },
    }),
  );
  writeFileSync(path, `${lines.join("\n")}\n`);
}

function run(
  fixture: Roots,
  args: string[] = ["--json"],
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      env: {
        ...process.env,
        VIBE_HOME: join(fixture.dir, "vibe"),
        PI_CODING_AGENT_SESSION_DIR: fixture.piDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("exit", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

function seedValidInputs(fixture: Roots): void {
  seedVibeSession(fixture.vibeRoot, "sess-provider", {
    preview: SYSTEM_PREVIEW,
    input: 100,
    cached: 90,
    context: 50,
  });
  seedTranscript(join(fixture.piDir, "top.jsonl"), [
    { sessionId: "sess-delegated", input: 50, cached: 40 },
  ]);
}

async function assertInputFailure(fixture: Roots, path: string): Promise<void> {
  const result = await run(fixture);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.ok(
    result.stderr.includes(path),
    `stderr did not identify ${path}: ${result.stderr}`,
  );
}

test("the report splits provider from delegation sessions and reads both transcript layouts", async () => {
  const fixture = roots();
  try {
    // One Pi provider session, one Pi session that was also delegated through the
    // `vibe` tool, one session started outside Pi, and one with no input at all.
    seedVibeSession(fixture.vibeRoot, "sess-provider", {
      preview: SYSTEM_PREVIEW,
      input: 1000,
      cached: 900,
      output: 10,
      context: 500,
    });
    seedVibeSession(fixture.vibeRoot, "sess-delegated", {
      preview: SYSTEM_PREVIEW,
      input: 300,
      cached: 260,
      output: 5,
      context: 100,
    });
    seedVibeSession(fixture.vibeRoot, "sess-cli", {
      preview: "explain this code",
      input: 400,
      cached: 0,
    });
    seedVibeSession(fixture.vibeRoot, "sess-zero", {
      preview: SYSTEM_PREVIEW,
      input: 0,
      cached: 0,
    });

    // Delegation results live either at the top level or grouped by encoded
    // project path; missing the nested layout used to count every delegation as a
    // provider session.
    seedTranscript(join(fixture.piDir, "top.jsonl"), [
      { sessionId: "sess-delegated", input: 100, cached: 80 },
      { sessionId: "sess-delegated", input: 300, cached: 260 },
    ]);
    const nested = join(fixture.piDir, "-home-someone-project");
    mkdirSync(nested, { recursive: true });
    seedTranscript(join(nested, "nested.jsonl"), [
      { sessionId: "sess-nested", input: 50, cached: 25 },
    ]);
    // A merged or copied transcript can list a result below the cumulative one
    // already seen. The cumulative total is the largest, not the last read.
    seedTranscript(join(fixture.piDir, "merged.jsonl"), [
      { sessionId: "sess-merged", input: 200, cached: 180 },
      { sessionId: "sess-merged", input: 150, cached: 120 },
    ]);

    const result = await run(fixture);
    assert.equal(result.code, 0, result.stderr);
    const report = JSON.parse(result.stdout) as Report;

    assert.equal(
      report.sources.piTranscripts,
      3,
      "a transcript layout was not read",
    );
    assert.equal(
      report.provider.sessions,
      1,
      "the provider bucket holds the wrong sessions",
    );
    assert.equal(report.provider.input, 1000);
    assert.equal(report.provider.hitRate, 0.9);
    assert.equal(report.sources.providerContextTokens, 500);

    // The cumulative usage is the largest result, not the sum and not the last.
    assert.equal(report.delegation.sessions, 3);
    assert.equal(report.delegation.input, 550);
    assert.equal(report.delegation.cached, 465);

    assert.equal(report.all.sessions, 4);
    assert.equal(report.all.input, 1550);
    assert.equal(report.all.uncached, 185);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("the report refuses to print a zero row when Pi's transcripts are missing", async () => {
  // Without them every delegation session is misread as a provider session.
  const fixture = roots();
  try {
    seedVibeSession(fixture.vibeRoot, "sess-provider", {
      preview: SYSTEM_PREVIEW,
      input: 10,
      cached: 9,
    });
    const result = await run(fixture);
    assert.equal(
      result.code,
      1,
      "an empty Pi session directory was reported as a result",
    );
    assert.match(result.stderr, /PI_CODING_AGENT_SESSION_DIR/);
    assert.equal(result.stdout, "");
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("the report exits when there is no Vibe log to measure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-vibe-cache-report-"));
  try {
    const piDir = join(dir, "pi");
    mkdirSync(piDir, { recursive: true });
    seedTranscript(join(piDir, "top.jsonl"), [
      { sessionId: "x", input: 1, cached: 0 },
    ]);
    const result = await run({ dir, vibeRoot: join(dir, "absent"), piDir });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /No Vibe session log/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fails before printing totals for malformed relevant transcript JSON", async () => {
  const fixture = roots();
  try {
    seedValidInputs(fixture);
    const path = join(fixture.piDir, "top.jsonl");
    writeFileSync(path, '{"toolName": "vibe", broken}\n');
    await assertInputFailure(fixture, path);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("ignores failed Vibe tool results without usage", async () => {
  const fixture = roots();
  try {
    seedValidInputs(fixture);
    const path = join(fixture.piDir, "top.jsonl");
    const failed = {
      message: {
        role: "toolResult",
        toolName: "vibe",
        isError: true,
        details: {},
      },
    };
    writeFileSync(path, `${JSON.stringify(failed)}\n`, { flag: "a" });
    const result = await run(fixture);
    assert.equal(result.code, 0, result.stderr);
    const report = JSON.parse(result.stdout) as Report;
    assert.equal(report.delegation.sessions, 1);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("ignores malformed non-Vibe lines and directories without summaries", async () => {
  const fixture = roots();
  try {
    seedValidInputs(fixture);
    writeFileSync(
      join(fixture.piDir, "irrelevant.jsonl"),
      '{"toolName":"other",broken}\n',
    );
    mkdirSync(join(fixture.vibeRoot, "not-a-session"));
    const result = await run(fixture);
    assert.equal(result.code, 0, result.stderr);
    const report = JSON.parse(result.stdout) as Report;
    assert.equal(report.sources.piTranscripts, 2);
    assert.equal(report.provider.sessions, 1);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("fails before printing totals for an invalid provider summary", async () => {
  const fixture = roots();
  try {
    seedValidInputs(fixture);
    const path = join(
      fixture.vibeRoot,
      "sess-provider",
      "listing-summary.json",
    );
    writeFileSync(path, "{broken\n");
    await assertInputFailure(fixture, path);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("fails before printing totals for an unreadable provider summary", async () => {
  const fixture = roots();
  try {
    seedValidInputs(fixture);
    const path = join(
      fixture.vibeRoot,
      "sess-provider",
      "listing-summary.json",
    );
    rmSync(path);
    mkdirSync(path);
    await assertInputFailure(fixture, path);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("fails before printing totals for invalid provider metadata", async () => {
  const fixture = roots();
  try {
    seedValidInputs(fixture);
    const path = join(fixture.vibeRoot, "sess-provider", "meta.json");
    writeFileSync(path, "{broken\n");
    await assertInputFailure(fixture, path);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("fails before printing totals for unreadable provider metadata", async () => {
  const fixture = roots();
  try {
    seedValidInputs(fixture);
    const path = join(fixture.vibeRoot, "sess-provider", "meta.json");
    rmSync(path);
    mkdirSync(path);
    await assertInputFailure(fixture, path);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("fails before printing totals when included provider metadata is missing", async () => {
  const fixture = roots();
  try {
    seedValidInputs(fixture);
    const path = join(fixture.vibeRoot, "sess-provider", "meta.json");
    rmSync(path);
    await assertInputFailure(fixture, path);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("--top 0 prints the totals without either session list", async () => {
  const fixture = roots();
  try {
    seedVibeSession(fixture.vibeRoot, "sess-provider", {
      preview: SYSTEM_PREVIEW,
      input: 10_000,
      cached: 1_000,
      context: 100,
    });
    seedTranscript(join(fixture.piDir, "top.jsonl"), [
      { sessionId: "sess-delegated", input: 50, cached: 0 },
    ]);
    const result = await run(fixture, ["--top", "0"]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^provider\s+sessions=/m);
    assert.doesNotMatch(
      result.stdout,
      /uncached tokens beyond one final context/,
    );
    assert.doesNotMatch(result.stdout, /Lowest-hit sessions/);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});
