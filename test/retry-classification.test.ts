import "./vibe-home.js";

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  type AssistantMessage,
  type AssistantMessageEvent,
  isRetryableAssistantError,
  type Message,
  type Model,
  type TranscriptContext,
} from "@earendil-works/pi-ai";

import {
  AcpAbortError,
  AcpClient,
  AcpConnectionLostError,
  AcpError,
  AcpTimeoutError,
} from "../extensions/lib/acp-client.js";
import {
  createVibeProvider,
  type VIBE_API_ID,
} from "../extensions/lib/provider.js";
import { modelFromDiscovery } from "../extensions/lib/provider-models.js";
import { VibeSessionPool } from "../extensions/lib/provider-session.js";
import { explainTurnError, VibeAcpError } from "../extensions/lib/vibe.js";
import { FAKE_AGENT } from "./helpers.js";

/**
 * Pi's auto-retry never sees an error object, a status code, or a class: it
 * reads the text of the failed assistant message and nothing else. Whatever
 * this extension writes into `errorMessage` is therefore the whole retry
 * decision, and these tests pin that decision per failure mode.
 *
 * The message is the plain explanation whether or not a `session/prompt` was
 * sent, and Pi's own classifier decides. Which way each shape falls is pinned
 * below so a wording change cannot silently change it.
 */

