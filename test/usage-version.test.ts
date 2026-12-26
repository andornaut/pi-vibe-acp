import "./vibe-home.js";

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type {
  AssistantMessageEvent,
  Message,
  Model,
  TranscriptContext,
} from "@earendil-works/pi-ai";

import { modelFacingText } from "../extensions/index.js";
import {
  DisclosureLedger,
  type DisclosureRecord,
  unqualifiedUsageVersionDisclosure,
} from "../extensions/lib/disclosures.js";
import {
  createVibeProvider,
  type VIBE_API_ID,
} from "../extensions/lib/provider.js";
import { modelFromDiscovery } from "../extensions/lib/provider-models.js";
import { VibeSessionPool } from "../extensions/lib/provider-session.js";
import {
  classifyPromptUsageFormat,
  CUMULATIVE_USAGE_VERSIONS,
  formatUsageVersionLine,
  isVerifiedUsageVersion,
  PER_TURN_USAGE_VERSIONS,
  usageVersionInfo,
} from "../extensions/lib/usage-version.js";
import { flushVibeTeardowns, runVibeTask } from "../extensions/lib/vibe.js";
import { FAKE_AGENT, fakeAgent, waitFor } from "./helpers.js";

function withTempDir(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-vibe-usage-version-test-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function userMessage(text: string): Message {
  return { role: "user", content: text, timestamp: Date.now() };
}

function systemMessage(text: string): Message {
  return { role: "system", content: text, timestamp: Date.now() };
}

function fakeModel(id = "fake-one"): Model<typeof VIBE_API_ID> {
  return modelFromDiscovery({
    id,
    name: `Fake (${id})`,
    thinkingLevels: ["off", "low", "high"],
  });
}

function transcript(messages: Message[]): TranscriptContext {
  return { messages } as TranscriptContext;
}

async function collectEvents(
  stream: AsyncIterable<AssistantMessageEvent>,
): Promise<AssistantMessageEvent[]> {
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) {
    events.push(event);
  }
  return events;
}

test("classifyPromptUsageFormat maps verified Vibe versions and flags anything else", () => {
  for (const version of ["3.1.5"]) {
    assert.equal(classifyPromptUsageFormat(version), "cumulative");
    assert.equal(isVerifiedUsageVersion(version), true);
  }
  for (const version of [
    "3.2.0",
    "3.2.1",
    "3.2.4",
    "3.2.7",
    "3.2.8",
    "3.2.9",
  ]) {
    assert.equal(classifyPromptUsageFormat(version), "per_turn_delta");
    assert.equal(isVerifiedUsageVersion(version), true);
  }
  assert.equal(classifyPromptUsageFormat(" 3.2.1 "), "per_turn_delta");

  for (const version of ["3.1.4-fake", "3.3.0", "", undefined]) {
    assert.equal(classifyPromptUsageFormat(version), "unknown");
    assert.equal(isVerifiedUsageVersion(version), false);
  }

  assert.deepEqual(usageVersionInfo("3.2.1"), {
    agentVersion: "3.2.1",
    format: "per_turn_delta",
    verified: true,
  });
  assert.deepEqual(usageVersionInfo("3.3.0"), {
    agentVersion: "3.3.0",
    format: "unknown",
    verified: false,
    assumed: "per-turn-delta",
  });
  assert.deepEqual(usageVersionInfo(undefined), {
    format: "unknown",
    verified: false,
    assumed: "per-turn-delta",
  });
});

