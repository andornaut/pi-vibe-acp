import "./vibe-home.js";

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type {
  AssistantMessage,
  AssistantMessageEvent,
  Message,
  Model,
  TranscriptContext,
} from "@earendil-works/pi-ai";

import {
  DISCLOSURE_ENTRY_TYPE,
  DisclosureLedger,
  type DisclosureRecord,
  parseDisclosureRecord,
  promptOmissions,
  strictDisclosures,
  toolResultImagesOmittedDisclosure,
  unsupportedControls,
} from "../extensions/lib/disclosures.js";
import {
  createVibeProvider,
  type VIBE_API_ID,
} from "../extensions/lib/provider.js";
import { modelFromDiscovery } from "../extensions/lib/provider-models.js";
import { VibeSessionPool } from "../extensions/lib/provider-session.js";
import { strippedPromptSections } from "../extensions/lib/system-prompt.js";
import { FAKE_AGENT } from "./helpers.js";

function withTempDir(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-vibe-disclosure-test-"));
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

function doneMessage(events: AssistantMessageEvent[]): AssistantMessage {
  const last = events.at(-1);
  assert.equal(last?.type, "done", `expected done, got ${last?.type}`);
  return (last as Extract<AssistantMessageEvent, { type: "done" }>).message;
}

test("DisclosureLedger notifies once per session, records every occurrence, and keeps sessions apart", () => {
  const ledger = new DisclosureLedger();
  const notified: string[] = [];
  const records: DisclosureRecord[] = [];
  const disclosure = {
    key: "lossy",
    message: "lossy thing",
    surface: "screen" as const,
  };
  const sink = (sessionId: string) => ({
    sessionId,
    notify: (message: string) => notified.push(`${sessionId}:${message}`),
    record: (entry: DisclosureRecord) => records.push(entry),
  });

  ledger.emit(disclosure, sink("s1"));
  ledger.emit(disclosure, sink("s1"));
  ledger.emit(disclosure, sink("s2"));
  ledger.emit({ ...disclosure, dedupe: false }, sink("s2"));

  assert.deepEqual(notified, [
    "s1:lossy thing",
    "s2:lossy thing",
    "s2:lossy thing",
  ]);
  assert.equal(records.length, 4);
  assert.deepEqual(ledger.shown("s1"), ["lossy"]);
  assert.equal(records[0]!.key, "lossy");
  assert.equal(records[0]!.surface, "screen");
  assert.equal(typeof records[0]!.timestamp, "number");

  ledger.reset("s1");
  ledger.emit(disclosure, sink("s1"));
  assert.equal(notified.length, 4);
});

test("log disclosures record without notifying, and strict mode refuses after recording", () => {
  const ledger = new DisclosureLedger();
  const notified: string[] = [];
  const records: DisclosureRecord[] = [];

  ledger.emit(
    { key: "standing", message: "standing fact", surface: "log" },
    { notify: (m) => notified.push(m), record: (r) => records.push(r) },
  );
  ledger.emit(
    { key: "standing", message: "standing fact", surface: "log" },
    { notify: (m) => notified.push(m), record: (r) => records.push(r) },
  );
  assert.equal(notified.length, 0);
  assert.equal(
    records.length,
    1,
    "a deduped log disclosure is recorded once per session",
  );

  assert.throws(
    () =>
      ledger.emit(
        { key: "refused", message: "cannot do that", surface: "screen" },
        {
          strict: true,
          notify: (m) => notified.push(m),
          record: (r) => records.push(r),
        },
      ),
    /cannot do that/,
  );
  assert.equal(notified.length, 0);
  assert.equal(records.length, 2);

  assert.equal(strictDisclosures({}), false);
  assert.equal(strictDisclosures({ PI_VIBE_ACP_STRICT: "1" }), true);
  assert.equal(strictDisclosures({ PI_VIBE_ACP_STRICT: "0" }), false);
});

test("parseDisclosureRecord validates persisted ledger entries", () => {
  assert.equal(parseDisclosureRecord(undefined), undefined);
  assert.equal(
    parseDisclosureRecord({
      key: "k",
      message: "m",
      surface: "other",
      timestamp: 1,
    }),
    undefined,
  );
  const record = parseDisclosureRecord({
    key: "k",
    message: "m",
    surface: "screen",
    detail: { images: 2 },
    timestamp: 123,
  });
  assert.deepEqual(record, {
    key: "k",
    message: "m",
    surface: "screen",
    detail: { images: 2 },
    timestamp: 123,
  });
  assert.ok(DISCLOSURE_ENTRY_TYPE.length > 0);
});

test("promptOmissions counts image placeholders and omitted thinking blocks", () => {
  const messages: Message[] = [
    systemMessage("sys"),
    {
      role: "user",
      content: [
        { type: "text", text: "look" },
        { type: "image", data: "aGk=", mimeType: "image/png" },
      ],
      timestamp: 1,
    },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "hidden" },
        { type: "text", text: "answer" },
      ],
      api: "vibe-acp",
      provider: "vibe",
      model: "fake-one",
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: 2,
    },
    {
      role: "toolResult",
      toolCallId: "t1",
      toolName: "read",
      content: [{ type: "image", data: "aGk=", mimeType: "image/png" }],
      isError: false,
      timestamp: 3,
    },
  ];
  assert.deepEqual(promptOmissions(messages), { images: 2, thinkingBlocks: 1 });
  assert.deepEqual(promptOmissions(messages, 1), {
    images: 1,
    thinkingBlocks: 1,
  });
  assert.deepEqual(promptOmissions(messages, 2), {
    images: 0,
    thinkingBlocks: 1,
  });
});