function withTempDir(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-vibe-retry-test-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

/** Ask Pi, not a copy of Pi's pattern list, whether this failure gets replayed. */
function piWouldRetry(message: string): boolean {
  return isRetryableAssistantError({
    role: "assistant",
    content: [],
    stopReason: "error",
    errorMessage: message,
    timestamp: 0,
  } as unknown as AssistantMessage);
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

function failedMessage(events: AssistantMessageEvent[]): AssistantMessage {
  const last = events.at(-1);
  assert.equal(
    last?.type,
    "error",
    `expected a failed turn, got ${last?.type}`,
  );
  return (last as Extract<AssistantMessageEvent, { type: "error" }>).error;
}

/** Build a provider transcript whose next prompt is a steering follow-up. */
async function followUpTranscript(
  dir: string,
  steering: string,
): Promise<{
  pool: VibeSessionPool;
  provider: ReturnType<typeof createVibeProvider>;
  reportPath: string;
  messages: Message[];
}> {
  const pool = new VibeSessionPool();
  const reportPath = join(dir, "report.json");
  const provider = createVibeProvider({
    pool,
    getCwd: () => dir,
    getSettings: () => ({ permission: "approve" }),
    args: [
      FAKE_AGENT,
      "--behavior",
      "client-tools-once",
      "--report",
      reportPath,
    ],
  });
  provider.setEnv({
    VIBE_ACP_BIN: process.execPath,
    PI_VIBE_ACP_CLIENT_TOOLS: "1",
  });
  const system: Message = {
    role: "system",
    content: "Use the available tools.",
    toolsAdded: [
      {
        name: "write",
        description: "Write",
        parameters: { type: "object", properties: {} },
      },
    ],
    timestamp: Date.now(),
  };
  const opening: Message[] = [system, userMessage("do it")];
  const first = await collectEvents(
    provider.streamSimple!(fakeModel(), transcript(opening)),
  );
  const last = first.at(-1);
  assert.equal(last?.type, "done");
  const done = last as Extract<AssistantMessageEvent, { type: "done" }>;
  assert.equal(done.reason, "toolUse");
  const parked = done.message;
  const call = parked.content.find((block) => block.type === "toolCall");
  assert.ok(call?.type === "toolCall");
  const result: Message = {
    role: "toolResult",
    toolCallId: call.id,
    toolName: call.name,
    content: [{ type: "text", text: "Wrote note.txt" }],
    isError: false,
    timestamp: Date.now(),
  };
  return {
    pool,
    provider,
    reportPath,
    messages: [...opening, parked, result, userMessage(steering)],
  };
}

const TRANSPORT_FAILURES = [
  new AcpConnectionLostError(
    "agent exited before answering (code 3, signal none): fake agent exploded",
  ),
  new AcpError("write to agent failed: write EPIPE"),
  new AcpError("agent sent an oversized frame; dropping the connection"),
  new AcpConnectionLostError(
    "cannot send session/prompt: connection is closed",
  ),
];

/**
 * What Pi does today with each explained failure.
 *
 * This is a record, not an aspiration: the wording is what Pi reads, so a change
 * to either side shows up here as a changed classification.
 */
const FAILURES: Array<{ name: string; error: Error; retried: boolean }> = [
  { name: "agent crash", error: TRANSPORT_FAILURES[0]!, retried: true },
  {
    name: "killed agent",
    error: new AcpConnectionLostError(
      "agent exited before answering (code null, signal SIGKILL)",
    ),
    retried: true,
  },
  {
    name: "crash without sign-in",
    error: new AcpConnectionLostError(
      "agent exited before answering (code 1, signal none): no api key",
    ),
    retried: false,
  },
  // Pi's own classifier reads a bare socket code as transient.
  { name: "broken pipe", error: TRANSPORT_FAILURES[1]!, retried: true },
  { name: "oversized frame", error: TRANSPORT_FAILURES[2]!, retried: false },
  { name: "closed connection", error: TRANSPORT_FAILURES[3]!, retried: true },
  {
    name: "startup stall",
    error: new AcpTimeoutError("initialize", 30_000),
    retried: false,
  },
  {
    // The message points at `timeoutSeconds`, which Pi reads as a timeout.
    name: "silent prompt",
    error: new AcpTimeoutError("session/prompt", 900_000),
    retried: true,
  },
  {
    name: "hard deadline",
    error: new AcpTimeoutError("session/prompt", 7_200_000, "hard-cap"),
    retried: false,
  },
  {
    name: "rejected prompt",
    error: new AcpError(
      "this model does not support the requested mode",
      -32602,
    ),
    retried: false,
  },
  {
    name: "missing binary",
    error: new AcpError("spawn vibe-acp ENOENT"),
    retried: false,
  },
  {
    name: "missing sign-in",
    error: new AcpError("unauthorized: no api key (401)"),
    retried: false,
  },
  {
    name: "caller abort",
    error: new AcpAbortError("session/prompt"),
    retried: false,
  },
];

test("a failure keeps its own wording and classification", () => {
  for (const { error, name, retried } of FAILURES) {
    const explained = explainTurnError(error, 0, {
      stage: "agent_thought_chunk",
      silentMs: 12_000,
    });
    assert.equal(
      piWouldRetry(explained.message),
      retried,
      `${name}: Pi's classification changed for "${explained.message}"`,
    );
    // The cause survives untouched: this is the message users already had.
    assert.ok(
      explained.message.includes(error.message),
      `${name}: cause dropped from "${explained.message}"`,
    );
  }
});

test("an already-explained error passes through untouched", () => {
  const inner = new VibeAcpError(
    'vibe has no mode "fast"; available: ask, auto',
  );
  assert.equal(explainTurnError(inner, 0, { silentMs: 1_000 }), inner);
});

test(
  "a post-dispatch drop with zero updates reaches Pi as retryable",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    const reportPath = join(dir, "report.json");
    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSettings: () => ({ permission: "deny" }),
      args: [FAKE_AGENT, "--behavior", "exit-mid", "--report", reportPath],
    });
    provider.setEnv({ VIBE_ACP_BIN: process.execPath });

    try {
      const events = await collectEvents(
        provider.streamSimple!(
          fakeModel(),
          transcript([userMessage("Clean up the build")]),
        ),
      );
      const failed = failedMessage(events);
      // The agent records every prompt it receives, so this proves the drop came
      // after it had accepted the turn.
      const report = JSON.parse(readFileSync(reportPath, "utf8"));
      assert.equal(
        report.prompts.length,
        1,
        "the prompt was accepted before the drop",
      );
      // Not one observable frame arrived before the connection died.
      assert.equal(
        events.filter(
          (event) =>
            event.type === "text_delta" || event.type === "thinking_delta",
        ).length,
        0,
      );
      assert.equal(
        piWouldRetry(failed.errorMessage!),
        true,
        failed.errorMessage,
      );
      // The replay is Pi's: no warm session is left to resume.
      assert.equal(pool.getStatus(dir), undefined);
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "a post-dispatch drop after output or agent tool activity is retryable",
  withTempDir(async (dir) => {
    for (const behavior of [
      "exit-mid-after-output",
      "exit-mid-after-tool",
    ] as const) {
      const pool = new VibeSessionPool();
      const reportPath = join(dir, `${behavior}.json`);
      const provider = createVibeProvider({
        pool,
        getCwd: () => dir,
        getSettings: () => ({ permission: "deny" }),
        args: [FAKE_AGENT, "--behavior", behavior, "--report", reportPath],
      });
      provider.setEnv({ VIBE_ACP_BIN: process.execPath });

      try {
        // eslint-disable-next-line no-await-in-loop -- Each case uses the pool alone.
        const events = await collectEvents(
          provider.streamSimple!(
            fakeModel(),
            transcript([userMessage("Clean up the build")]),
          ),
        );
        const failed = failedMessage(events);
        assert.equal(
          piWouldRetry(failed.errorMessage!),
          true,
          `${behavior}: ${failed.errorMessage}`,
        );
        assert.equal(
          JSON.parse(readFileSync(reportPath, "utf8")).prompts.length,
          1,
        );
        assert.equal(pool.getStatus(dir), undefined);
      } finally {
        // eslint-disable-next-line no-await-in-loop -- Each case uses the pool alone.
        await pool.reset();
      }
    }
  }),
);

for (const { behavior, name, rejectPrompt } of [
  {
    name: "a cancelled stop reason",
    behavior: "cancel-unrequested",
    rejectPrompt: false,
  },
  { name: "an ACP abort error", behavior: "normal", rejectPrompt: true },
]) {
  test(`${name} without a caller abort is retryable`, async (t) => {
    if (rejectPrompt) {
      t.mock.method(AcpClient.prototype, "prompt", async () => {
        throw new AcpAbortError("session/prompt");
      });
    }
    await withTempDir(async (dir) => {
      const pool = new VibeSessionPool();
      const provider = createVibeProvider({
        pool,
        getCwd: () => dir,
        getSettings: () => ({ permission: "deny" }),
        args: [FAKE_AGENT, "--behavior", behavior],
      });
      provider.setEnv({ VIBE_ACP_BIN: process.execPath });

      try {
        const failed = failedMessage(
          await collectEvents(
            provider.streamSimple!(
              fakeModel(),
              transcript([userMessage("Clean up the build")]),
              { signal: new AbortController().signal },
            ),
          ),
        );
        assert.equal(failed.stopReason, "error");
        assert.match(failed.errorMessage!, /^Connection lost: /);
        assert.equal(
          isRetryableAssistantError(failed),
          true,
          failed.errorMessage,
        );
        assert.equal(pool.getStatus(dir), undefined);
      } finally {
        await pool.reset();
      }
    })();
  });
}

test("a steer notification after spontaneous cancellation keeps the retry budget", async (t) => {
  await withTempDir(async (dir) => {
    const reportPath = join(dir, "report.json");
    const pool = new VibeSessionPool();
    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSettings: () => ({ permission: "deny" }),
      args: [
        FAKE_AGENT,
        "--behavior",
        "cancel-unrequested",
        "--report",
        reportPath,
      ],
    });
    provider.setEnv({ VIBE_ACP_BIN: process.execPath });
    const originalPrompt = AcpClient.prototype.prompt;
    let intercept = true;
    t.mock.method(
      AcpClient.prototype,
      "prompt",
      function (this: AcpClient, ...args: Parameters<typeof originalPrompt>) {
        const result = originalPrompt.apply(this, args);
        if (!intercept) {
          return result;
        }
        intercept = false;
        return result.then((value) => {
          pool.notifySteerRequested(dir);
          return value;
        });
      },
    );
    try {
      const failed = failedMessage(
        await collectEvents(
          provider.streamSimple!(
            fakeModel(),
            transcript([userMessage("Clean up the build")]),
          ),
        ),
      );
      assert.equal(failed.stopReason, "error");
      assert.equal(isRetryableAssistantError(failed), true);
      assert.equal(pool.getStatus(dir), undefined);
    } finally {
      await pool.reset();
    }
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
      cancelReceived: boolean;
      cancelCount: number;
    };
    assert.equal(report.cancelReceived, false);
    assert.equal(report.cancelCount, 0);
  })();
});

