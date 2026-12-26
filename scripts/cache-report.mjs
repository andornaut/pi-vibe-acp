#!/usr/bin/env node
/**
 * Measure prompt-cache hit rates of Vibe sessions launched by Pi.
 *
 * Provider sessions come from Vibe's own session log, where `listing-summary.json`
 * carries the complete cumulative `tokenUsage` (input and cached input tokens).
 * Delegation sessions come from Pi's transcript: each `vibe` tool result stores the
 * agent's session-cumulative `details.usage`, including `cachedReadTokens`.
 *
 * Provider turns in Pi's own message usage are context occupancy, not model-call
 * spend, so they cannot be used for this measurement.
 */
import {
  createReadStream,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const json = args.includes("--json");
const topIndex = args.indexOf("--top");
const wantedTop = topIndex >= 0 ? Number(args[topIndex + 1]) : Number.NaN;
const topN = Number.isFinite(wantedTop) ? Math.max(0, wantedTop) : 5;

const home = homedir();
const vibeRoot = process.env.VIBE_HOME
  ? join(resolve(process.env.VIBE_HOME), "logs", "session", "unified")
  : join(home, ".vibe", "logs", "session", "unified");
const piDir = process.env.PI_CODING_AGENT_SESSION_DIR
  ? resolve(process.env.PI_CODING_AGENT_SESSION_DIR)
  : join(home, ".pi", "agent", "sessions");

if (!existsSync(vibeRoot)) {
  console.error(`No Vibe session log at ${vibeRoot}`);
  process.exit(1);
}

/** Last cumulative usage per Vibe session id from Pi's `vibe` tool results. */
async function readDelegationSessions() {
  const sessions = new Map();
  const files = existsSync(piDir) ? transcriptFiles(piDir) : [];
  for (const file of files) {
    try {
      if (statSync(file).size > 256 * 1024 * 1024) {
        continue;
      }
      const lines = createInterface({
        input: createReadStream(file, { encoding: "utf8" }),
      });
      // eslint-disable-next-line no-await-in-loop -- Lines arrive as a stream.
      for await (const line of lines) {
        if (!line.includes('"toolName":"vibe"')) {
          continue;
        }
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }
        const message = entry.message;
        if (message?.role !== "toolResult" || message.toolName !== "vibe") {
          continue;
        }
        const sessionId = message.details?.sessionId;
        const usage = message.details?.usage;
        if (!sessionId || !usage) {
          continue;
        }
        const input = usage.inputTokens ?? 0;
        const cached = usage.cachedReadTokens ?? 0;
        const current = sessions.get(sessionId);
        if (!current || input >= current.input) {
          sessions.set(sessionId, {
            input,
            cached,
            output: usage.outputTokens ?? 0,
            at: entry.timestamp ?? message.timestamp ?? "",
          });
        }
      }
    } catch {
      // Best-effort measurement; an unreadable transcript is skipped.
    }
  }
  return { sessions, transcripts: files.length };
}

/**
 * Pi keeps a transcript either directly in the session dir or one level down,
 * grouped by encoded project path, so both layouts have to be walked. Missing
 * one of them silently reattributes every delegation session to the provider
 * bucket, which is why an empty result is an error rather than a zero row.
 */
function transcriptFiles(root) {
  const files = [];
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    try {
      if (statSync(path).isDirectory()) {
        for (const nested of readdirSync(path)) {
          if (nested.endsWith(".jsonl")) {
            files.push(join(path, nested));
          }
        }
      } else if (name.endsWith(".jsonl")) {
        files.push(path);
      }
    } catch {
      // An unreadable entry is skipped like an unreadable transcript.
    }
  }
  return files;
}

function readProviderSessions(delegationIds) {
  const sessions = [];
  for (const name of readdirSync(vibeRoot)) {
    const dir = join(vibeRoot, name);
    let summary;
    try {
      summary = JSON.parse(
        readFileSync(join(dir, "listing-summary.json"), "utf8"),
      );
    } catch {
      continue;
    }
    const session = summary.entry?.session;
    if (!session) {
      continue;
    }
    const preview = session.preview ?? "";
    if (!preview.startsWith("<system_instructions>")) {
      continue;
    }
    if (delegationIds.has(session.id ?? name)) {
      continue;
    }
    const usage = session.tokenUsage ?? {};
    const meta = (() => {
      try {
        return JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
      } catch {
        return {};
      }
    })();
    const input = usage.inputTokens ?? 0;
    const cached = usage.cachedInputTokens ?? 0;
    if (!input) {
      continue;
    }
    sessions.push({
      id: session.id ?? name,
      input,
      cached,
      output: usage.outputTokens ?? 0,
      context: meta.context_tokens ?? 0,
      start: meta.start_time ?? "",
      end: meta.end_time ?? "",
    });
  }
  return sessions;
}