test("tool-result omission disclosures do not claim a placeholder was sent", () => {
  const disclosure = toolResultImagesOmittedDisclosure(1, "mcp");
  assert.match(disclosure.message, /1 tool-result image.*MCP bridge.*omitted/);
  assert.match(disclosure.message, /established text result is unchanged/);
  assert.doesNotMatch(disclosure.message, /\[image output\]/);
});

test("strippedPromptSections reports dropped Pi sections only when the bridge is off", () => {
  const messages: Message[] = [
    {
      role: "system",
      content: "pi",
      sections: {
        preamble: "<preamble>pi</preamble>",
        tools: "<tools>- bash</tools>",
        rules: "<rules>- reasoning</rules>",
        docs: null,
      },
      timestamp: 1,
    },
  ];
  assert.deepEqual(strippedPromptSections(messages), ["tools", "rules"]);
  assert.deepEqual(
    strippedPromptSections(messages, { bridged: ["codemode"] }),
    [],
  );
});

test("unsupportedControls lists only the Pi overrides that were set", () => {
  assert.deepEqual(unsupportedControls(undefined), []);
  assert.deepEqual(unsupportedControls({}), []);
  assert.deepEqual(unsupportedControls({ temperature: 0, maxTokens: 0 }), [
    "temperature",
  ]);
  assert.deepEqual(
    unsupportedControls({
      temperature: 0.2,
      maxTokens: 512,
      samplingParams: { top_p: 0.9 },
      toolChoice: "auto",
      deferred: true,
      thinkingBudgets: { high: 1024 },
    }),
    [
      "temperature",
      "maxTokens",
      "samplingParams",
      "toolChoice",
      "deferred",
      "thinkingBudgets",
    ],
  );
});

test(
  "provider discloses a clamped thinking level once per session and records every occurrence",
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
        "--report",
        reportPath,
      ],
    });
    provider.setEnv({ VIBE_ACP_BIN: process.execPath });

    const model = fakeModel("fake-one");
    const firstMessages: Message[] = [
      systemMessage("Stay brief."),
      userMessage("First question"),
    ];
    try {
      const first = doneMessage(
        await collectEvents(
          provider.streamSimple!(model, transcript(firstMessages), {
            reasoning: "medium",
          }),
        ),
      );
      const secondMessages: Message[] = [
        ...firstMessages,
        first,
        userMessage("Second question"),
      ];
      doneMessage(
        await collectEvents(
          provider.streamSimple!(model, transcript(secondMessages), {
            reasoning: "medium",
          }),
        ),
      );
    } finally {
      await pool.reset();
    }

    const thinkingNotices = notified.filter((message) =>
      /thinking level "medium"/.test(message),
    );
    assert.equal(
      thinkingNotices.length,
      1,
      "clamp notice must be deduped per session",
    );
    assert.match(thinkingNotices[0]!, /snapped it to "high"/);
    const thinkingRecords = records.filter((record) =>
      record.key.startsWith("vibe-thinking-level-clamped"),
    );
    assert.equal(thinkingRecords.length, 2, "ledger records every occurrence");
    assert.deepEqual(thinkingRecords[0]!.detail, {
      model: "fake-one",
      requested: "medium",
      applied: "high",
    });
  }),
);