for (const { behavior, name, synchronous } of [
  {
    name: "that the agent acknowledges",
    behavior: "hang",
    synchronous: false,
  },
  {
    name: "that the agent ignores",
    behavior: "ignore-cancel",
    synchronous: false,
  },
  {
    name: "before the pool listens for it",
    behavior: "hang",
    synchronous: true,
  },
]) {
  test(`a caller abort ${name} is final`, { timeout: 10_000 }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "pi-vibe-retry-test-"));
    const pool = new VibeSessionPool();
    // A hook also runs after a timeout, so a hung turn cannot outlive its test.
    t.after(async () => {
      await pool.reset();
      rmSync(dir, { recursive: true, force: true });
    });
    const controller = new AbortController();
    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSettings: () => ({ permission: "deny" }),
      args: [FAKE_AGENT, "--behavior", behavior],
      // An ignored cancel ends at this deadline with an ACP abort error.
      abortGraceMs: behavior === "hang" ? 5_000 : 50,
    });
    provider.setEnv({ VIBE_ACP_BIN: process.execPath });
    const prompt = AcpClient.prototype.prompt;
    const abortAfterDispatch = t.mock.method(
      AcpClient.prototype,
      "prompt",
      function (this: AcpClient, ...args: Parameters<typeof prompt>) {
        const turn = prompt.apply(this, args);
        // The pool listens for the abort only once this call has returned.
        if (synchronous) {
          controller.abort();
        } else {
          setImmediate(() => controller.abort());
        }
        return turn;
      },
    );

    const failed = failedMessage(
      await collectEvents(
        provider.streamSimple!(
          fakeModel(),
          transcript([userMessage("Clean up the build")]),
          { signal: controller.signal },
        ),
      ),
    );
    assert.equal(abortAfterDispatch.mock.callCount(), 1);
    assert.equal(failed.stopReason, "aborted");
    assert.equal(isRetryableAssistantError(failed), false);
    assert.equal(pool.getStatus(dir), undefined);
  });
}