function totals(rows) {
  const input = rows.reduce((sum, row) => sum + row.input, 0);
  const cached = rows.reduce((sum, row) => sum + row.cached, 0);
  const output = rows.reduce((sum, row) => sum + row.output, 0);
  return {
    sessions: rows.length,
    input,
    cached,
    uncached: Math.max(0, input - cached),
    output,
    hitRate: input ? cached / input : 0,
  };
}

function recent(rows, days) {
  const cutoff = Date.now() - days * 86_400_000;
  return rows.filter((row) => {
    if (!row.at && !row.end) {
      return false;
    }
    const value = Date.parse(row.at || row.end);
    return Number.isFinite(value) && value >= cutoff;
  });
}

function printTotals(label, t, contextTokens) {
  const rate = `${(t.hitRate * 100).toFixed(3)}%`;
  const ratio = contextTokens
    ? ` · ${(t.uncached / contextTokens).toFixed(2)}x final context`
    : "";
  console.log(
    `${label.padEnd(12)} sessions=${String(t.sessions).padStart(4)} ` +
      `input=${t.input.toLocaleString("en-US").padStart(13)} ` +
      `cached=${t.cached.toLocaleString("en-US").padStart(13)} ` +
      `hit=${rate.padStart(8)} uncached=${t.uncached.toLocaleString("en-US").padStart(11)}${ratio}`,
  );
}

const { sessions: delegation, transcripts } = await readDelegationSessions();
if (transcripts === 0) {
  // Without Pi's transcripts every delegation session is misread as a provider
  // session, so report nothing rather than a wrong split.
  console.error(
    `No Pi transcripts under ${piDir}. Set PI_CODING_AGENT_SESSION_DIR to the directory Pi writes sessions in.`,
  );
  process.exit(1);
}
const providers = readProviderSessions(new Set(delegation.keys()));
const delegRows = [...delegation.entries()].map(([id, value]) => ({
  id,
  ...value,
}));

let providerContext = 0;
for (const row of providers) {
  providerContext += row.context;
}

const providerTotals = totals(providers);
const delegTotals = totals(delegRows);
const allTotals = totals([...providers, ...delegRows]);

if (json) {
  console.log(
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        sources: {
          vibeRoot,
          piDir,
          piTranscripts: transcripts,
          providerContextTokens: providerContext,
        },
        provider: providerTotals,
        delegation: delegTotals,
        all: allTotals,
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

console.log(
  `Vibe prompt cache in Pi (${new Date().toISOString().slice(0, 10)})`,
);
console.log(`  Vibe log:    ${vibeRoot}`);
console.log(`  Pi sessions: ${piDir}`);
printTotals("provider", providerTotals, providerContext);
printTotals("delegation", delegTotals);
printTotals("all Pi", allTotals);
console.log("");
for (const days of [1, 7, 30]) {
  const p = totals(recent(providers, days));
  console.log(
    `  provider last ${String(days).padStart(2)}d: sessions=${String(p.sessions).padStart(3)} ` +
      `hit=${(p.hitRate * 100).toFixed(3)}% input=${p.input.toLocaleString("en-US")}`,
  );
}

if (topN > 0) {
  const excess = providers
    .map((row) => ({
      ...row,
      excess: Math.max(0, row.input - row.cached - row.context),
    }))
    .filter((row) => row.excess > 0)
    .sort((a, b) => b.excess - a.excess)
    .slice(0, topN);
  if (excess.length) {
    console.log(
      `\nProvider sessions with uncached tokens beyond one final context:`,
    );
    for (const row of excess) {
      const hit = row.input
        ? ((row.cached / row.input) * 100).toFixed(1)
        : "0.0";
      console.log(
        `  ${row.id.slice(0, 8)} hit=${hit.padStart(5)}% ` +
          `excess=${row.excess.toLocaleString("en-US")} ` +
          `uncached=${(row.input - row.cached).toLocaleString("en-US")} ` +
          `context=${row.context.toLocaleString("en-US")}`,
      );
    }
  }

  const low = [...delegRows, ...providers]
    .filter((row) => row.input >= 10_000)
    .map((row) => ({ ...row, hit: row.cached / row.input }))
    .sort((a, b) => a.hit - b.hit)
    .slice(0, topN);
  if (low.length) {
    console.log(`\nLowest-hit sessions with at least 10k input tokens:`);
    for (const row of low) {
      console.log(
        `  ${row.id.slice(0, 8)} hit=${(row.hit * 100).toFixed(1).padStart(5)}% ` +
          `input=${row.input.toLocaleString("en-US")} cached=${row.cached.toLocaleString("en-US")}`,
      );
    }
  }
}