test("formatUsageVersionLine names the verified semantics or flags the version unverified", () => {
  assert.equal(
    formatUsageVersionLine("3.2.1"),
    "usage format: per-turn delta (vibe-acp 3.2.1 verified)",
  );
  assert.equal(
    formatUsageVersionLine("3.1.5"),
    "usage format: session-cumulative totals (vibe-acp 3.1.5 verified)",
  );
  assert.equal(
    formatUsageVersionLine("3.3.0"),
    "usage format: unverified (vibe-acp 3.3.0 not in verified set; counters reconciled by shape, " +
      "assumed per-turn delta)",
  );
  assert.match(
    formatUsageVersionLine(undefined),
    /unverified \(vibe-acp unknown not in verified set/,
  );
});

test("unqualifiedUsageVersionDisclosure records once per session as a log entry and strict mode refuses", () => {
  const disclosure = unqualifiedUsageVersionDisclosure("3.3.0");
  assert.equal(disclosure.surface, "log");
  assert.equal(disclosure.dedupe, true);
  assert.equal(disclosure.key, "vibe-unqualified-usage-version:3.3.0");
  assert.deepEqual(disclosure.detail, {
    agentVersion: "3.3.0",
    qualifiedPerTurnVersions: [...PER_TURN_USAGE_VERSIONS],
    qualifiedCumulativeVersions: [...CUMULATIVE_USAGE_VERSIONS],
    assumedSemantics: "per-turn-delta",
  });

  const ledger = new DisclosureLedger();
  const notified: string[] = [];
  const records: DisclosureRecord[] = [];
  const sink = {
    sessionId: "s1",
    notify: (message: string) => notified.push(message),
    record: (entry: DisclosureRecord) => records.push(entry),
  };
  ledger.emit(disclosure, sink);
  ledger.emit(disclosure, sink);
  assert.equal(notified.length, 0, "log disclosures never notify on screen");
  assert.equal(records.length, 1, "recorded once per session");

  assert.throws(
    () => ledger.emit(disclosure, { ...sink, strict: true }),
    /reported unverified version "3\.3\.0"/,
  );
  assert.throws(
    () => ledger.emit(disclosure, { ...sink, strict: true }),
    /reported unverified version "3\.3\.0"/,
  );
  assert.equal(
    records.length,
    1,
    "a repeated strict refusal does not duplicate the entry",
  );
});

test(
  "provider flags an unverified agent version once per session and stays silent for verified versions",
  withTempDir(async (dir) => {
    async function runWithVersion(version: string | undefined) {
      const reportPath = join(dir, `report-${version ?? "none"}.json`);
      const pool = new VibeSessionPool();
      const notified: string[] = [];
      const records: DisclosureRecord[] = [];
      const args = [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--report",
        reportPath,
      ];
      if (version) {
        args.push("--agent-version", version);
      }
      const provider = createVibeProvider({
        pool,
        getCwd: () => dir,
        getSessionId: () => "s1",
        getSettings: () => ({ permission: "deny", bridge: false }),
        ui: { hasUI: () => false, notify: (message) => notified.push(message) },
        recordDisclosure: (entry) => records.push(entry),
        args,
      });
      provider.setEnv({ VIBE_ACP_BIN: process.execPath });
      const model = fakeModel("fake-one");
      const firstMessages: Message[] = [
        systemMessage("Stay brief."),
        userMessage("First question"),
      ];
      try {
        const firstEvents = await collectEvents(
          provider.streamSimple!(model, transcript(firstMessages), {}),
        );
        const done = firstEvents.at(-1);
        assert.equal(done?.type, "done");
        const first = (done as Extract<AssistantMessageEvent, { type: "done" }>)
          .message;
        const secondMessages: Message[] = [
          ...firstMessages,
          first,
          userMessage("Second question"),
        ];
        await collectEvents(
          provider.streamSimple!(model, transcript(secondMessages), {}),
        );
      } finally {
        await pool.reset();
      }
      return {
        notified,
        records: records.filter((record) =>
          record.key.startsWith("vibe-unqualified-usage-version"),
        ),
      };
    }

    const verified = await runWithVersion("3.2.1");
    assert.equal(verified.records.length, 0, "verified version needs no flag");
    assert.equal(verified.notified.length, 0);

    const unverified = await runWithVersion(undefined);
    assert.equal(
      unverified.notified.length,
      0,
      "unverified version is a log entry, not a screen notice",
    );
    assert.equal(
      unverified.records.length,
      1,
      "flagged once per session, not once per turn",
    );
    assert.equal(
      unverified.records[0]!.key,
      "vibe-unqualified-usage-version:3.1.4-fake",
    );
    assert.equal(unverified.records[0]!.surface, "log");
  }),
);

test(
  "strict mode refuses an unverified agent version before prompting",
  withTempDir(async (dir) => {
    const reportPath = join(dir, "report.json");
    const pool = new VibeSessionPool();
    const records: DisclosureRecord[] = [];
    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSessionId: () => "s1",
      getSettings: () => ({ permission: "deny", bridge: false }),
      ui: { hasUI: () => false, notify: () => undefined },
      recordDisclosure: (entry) => records.push(entry),
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--report",
        reportPath,
      ],
    });
    provider.setEnv({
      VIBE_ACP_BIN: process.execPath,
      PI_VIBE_ACP_STRICT: "1",
    });

    try {
      const events = await collectEvents(
        provider.streamSimple!(
          fakeModel("fake-one"),
          transcript([systemMessage("Stay brief."), userMessage("Q")]),
          {},
        ),
      );
      const last = events.at(-1);
      assert.equal(last?.type, "error");
      const errorMessage =
        (last as Extract<AssistantMessageEvent, { type: "error" }>).error
          .errorMessage ?? "";
      assert.match(errorMessage, /reported unverified version "3\.1\.4-fake"/);
      assert.equal(records.length, 1);
      assert.equal(pool.getStatus(dir), undefined);
    } finally {
      await pool.reset();
    }
    await waitFor(() => existsSync(reportPath), "fake agent report written");
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.equal(
      report.prompts.length,
      0,
      "strict mode refused before any session/prompt was sent",
    );
  }),
);

test("delegation results carry the usage version and unverified versions are flagged to the model", async () => {
  const agent = fakeAgent("normal");
  try {
    const result = await runVibeTask({
      cwd: agent.dir,
      prompt: "anything",
      command: agent.command,
      args: agent.args,
      env: { ...process.env, VIBE_ACP_BIN: process.execPath },
    });
    assert.deepEqual(result.usageVersion, {
      agentVersion: "3.1.4-fake",
      format: "unknown",
      verified: false,
      assumed: "per-turn-delta",
    });
    assert.match(
      modelFacingText(result),
      /usage version unverified \(vibe-acp 3\.1\.4-fake\)/,
    );
  } finally {
    await flushVibeTeardowns();
    agent.cleanup();
  }
});
