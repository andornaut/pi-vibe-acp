import "./vibe-home.js";

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type {
  AssistantMessageEvent,
  Message,
  Model,
  TranscriptContext,
} from "@earendil-works/pi-ai";

import type { DisclosureRecord } from "../extensions/lib/disclosures.js";
import {
  findVibeInvocations,
  quoteVibeInvocations,
  readAvailableCommandNames,
} from "../extensions/lib/invocations.js";
import {
  createVibeProvider,
  type VIBE_API_ID,
} from "../extensions/lib/provider.js";
import { modelFromDiscovery } from "../extensions/lib/provider-models.js";
import { VibeSessionPool } from "../extensions/lib/provider-session.js";
import { FAKE_AGENT } from "./helpers.js";

function withTempDir(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-vibe-invocation-test-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function systemMessage(text: string): Message {
  return { role: "system", content: text, timestamp: Date.now() };
}

function userMessage(text: string): Message {
  return { role: "user", content: text, timestamp: Date.now() };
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

test("quotes a leading /command, /loop, or $skill when live or when names are unknown", () => {
  assert.deepEqual(quoteVibeInvocations("/compact now", new Set(["compact"])), {
    text: "`/compact` now",
    quoted: { total: 1, leading: 1, mentions: 0 },
    remaining: [],
  });
  assert.deepEqual(quoteVibeInvocations("/anything now", undefined), {
    text: "`/anything` now",
    quoted: { total: 1, leading: 1, mentions: 0 },
    remaining: [],
  });
  assert.deepEqual(
    quoteVibeInvocations("/anything now", new Set(["compact"])),
    {
      text: "/anything now",
      quoted: { total: 0, leading: 0, mentions: 0 },
      remaining: [],
    },
  );
  assert.equal(
    quoteVibeInvocations("/loop 5m check", new Set(["compact"])).text,
    "`/loop` 5m check",
  );
  assert.equal(
    quoteVibeInvocations("$demo explain", new Set(["demo"])).text,
    "`$demo` explain",
  );
  assert.equal(
    quoteVibeInvocations("  /demo explain", undefined).text,
    "  `/demo` explain",
  );
});

test("quotes /skill mentions outside code and leaves inline code, fences, and unknown names alone", () => {
  const text = "Run /demo, then /other, and see `/demo` and\n```\n/demo\n```.";
  const result = quoteVibeInvocations(text, new Set(["demo"]));
  assert.equal(
    result.text,
    "Run `/demo`, then /other, and see `/demo` and\n```\n/demo\n```.",
  );
  assert.deepEqual(result.quoted, { total: 1, leading: 0, mentions: 1 });
  assert.deepEqual(result.remaining, []);
});

test("quotes a lone slash followed by a live skill name", () => {
  const result = quoteVibeInvocations("/ demo explain", new Set(["demo"]));
  assert.equal(result.text, "`/` demo explain");
  assert.deepEqual(result.quoted, { total: 1, leading: 1, mentions: 0 });
  assert.deepEqual(result.remaining, []);
  assert.deepEqual(findVibeInvocations(result.text, new Set(["demo"])), []);
});

test("readAvailableCommandNames reads availableCommands and normalizes names", () => {
  const names = readAvailableCommandNames({
    sessionUpdate: "available_commands_update",
    availableCommands: [
      { name: "help", description: "Help" },
      { name: "$demo", description: "Skill" },
      { description: "missing name" },
    ],
  });
  assert.deepEqual(names, new Set(["help", "demo"]));
  assert.equal(
    readAvailableCommandNames({ sessionUpdate: "available_commands_update" }),
    undefined,
  );
});

test(
  "provider quotes Vibe commands and skill mentions using live available_commands_update names",
  withTempDir(async (dir) => {
    const reportPath = join(dir, "report.json");
    const pool = new VibeSessionPool();
    const notified: string[] = [];
    const records: DisclosureRecord[] = [];
    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSessionId: () => "s1",
      getSettings: () => ({ permission: "deny", bridge: false }),
      ui: { hasUI: () => false, notify: (message) => notified.push(message) },
      recordDisclosure: (entry) => records.push(entry),
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--agent-version",
        "3.2.1",
        "--commands",
        "demo,help",
        "--report",
        reportPath,
      ],
    });
    provider.setEnv({ VIBE_ACP_BIN: process.execPath });

    try {
      const events = await collectEvents(
        provider.streamSimple!(
          fakeModel("fake-one"),
          transcript([
            systemMessage("Stay brief."),
            userMessage(
              "Please run /demo then /other and `/inline` and /help.",
            ),
          ]),
          {},
        ),
      );
      assert.equal(events.at(-1)?.type, "done");
    } finally {
      await pool.reset();
    }

    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    const prompt: string = report.prompts[0];
    assert.match(
      prompt,
      /Please run `\/demo` then \/other and `\/inline` and `\/help`\./,
    );
    assert.ok(
      records.some((record) => record.key === "vibe-invocation-quoted"),
    );
    assert.equal(
      records.find((record) => record.key === "vibe-invocation-quoted")
        ?.surface,
      "log",
    );
    assert.equal(
      notified.filter((message) => /backticks/.test(message)).length,
      0,
    );
  }),
);