test(
  "an unrequested cancellation on the follow-up path is retryable",
  withTempDir(async (dir) => {
    const { messages, pool, provider, reportPath } = await followUpTranscript(
      dir,
      "cancel-unrequested",
    );
    try {
      const failed = failedMessage(
        await collectEvents(
          provider.streamSimple!(fakeModel(), transcript(messages), {
            signal: new AbortController().signal,
          }),
        ),
      );
      assert.equal(failed.stopReason, "error");
      assert.match(failed.errorMessage!, /^Connection lost: /);
      assert.equal(
        isRetryableAssistantError(failed),
        true,
        failed.errorMessage,
      );
      assert.equal(pool.getStatus(dir), undefined);
      await pool.reset();
      const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
        prompts: string[];
        cancelReceived: boolean;
      };
      assert.equal(report.prompts.length, 2);
      assert.equal(report.cancelReceived, false);
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "a caller abort on the follow-up path is final and non-retryable",
  { timeout: 10_000 },
  async (t) => {
    await withTempDir(async (dir) => {
      const { messages, pool, provider, reportPath } = await followUpTranscript(
        dir,
        "hang",
      );
      const controller = new AbortController();
      const prompt = AcpClient.prototype.prompt;
      const abortAfterDispatch = t.mock.method(
        AcpClient.prototype,
        "prompt",
        function (this: AcpClient, ...args: Parameters<typeof prompt>) {
          const pending = prompt.apply(this, args);
          // The first prompt already parked before this mock was installed.
          setImmediate(() => controller.abort());
          return pending;
        },
      );
      try {
        const failed = failedMessage(
          await collectEvents(
            provider.streamSimple!(fakeModel(), transcript(messages), {
              signal: controller.signal,
            }),
          ),
        );
        assert.equal(abortAfterDispatch.mock.callCount(), 1);
        assert.equal(failed.stopReason, "aborted");
        assert.equal(isRetryableAssistantError(failed), false);
        assert.equal(pool.getStatus(dir), undefined);
        await pool.reset();
        const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
          prompts: string[];
          cancelReceived: boolean;
        };
        assert.equal(report.prompts.length, 2);
        assert.equal(report.cancelReceived, true);
      } finally {
        await pool.reset();
      }
    })();
  },
);

test(
  "an inactivity timeout on a dispatched turn is retryable",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    const reportPath = join(dir, "report.json");
    try {
      await assert.rejects(
        pool.runTurn({
          cwd: dir,
          messages: [userMessage("Clean up the build")],
          model: "fake-one",
          permission: "deny",
          command: process.execPath,
          args: [FAKE_AGENT, "--behavior", "hang", "--report", reportPath],
          // Bounded so a regression fails in seconds instead of sitting out the
          // real fifteen-minute turn deadline.
          timeoutMs: 300,
          abortGraceMs: 50,
        }),
        (error: Error) => {
          assert.match(error.message, /Nothing is coming from vibe-acp/);
          assert.equal(piWouldRetry(error.message), true, error.message);
          return true;
        },
      );
      // The agent accepted the prompt and recorded it before going silent.
      assert.equal(
        JSON.parse(readFileSync(reportPath, "utf8")).prompts.length,
        1,
      );
      assert.equal(pool.getStatus(dir), undefined);
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "an agent-rejected prompt is final",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSettings: () => ({ permission: "deny" }),
      args: [FAKE_AGENT, "--behavior", "prompt-error"],
    });
    provider.setEnv({ VIBE_ACP_BIN: process.execPath });

    try {
      const events = await collectEvents(
        provider.streamSimple!(
          fakeModel(),
          transcript([userMessage("Question")]),
        ),
      );
      const failed = failedMessage(events);
      assert.match(failed.errorMessage!, /does not support the requested mode/);
      assert.equal(
        piWouldRetry(failed.errorMessage!),
        false,
        "asking again cannot change a 4xx answer",
      );
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "a warm session that fails after output is dropped, not resumed",
  withTempDir(async (dir) => {
    const spawnLog = join(dir, "spawns.log");
    const pool = new VibeSessionPool();
    const spawnCount = () =>
      readFileSync(spawnLog, "utf8").trim().split("\n").filter(Boolean).length;
    // The same agent answers the first turn and drops the connection on the
    // second, so the failure lands on a warm session that already replied.
    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSettings: () => ({ permission: "deny" }),
      args: [
        FAKE_AGENT,
        "--behavior",
        "normal",
        "--exit-on-turn",
        "2",
        "--report",
        join(dir, "report.json"),
        "--spawn-log",
        spawnLog,
      ],
    });
    provider.setEnv({ VIBE_ACP_BIN: process.execPath });

    const model = fakeModel();
    const firstTurn: Message[] = [userMessage("First question")];
    try {
      const first = await collectEvents(
        provider.streamSimple!(model, transcript(firstTurn)),
      );
      const answer = (
        first.at(-1) as Extract<AssistantMessageEvent, { type: "done" }>
      ).message;
      assert.ok(pool.getStatus(dir), "the first turn leaves a warm session");

      const failed = failedMessage(
        await collectEvents(
          provider.streamSimple!(
            model,
            transcript([...firstTurn, answer, userMessage("Second question")]),
          ),
        ),
      );
      assert.equal(
        spawnCount(),
        1,
        "the failing turn reused the warm agent instead of starting over",
      );
      assert.equal(
        piWouldRetry(failed.errorMessage!),
        true,
        failed.errorMessage,
      );
      assert.equal(
        pool.getStatus(dir),
        undefined,
        "the failed warm session is gone, not resumable",
      );
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "a failed session is replaced, never silently re-prompted",
  withTempDir(async (dir) => {
    const spawnLog = join(dir, "spawns.log");
    const pool = new VibeSessionPool();
    const spec = {
      cwd: dir,
      messages: [userMessage("Do the thing")] as Message[],
      model: "fake-one",
      permission: "deny" as const,
      command: process.execPath,
    };
    const spawnCount = () =>
      readFileSync(spawnLog, "utf8").trim().split("\n").filter(Boolean).length;

    try {
      await assert.rejects(
        pool.runTurn({
          ...spec,
          args: [
            FAKE_AGENT,
            "--behavior",
            "exit-mid-after-output",
            "--report",
            join(dir, "first.json"),
            "--spawn-log",
            spawnLog,
          ],
        }),
        /Connection lost: agent exited before answering/,
      );
      assert.equal(
        pool.getStatus(dir),
        undefined,
        "the failed session must not stay warm",
      );
      assert.equal(spawnCount(), 1);
      // The dead agent was asked exactly once: the failure did not re-dispatch.
      assert.equal(
        JSON.parse(readFileSync(join(dir, "first.json"), "utf8")).prompts
          .length,
        1,
      );

      // Pi's replay gets a fresh agent and a cold prompt.
      const result = await pool.runTurn({
        ...spec,
        args: [
          FAKE_AGENT,
          "--behavior",
          "normal",
          "--report",
          join(dir, "second.json"),
          "--spawn-log",
          spawnLog,
        ],
      });
      assert.equal(spawnCount(), 2, "the replacement agent was a new process");
      assert.equal(result.reusedSession, false);
      // The agent writes its report on the way out, so let the pool close it first.
      await pool.reset();
      const second = JSON.parse(readFileSync(join(dir, "second.json"), "utf8"));
      assert.equal(second.prompts.length, 1);
      assert.match(second.prompts[0], /Do the thing/);
    } finally {
      await pool.reset();
    }
  }),
);