test(
  "provider discloses image placeholders, omitted thinking, and stripped prompt sections",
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
        "--report",
        reportPath,
      ],
    });
    provider.setEnv({ VIBE_ACP_BIN: process.execPath });

    const system: Message = {
      role: "system",
      content: "Stay brief.",
      sections: {
        preamble: "<preamble>pi</preamble>",
        tools: "<tools>- bash</tools>",
        rules: "<rules>- reasoning</rules>",
      },
      timestamp: 1,
    };
    const imageUser: Message = {
      role: "user",
      content: [
        { type: "text", text: "look" },
        { type: "image", data: "aGk=", mimeType: "image/png" },
      ],
      timestamp: 2,
    };
    const thinkingAssistant: Message = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "hidden chain" },
        { type: "text", text: "answer" },
      ],
      api: "vibe-acp",
      provider: "vibe",
      model: "fake-one",
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: 3,
    };

    try {
      doneMessage(
        await collectEvents(
          provider.streamSimple!(
            fakeModel("fake-one"),
            transcript([
              system,
              imageUser,
              thinkingAssistant,
              userMessage("continue"),
            ]),
            {},
          ),
        ),
      );
    } finally {
      await pool.reset();
    }

    assert.ok(
      notified.some((message) =>
        /1 image attached .* text placeholders/i.test(message),
      ),
    );
    assert.ok(
      notified.some((message) =>
        /1 prior assistant thinking block .* omitted/i.test(message),
      ),
    );
    assert.ok(
      notified.some((message) =>
        /prompt sections \(tools, rules\) were dropped/i.test(message),
      ),
    );
    assert.ok(
      records.some((record) => record.key === "vibe-prompt-images-flattened"),
    );
    assert.ok(
      records.some((record) => record.key === "vibe-prompt-thinking-omitted"),
    );
    assert.ok(
      records.some((record) => record.key === "vibe-prompt-sections-stripped"),
    );
  }),
);

test(
  "strict mode prompt-omission refusal drops the freshly created warm session",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSessionId: () => "s1",
      getSettings: () => ({ permission: "deny", bridge: false }),
      ui: { hasUI: () => false, notify: () => undefined },
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--agent-version",
        "3.2.1",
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
          transcript([
            {
              role: "user",
              content: [
                { type: "text", text: "look" },
                { type: "image", data: "aGk=", mimeType: "image/png" },
              ],
              timestamp: 1,
            },
          ]),
          {},
        ),
      );
      const last = events.at(-1);
      assert.equal(last?.type, "error");
      const errorMessage =
        (last as Extract<AssistantMessageEvent, { type: "error" }>).error
          .errorMessage ?? "";
      assert.match(errorMessage, /reached Vibe only as text placeholders/);
      assert.equal(
        pool.getStatus(dir, "s1"),
        undefined,
        "refused turn left a warm worker behind",
      );
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "strict mode refuses an unsupported Pi control before prompting Vibe",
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
          {
            temperature: 0.2,
          },
        ),
      );
      const last = events.at(-1);
      assert.equal(last?.type, "error");
      const errorMessage =
        (last as Extract<AssistantMessageEvent, { type: "error" }>).error
          .errorMessage ?? "";
      assert.match(
        errorMessage,
        /does not honor Pi's explicit temperature override/,
      );
      assert.equal(
        notified.length,
        0,
        "strict mode refuses instead of notifying",
      );
      assert.equal(records.length, 1);
      assert.equal(records[0]!.key, "vibe-unsupported-control:temperature");
      assert.equal(
        existsSync(reportPath),
        false,
        "no Vibe agent was spawned for the refused turn",
      );
      assert.equal(pool.getStatus(dir), undefined);
    } finally {
      await pool.reset();
    }
  }),
);
