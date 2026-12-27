import "./vibe-home.js";

import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type {
  AssistantMessage,
  AssistantMessageEvent,
  Message,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionAPI,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

import extension from "../extensions/index.js";
import type { VibeProviderHandle } from "../extensions/lib/provider.js";
import { modelFromDiscovery } from "../extensions/lib/provider-models.js";
import {
  describeSessionDecision,
  type VibeProviderTurnOptions,
  VibeSessionPool,
} from "../extensions/lib/provider-session.js";
import { FAKE_AGENT, waitFor } from "./helpers.js";

const REPORT = "report.json";
const STEER_IMAGE =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
/** Planted in an agent failure: output shown to a user must never carry it. */
const SENTINEL = "SENTINEL-AGENT-ERROR-MUST-NOT-BE-SHOWN";

function withTempDir(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-vibe-decision-test-"));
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

function reply(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    timestamp: Date.now(),
  } as unknown as AssistantMessage;
}

/** How many agents a workspace has spawned, so a rebuild is observable. */
function spawnCount(path: string): number {
  try {
    return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}

/** Options for one turn against the scripted agent, with a report in `dir`. */
function turnOptions(
  dir: string,
  messages: Message[],
  extra: Partial<VibeProviderTurnOptions> = {},
): VibeProviderTurnOptions {
  return {
    cwd: dir,
    messages,
    model: "fake-one",
    permission: "deny",
    command: process.execPath,
    args: [
      FAKE_AGENT,
      "--behavior",
      "provider-multi",
      "--report",
      join(dir, REPORT),
    ],
    ...extra,
  };
}

/**
 * Run one turn and commit its sync state, the way the provider does once the
 * reply lands in Pi's transcript.
 */
async function runTurn(
  pool: VibeSessionPool,
  options: VibeProviderTurnOptions,
): Promise<{ text: string; answer: AssistantMessage }> {
  const result = await pool.runTurn(options);
  const answer = reply(result.text);
  result.commitSync(answer);
  return { text: result.text, answer };
}

test(
  "the first turn reports a cold start and the next reports reuse",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    try {
      const system = systemMessage("Stay brief.");
      const first: Message[] = [system, userMessage("First question")];
      const turn1 = await runTurn(pool, turnOptions(dir, first));

      const cold = pool.getLastDecision(dir);
      assert.equal(cold?.reason, "cold-start");
      assert.equal(cold?.reused, false);
      assert.equal(cold?.sessionId, pool.getStatus(dir)?.sessionId);
      assert.match(cold?.detail ?? "", /no warm session for this workspace/);

      const second: Message[] = [
        ...first,
        turn1.answer,
        userMessage("Second question"),
      ];
      await runTurn(pool, turnOptions(dir, second));

      const warm = pool.getLastDecision(dir);
      assert.equal(warm?.reason, "reused");
      assert.equal(warm?.reused, true);
      assert.match(warm?.detail ?? "", /only the delta was sent/);
      // A reuse costs no handshake, so it must not read as a rebuild.
      assert.doesNotMatch(describeSessionDecision(warm!), /rebuilt/);
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "a failed rebuild replaces the previous decision without exposing the launch error",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    try {
      await runTurn(pool, turnOptions(dir, [userMessage("First question")]));
      const prior = pool.getLastDecision(dir);
      const missingCommand = join(dir, SENTINEL);

      await assert.rejects(
        pool.runTurn(
          turnOptions(dir, [userMessage("Different conversation")], {
            command: missingCommand,
            capabilities: { fs: { writeTextFile: true } },
          }),
        ),
      );

      const failed = pool.getLastDecision(dir);
      assert.notDeepEqual(failed, prior);
      assert.equal(failed?.reason, "open-failed");
      assert.equal(failed?.sessionId, undefined);
      assert.match(
        describeSessionDecision(failed!),
        /^open failed · could not open a new ACP session/,
      );
      assert.ok(!JSON.stringify(failed).includes(SENTINEL));
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "a prewarmed agent is adopted, not reported as a reuse or a rebuild",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    try {
      const system = systemMessage("Stay brief.");
      await pool.prewarm(turnOptions(dir, []));

      await runTurn(
        pool,
        turnOptions(dir, [system, userMessage("First question")]),
      );

      const decision = pool.getLastDecision(dir);
      // The agent was open but had never been prompted: there is no conversation
      // to continue, and no handshake to pay either.
      assert.equal(decision?.reason, "adopted");
      assert.equal(decision?.reused, false);
      assert.match(describeSessionDecision(decision!), /^adopted · /);
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "an edited earlier message rebuilds and says the transcript diverged",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    try {
      const spawnLog = join(dir, "spawns.log");
      const args = [...turnOptions(dir, []).args!, "--spawn-log", spawnLog];
      const system = systemMessage("Stay brief.");
      const first: Message[] = [system, userMessage("First question")];
      const turn1 = await runTurn(pool, turnOptions(dir, first, { args }));

      // Pi's transcript was rewound and rewritten, so the delta no longer extends
      // what the agent already has and reusing it would answer the wrong history.
      await runTurn(
        pool,
        turnOptions(
          dir,
          [
            system,
            userMessage("First question, edited"),
            turn1.answer,
            userMessage("Second"),
          ],
          {
            args,
          },
        ),
      );

      const decision = pool.getLastDecision(dir);
      assert.equal(decision?.reason, "transcript-divergence");
      assert.match(decision?.detail ?? "", /an earlier message changed/);
      assert.equal(
        spawnCount(spawnLog),
        2,
        "the turn reused a session it should have rebuilt",
      );
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "a changed system prompt continues the warm session and re-states it in the delta",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    try {
      const spawnLog = join(dir, "spawns.log");
      const args = [...turnOptions(dir, []).args!, "--spawn-log", spawnLog];
      const first: Message[] = [userMessage("First question")];
      const turn1 = await runTurn(
        pool,
        turnOptions(dir, first, { args, systemPrompt: "Stay brief." }),
      );

      // Pi rebuilt its system prompt between turns. That used to replay the whole
      // transcript into a fresh agent; the instructions travel with the delta now.
      await runTurn(
        pool,
        turnOptions(dir, [...first, turn1.answer, userMessage("Second")], {
          args,
          systemPrompt: "Stay brief. Cite the files you read.",
        }),
      );

      const decision = pool.getLastDecision(dir);
      assert.equal(decision?.reason, "instructions-updated");
      assert.equal(decision?.reused, true);
      assert.doesNotMatch(describeSessionDecision(decision!), /rebuilt/);
      assert.equal(
        spawnCount(spawnLog),
        1,
        "the changed system prompt rebuilt the worker",
      );

      // The fake agent writes its report when it exits, so close the worker first.
      await pool.reset();
      const report = JSON.parse(readFileSync(join(dir, REPORT), "utf8")) as {
        prompts: string[];
      };
      const prompt = report.prompts.at(-1) ?? "";
      assert.match(prompt, /<system_instructions_update>/);
      assert.match(prompt, /Cite the files you read\./);
      assert.match(prompt, /Second/, "the delta's own message was dropped");
      assert.doesNotMatch(
        prompt,
        /First question/,
        "the delta replayed history the agent already had",
      );
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "a retried reply rebuilds and names the reply, not the transcript",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    try {
      const system = systemMessage("Stay brief.");
      const first: Message[] = [system, userMessage("First question")];
      await runTurn(pool, turnOptions(dir, first));

      // A retry replaced the stored reply: same inputs, different assistant turn.
      await runTurn(
        pool,
        turnOptions(dir, [
          system,
          userMessage("First question"),
          reply("a different reply"),
          userMessage("Second"),
        ]),
      );

      const decision = pool.getLastDecision(dir);
      assert.equal(decision?.reason, "transcript-divergence");
      assert.match(
        decision?.detail ?? "",
        /the last reply changed \(edited or retried\)/,
      );
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "changing Pi's client tools rebuilds, and the reason names no fingerprint",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    try {
      const system = systemMessage("Stay brief.");
      const first: Message[] = [system, userMessage("First question")];
      const turn1 = await runTurn(pool, turnOptions(dir, first));

      await runTurn(
        pool,
        turnOptions(dir, [...first, turn1.answer, userMessage("Second")], {
          capabilities: { fs: { writeTextFile: true }, terminal: false },
        }),
      );

      const decision = pool.getLastDecision(dir);
      assert.equal(decision?.reason, "capabilities-changed");
      const line = describeSessionDecision(decision!);
      assert.match(line, /Pi's client tools changed/);
      // The capability fingerprint is diagnostic state, not something to print:
      // it would outlive the branch that owns capability negotiation.
      assert.doesNotMatch(line, /write|terminal|→/);
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "a timed-out prompt is why the next turn has to start cold",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    try {
      await assert.rejects(
        pool.runTurn(
          turnOptions(
            dir,
            [systemMessage("Stay brief."), userMessage("Do it")],
            {
              args: [
                FAKE_AGENT,
                "--behavior",
                "hang",
                "--report",
                join(dir, REPORT),
              ],
              timeoutMs: 300,
              abortGraceMs: 50,
            },
          ),
        ),
      );

      const timedOut = pool.getLastDecision(dir);
      assert.equal(timedOut?.dropped, "timeout");
      assert.match(
        describeSessionDecision(timedOut!),
        /then closed after its prompt timed out/,
      );

      // The closed session cannot be reused, and the rebuild says why it is gone.
      await runTurn(pool, turnOptions(dir, [userMessage("Try again")]));
      const rebuilt = pool.getLastDecision(dir);
      assert.equal(rebuilt?.reason, "cold-start");
      assert.match(
        rebuilt?.detail ?? "",
        /the previous one closed after its prompt timed out/,
      );
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "a cancelled turn is reported as the reason its session went away",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    const abort = new AbortController();
    try {
      const turn = pool.runTurn(
        turnOptions(dir, [userMessage("Slow task")], {
          args: [
            FAKE_AGENT,
            "--behavior",
            "slow",
            "--report",
            join(dir, REPORT),
          ],
          abortGraceMs: 50,
          timeoutMs: 2_000,
          signal: abort.signal,
          // A text update proves this is a mid-prompt cancel, not a startup cancel.
          onTextDelta: () => abort.abort(),
        }),
      );
      const result = await turn;

      assert.equal(result.cancelled, true);
      assert.equal(pool.getStatus(dir), undefined);
      assert.equal(pool.getLastDecision(dir)?.dropped, "cancelled");
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "an agent error is not retained in the decision it caused",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    try {
      await assert.rejects(
        pool.runTurn(
          turnOptions(dir, [userMessage("Do it")], {
            args: [
              FAKE_AGENT,
              "--behavior",
              "exit-mid",
              "--report",
              join(dir, REPORT),
              "--error-sentinel",
              SENTINEL,
            ],
          }),
        ),
        (error: unknown) => {
          // The sentinel really is in the failure the user is shown for the turn.
          assert.match((error as Error).message, new RegExp(SENTINEL));
          return true;
        },
      );

      const decision = pool.getLastDecision(dir);
      assert.equal(decision?.dropped, "error");
      // Not retained at all: the decision is a reason, not a copy of the failure.
      assert.doesNotMatch(JSON.stringify(decision), new RegExp(SENTINEL));
      assert.match(
        describeSessionDecision(decision!),
        /then closed after a turn failed/,
      );
    } finally {
      await pool.reset();
    }
  }),
);

test("describeSessionDecision states the reason, its age, and any close", () => {
  const base = { reused: false, sessionId: "sess-1", dropped: undefined };
  assert.equal(
    describeSessionDecision(
      {
        ...base,
        reason: "reused",
        reused: true,
        detail: "the transcript continued the warm session",
        at: 1_000,
      },
      7_200,
    ),
    "reused · the transcript continued the warm session · 6.2s ago",
  );
  assert.equal(
    describeSessionDecision(
      {
        ...base,
        reason: "cold-start",
        detail:
          "no warm session: the previous one closed after its prompt timed out",
        at: 5_000,
        dropped: "timeout",
      },
      8_000,
    ),
    "rebuilt · no warm session: the previous one closed after its prompt timed out · " +
      "3s ago · then closed after its prompt timed out",
  );
  assert.equal(
    describeSessionDecision(
      {
        ...base,
        reason: "adopted",
        detail: "adopted the prewarmed agent before its first prompt",
        at: 0,
      },
      0,
    ),
    "adopted · adopted the prewarmed agent before its first prompt · 0ms ago",
  );
  assert.equal(
    describeSessionDecision(
      {
        ...base,
        reason: "abandoned-prompt",
        detail: "the parked turn was cancelled",
        at: 0,
      },
      90_000,
    ),
    "rebuilt · the parked turn was cancelled · 1m30s ago",
  );
});

/**
 * Why the two end-to-end shim tests cannot run on Windows.
 *
 * The harness has to hand the extension a binary path with no argv, so the
 * fake agent is reached through a `#!/bin/sh` shim. Windows has no shebang
 * support, and a `.cmd` shim cannot stand in: Node refuses to spawn `.cmd` or
 * `.bat` without `shell: true` (EINVAL), while the extension spawns the agent
 * without a shell on purpose so arguments are never re-parsed by `cmd.exe`.
 * The invariants those tests guard are asserted on Windows by the
 * `describeSessionDecision` redaction test below, which needs no child process.
 */
const WINDOWS_SHIM_REASON =
  "needs a shebang shim; Windows cannot spawn a .cmd without a shell";

test(
  "a decision never renders text that came from the conversation or environment",
  {
    // Runs everywhere, including Windows, where the two shim tests below cannot:
    // the guard is structural, so it does not need a spawned agent.
  },
  () => {
    const base = {
      detail: "the transcript continued the warm session",
      reused: true,
      at: 0,
      sessionId: "session-1",
    };
    const reused = describeSessionDecision({ ...base, reason: "reused" }, 0);
    assert.equal(
      reused,
      "reused · the transcript continued the warm session · 0ms ago",
    );

    // `/vibe` output ends up pasted into bug reports. A decision record carries a
    // fixed detail string and flags, so even a record smeared with hostile fields
    // must render exactly as the clean one.
    const poisoned = {
      ...base,
      reason: "reused",
      prompt: "PROMPT-TEXT-MUST-NOT-BE-LOGGED",
      env: { MISTRAL_API_KEY: "sk-live-must-not-be-printed" },
      error: SENTINEL,
      transcript: [{ role: "user", content: "Second question" }],
    } as unknown as Parameters<typeof describeSessionDecision>[0];
    const rendered = describeSessionDecision(poisoned, 0);
    assert.equal(rendered, reused);
    assert.doesNotMatch(
      rendered,
      /PROMPT-TEXT-MUST-NOT-BE-LOGGED|sk-live|Second question/,
    );
    assert.doesNotMatch(rendered, new RegExp(SENTINEL));

    // The failure wording names the fixed reason and the drop, never the error.
    const failed = describeSessionDecision(
      {
        ...base,
        reason: "cold-start",
        detail: "no warm session for this workspace",
        reused: false,
        dropped: "error",
      },
      0,
    );
    assert.match(failed, /then closed after a turn failed/);
    assert.doesNotMatch(failed, new RegExp(SENTINEL));
  },
);

/** An executable ACP agent the `/vibe` handler can spawn knowing no argv. */
function writeAgentShim(dir: string, ...extra: string[]): string {
  const shim = join(dir, "vibe-acp");
  writeFileSync(
    shim,
    `#!/bin/sh\nexec "${process.execPath}" "${FAKE_AGENT}" --report "${join(dir, REPORT)}" ` +
      `${extra.map((arg) => `"${arg}"`).join(" ")} "$@"\n`,
  );
  chmodSync(shim, 0o755);
  return shim;
}

interface ExtensionHarness {
  /** Resolve provider auth against a binary, as the host does on selection. */
  useBinary: (bin: string, env?: Record<string, string>) => Promise<void>;
  stream: (
    messages: Message[],
    sessionId?: string,
  ) => Promise<AssistantMessageEvent>;
  modelSelect: (provider: string) => Promise<void>;
  /** Fire Pi's `session_tree`, optionally under another Pi session id. */
  tree: (nextSessionId?: string) => Promise<void>;
  command: (args: string) => Promise<void>;
  shutdown: () => Promise<void>;
  /** Fire one of Pi's agent events at the extension. */
  emit: (
    event: {
      type: string;
      message?: unknown;
      text?: string;
      streamingBehavior?: string;
    },
    sessionId?: string,
  ) => Promise<void>;
  notifications: string[];
}

/** Wire the extension to a temp workspace with no UI, capturing its output. */
async function startExtension(
  dir: string,
  options: {
    branch?: Array<Record<string, unknown>>;
    sessionId?: string;
    reason?: "startup" | "reload" | "new" | "resume" | "fork";
    /** Every entry in the Pi session, including branches the leaf is not on. */
    entries?: Array<Record<string, unknown>>;
  } = {},
): Promise<ExtensionHarness> {
  const notifications: string[] = [];
  const branch = options.branch ?? [];
  const allEntries = options.entries ?? branch;
  const sessionId = options.sessionId ?? "test-session";
  const hooks = new Map<
    string,
    (event: unknown, ctx: unknown) => Promise<void>
  >();
  let provider: VibeProviderHandle | undefined;
  let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;

  const host = {
    on: ((
      name: string,
      fn: (event: unknown, ctx: unknown) => Promise<void>,
    ) => {
      hooks.set(name, fn);
      return () => undefined;
    }) as unknown as ExtensionAPI["on"],
    registerProvider: ((value: typeof provider) => {
      provider = value;
    }) as unknown as ExtensionAPI["registerProvider"],
    registerTool: (() => undefined) as unknown as ExtensionAPI["registerTool"],
    getActiveTools: (() => []) as unknown as ExtensionAPI["getActiveTools"],
    registerCommand: ((
      _name: string,
      definition: { handler: typeof handler },
    ) => {
      handler = definition.handler;
    }) as unknown as ExtensionAPI["registerCommand"],
    appendEntry: ((customType: string, data?: unknown) => {
      branch.push({ type: "custom", customType, data });
    }) as unknown as ExtensionAPI["appendEntry"],
  };
  extension(host as unknown as ExtensionAPI);

  const ui = {
    notify: (text: string) => notifications.push(text),
    confirm: async () => false,
    select: async () => undefined,
    setStatus: () => undefined,
  };
  const ctx = {
    cwd: dir,
    hasUI: false,
    ui,
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => branch,
      getEntries: () => allEntries,
    },
  };
  const contextFor = (nextSessionId: string) => ({
    ...ctx,
    sessionManager: {
      getSessionId: () => nextSessionId,
      getBranch: () => branch,
      getEntries: () => allEntries,
    },
  });
  await hooks.get("session_start")?.(
    { type: "session_start", reason: options.reason ?? "startup" },
    ctx,
  );

  const model = modelFromDiscovery({
    id: "fake-one",
    name: "Fake One",
    thinkingLevels: ["off", "low", "high"],
  });

  return {
    notifications,
    async useBinary(bin, env = {}) {
      provider!.setEnv({ ...env, VIBE_ACP_BIN: bin });
    },
    async stream(messages, nextSessionId) {
      const stream = provider!.streamSimple!(
        model,
        { messages } as TranscriptContext,
        nextSessionId === undefined ? undefined : { sessionId: nextSessionId },
      );
      let last: AssistantMessageEvent | undefined;
      for await (const event of stream) {
        last = event;
      }
      assert.ok(last, "the turn produced no events");
      return last!;
    },
    async modelSelect(providerId) {
      const selected =
        providerId === "vibe"
          ? model
          : ({ provider: providerId, id: "other" } as any);
      await hooks.get("model_select")?.({ model: selected }, ctx);
    },
    async command(args) {
      assert.ok(handler, "the /vibe command was registered");
      await handler!(args, ctx);
    },
    /** Fire Pi's `session_tree`, optionally under a different Pi session. */
    async tree(nextSessionId: string = sessionId) {
      await hooks.get("session_tree")?.({}, contextFor(nextSessionId));
    },
    async emit(event, nextSessionId) {
      const hook = hooks.get(event.type);
      assert.ok(hook, `the extension does not listen to ${event.type}`);
      await hook(
        event,
        nextSessionId === undefined ? ctx : contextFor(nextSessionId),
      );
    },
    async shutdown() {
      await hooks.get("session_shutdown")?.({}, ctx);
    },
  };
}

/** Run a test body with `VIBE_ACP_BIN` set, restoring it afterwards. */
async function withBin<T>(bin: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.VIBE_ACP_BIN;
  process.env.VIBE_ACP_BIN = bin;
  try {
    return await fn();
  } finally {
    if (previous === undefined) {
      delete process.env.VIBE_ACP_BIN;
    } else {
      // eslint-disable-next-line require-atomic-updates -- This restores the saved value.
      process.env.VIBE_ACP_BIN = previous;
    }
  }
}

/** Run one parked extension turn and return the fake agent's prompt texts. */
async function extensionSteeringPrompts(
  dir: string,
  messages: Message[],
  recorded: unknown[],
  options: {
    sessionId?: string;
    beforeResume?: (app: ExtensionHarness) => Promise<void>;
  } = {},
): Promise<string[]> {
  const reportPath = join(dir, REPORT);
  const shim = writeAgentShim(dir, "--behavior", "client-tools-once");
  const sessionId = options.sessionId ?? "test-session";
  return withBin(shim, async () => {
    const app = await startExtension(dir, { sessionId });
    await app.useBinary(shim, { PI_VIBE_ACP_CLIENT_TOOLS: "1" });
    try {
      const system = {
        role: "system",
        content: "Stay brief.",
        timestamp: 1,
        toolsAdded: [
          {
            name: "write",
            description: "Write",
            parameters: { type: "object", properties: {} },
          },
        ],
      } as unknown as Message;
      const opening: Message = {
        role: "user",
        content: "do it",
        timestamp: 2,
      };
      await app.emit({ type: "agent_start" }, sessionId);
      await app.emit({ type: "message_end", message: opening }, sessionId);
      const parked = await app.stream([system, opening], sessionId);
      assert.ok(
        parked.type === "done" && parked.reason === "toolUse",
        JSON.stringify(parked),
      );
      const call = parked.message.content.find(
        (block) => block.type === "toolCall",
      );
      assert.ok(call?.type === "toolCall");

      const result: Message = {
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        content: [{ type: "text", text: "Wrote note.txt" }],
        isError: false,
        timestamp: 3,
      };
      for (const message of recorded) {
        // eslint-disable-next-line no-await-in-loop -- Events retain transcript order.
        await app.emit({ type: "message_end", message }, sessionId);
      }
      await options.beforeResume?.(app);
      const done = await app.stream(
        [system, opening, parked.message, result, ...messages],
        sessionId,
      );
      assert.equal(done.type, "done");
    } finally {
      await app.shutdown();
    }
    return (
      JSON.parse(readFileSync(reportPath, "utf8")) as {
        prompts: string[];
      }
    ).prompts;
  });
}

test(
  "steering Pi recorded reaches Vibe mid-run; notes added to one request do not",
  { skip: process.platform === "win32" ? WINDOWS_SHIM_REASON : false },
  withTempDir(async (dir) => {
    const typed: Message = {
      role: "user",
      content: "typed steering",
      timestamp: 4,
    };
    const custom: Message = {
      role: "user",
      content: "extension steering",
      timestamp: 5,
    };
    const note: Message = {
      role: "user",
      content: "<working-notes>",
      timestamp: 6,
    };
    const prompts = await extensionSteeringPrompts(
      dir,
      [typed, custom, note],
      [typed, { ...custom, role: "custom", customType: "x" }],
    );
    assert.deepEqual(prompts.slice(1), [
      "User:\ntyped steering\n\nUser:\nextension steering",
    ]);
  }),
);

test(
  "session B agent start preserves session A recorded steering",
  { skip: process.platform === "win32" ? WINDOWS_SHIM_REASON : false },
  withTempDir(async (dir) => {
    const steering: Message = {
      role: "user",
      content: "session A steering",
      timestamp: 4,
    };
    const prompts = await extensionSteeringPrompts(
      dir,
      [steering],
      [steering],
      {
        sessionId: "session-a",
        beforeResume: (app) => app.emit({ type: "agent_start" }, "session-b"),
      },
    );
    assert.deepEqual(prompts.slice(1), ["session A steering"]);
  }),
);

test(
  "a note sharing a steering timestamp is not treated as recorded",
  { skip: process.platform === "win32" ? WINDOWS_SHIM_REASON : false },
  withTempDir(async (dir) => {
    const steering: Message = {
      role: "user",
      content: "real steering",
      timestamp: 4,
    };
    const note: Message = {
      role: "user",
      content: "<working-notes>",
      timestamp: 4,
    };
    const prompts = await extensionSteeringPrompts(
      dir,
      [steering, note],
      [steering],
    );
    assert.deepEqual(prompts.slice(1), ["real steering"]);
  }),
);

test(
  "a note-only resume sends no follow-up prompt",
  { skip: process.platform === "win32" ? WINDOWS_SHIM_REASON : false },
  withTempDir(async (dir) => {
    const note: Message = {
      role: "user",
      content: "<working-notes>",
      timestamp: 4,
    };
    const prompts = await extensionSteeringPrompts(dir, [note], []);
    assert.deepEqual(prompts.slice(1), []);
  }),
);

test(
  "a steer input interrupts a pending prompt and the host reprompts canonically",
  { skip: process.platform === "win32" ? WINDOWS_SHIM_REASON : false },
  withTempDir(async (dir) => {
    const gate = join(dir, "steering-gate");
    const shim = writeAgentShim(
      dir,
      "--behavior",
      "provider-steering-pending",
      "--prompt-gate",
      gate,
    );

    await withBin(shim, async () => {
      const branch: Array<Record<string, unknown>> = [];
      const app = await startExtension(dir, { branch });
      await app.useBinary(shim);
      const system = systemMessage("Stay brief.");
      const opening = userMessage("start");
      const steering = userMessage("steer while busy");
      let streaming: Promise<AssistantMessageEvent> | undefined;
      try {
        await app.emit({ type: "agent_start" });
        await app.emit({ type: "message_end", message: opening });
        streaming = app.stream([system, opening]);
        await waitFor(
          () => existsSync(`${gate}.received`),
          "the first ACP prompt to pend",
        );
        await app.emit({
          type: "input",
          text: "steer while busy",
          streamingBehavior: "steer",
        });
        const first = await streaming;
        assert.ok(first.type === "done");
        assert.equal(first.reason, "stop");
        assert.equal(first.message.stopReason, "stop");
        assert.ok(
          !first.message.content.some(
            (block) =>
              block.type === "text" &&
              block.text.includes("(Vibe returned no text)"),
          ),
          "steer cancellation invented an empty-answer fallback",
        );
        assert.equal(
          first.message.content.some((block) => block.type === "toolCall"),
          false,
          "the interrupted result contained a tool call",
        );
        assert.equal(
          first.message.content.some(
            (block) => block.type === "text" && block.text.trim().length > 0,
          ),
          false,
          "the empty interrupted result gained visible answer text",
        );

        const firstReport = JSON.parse(
          readFileSync(join(dir, REPORT), "utf8"),
        ) as {
          prompts: string[];
          cancelReceived: boolean;
          overlaps: number;
          newSessionIds: string[];
          closedSessionIds: string[];
        };
        assert.equal(firstReport.cancelReceived, true);
        assert.equal(firstReport.overlaps, 0);
        assert.equal(firstReport.prompts.length, 1);
        assert.ok(!firstReport.prompts[0]!.includes("steer while busy"));
        assert.equal(firstReport.newSessionIds.length, 1);
        assert.ok(
          firstReport.closedSessionIds.includes(firstReport.newSessionIds[0]!),
        );
        assert.equal(
          branch.filter((entry) => entry.customType === "vibe-acp-session")
            .length,
          0,
          "the interrupted turn committed a sync point",
        );

        // The fixture gates the first prompt of each agent process. Release it
        // before the canonical reprompt so only the interrupted prompt is held.
        // This manual stream checks provider mapping only. The real AgentSession
        // case below covers host queueing and canonical delivery.
        writeFileSync(gate, "");
        const second = await app.stream([
          system,
          opening,
          first.message,
          steering,
        ]);
        assert.equal(second.type, "done");
      } finally {
        writeFileSync(gate, "");
        await app.shutdown();
        await streaming?.catch(() => undefined);
      }

      const secondReport = JSON.parse(
        readFileSync(join(dir, REPORT), "utf8"),
      ) as { prompts: string[]; overlaps: number; newSessionIds: string[] };
      assert.equal(secondReport.overlaps, 0);
      assert.equal(secondReport.prompts.length, 1);
      assert.equal(
        secondReport.prompts[0]!.split("steer while busy").length - 1,
        1,
        "the canonical message was not delivered exactly once",
      );
      assert.equal(secondReport.newSessionIds.length, 1);
      assert.equal(
        branch.filter((entry) => entry.customType === "vibe-acp-session")
          .length,
        1,
        "the canonical reprompt did not commit its sync point",
      );
    });
  }),
);

test(
  "followUp input does not interrupt the active prompt",
  { skip: process.platform === "win32" ? WINDOWS_SHIM_REASON : false },
  withTempDir(async (dir) => {
    const gate = join(dir, "steering-gate");
    const shim = writeAgentShim(
      dir,
      "--behavior",
      "provider-steering-pending",
      "--prompt-gate",
      gate,
    );
    await withBin(shim, async () => {
      const app = await startExtension(dir);
      await app.useBinary(shim);
      const opening = userMessage("start");
      try {
        await app.emit({ type: "agent_start" });
        await app.emit({ type: "message_end", message: opening });
        const streaming = app.stream([systemMessage("Stay brief."), opening]);
        await waitFor(
          () => existsSync(`${gate}.received`),
          "the first ACP prompt to pend",
        );
        await app.emit({
          type: "input",
          text: "later",
          streamingBehavior: "followUp",
        });
        writeFileSync(gate, "");
        const done = await streaming;
        assert.equal(done.type, "done");
      } finally {
        writeFileSync(gate, "");
        await app.shutdown();
      }
      const report = JSON.parse(readFileSync(join(dir, REPORT), "utf8")) as {
        cancelReceived: boolean;
        prompts: string[];
      };
      assert.equal(report.cancelReceived, false);
      assert.equal(report.prompts.length, 1);
    });
  }),
);

test(
  "the real AgentSession steers once through its canonical queue",
  {
    timeout: 20_000,
    skip: process.platform === "win32" ? WINDOWS_SHIM_REASON : false,
  },
  withTempDir(async (dir) => {
    const gate = join(dir, "steering-gate");
    const shim = writeAgentShim(
      dir,
      "--behavior",
      "provider-steering-pending",
      "--prompt-gate",
      gate,
      "--image-capability",
      "true",
    );
    const previousBin = process.env.VIBE_ACP_BIN;
    process.env.VIBE_ACP_BIN = shim;
    let secondReport:
      | {
          prompts: string[];
          promptContents: Array<
            Array<{ type: string; data?: string; mimeType?: string }>
          >;
          overlaps: number;
          newSessionIds: string[];
        }
      | undefined;
    try {
      const agentDir = join(dir, "agent");
      mkdirSync(agentDir, { recursive: true });
      const settingsManager = SettingsManager.inMemory();
      const modelRuntime = await ModelRuntime.create({
        authPath: join(agentDir, "auth.json"),
        modelsPath: join(agentDir, "models.json"),
        refreshOnCreate: false,
      });
      const resourceLoader = new DefaultResourceLoader({
        cwd: dir,
        agentDir,
        settingsManager,
        extensionFactories: [extension],
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
      });
      await resourceLoader.reload();
      const { session } = await createAgentSession({
        cwd: dir,
        agentDir,
        model: modelFromDiscovery({
          id: "fake-one",
          name: "Fake One",
          thinkingLevels: ["off", "low", "high"],
          imageInput: true,
        }),
        thinkingLevel: "off",
        modelRuntime,
        resourceLoader,
        tools: [],
        sessionManager: SessionManager.inMemory(dir),
        settingsManager,
      });
      let running: Promise<void> | undefined;
      let disposed = false;
      const shutdown = async () => {
        if (disposed) {
          return;
        }
        disposed = true;
        try {
          await session.extensionRunner.emit({
            type: "session_shutdown",
            reason: "quit",
          });
        } finally {
          session.dispose();
        }
      };
      try {
        const assistantMessages: AssistantMessage[] = [];
        let retryStarts = 0;
        session.subscribe((event) => {
          if (event.type === "auto_retry_start") {
            retryStarts += 1;
          }
          if (
            event.type === "message_end" &&
            event.message.role === "assistant"
          ) {
            assistantMessages.push(event.message);
          }
        });
        await session.bindExtensions({});
        running = session.prompt("start");
        await waitFor(
          () => existsSync(`${gate}.received`),
          "the real AgentSession prompt to pend",
        );
        await session.steer("steer while busy", [
          { type: "image", data: STEER_IMAGE, mimeType: "image/png" },
        ]);
        await waitFor(
          () => assistantMessages.length >= 1,
          "the interrupted assistant message",
        );
        const firstReport = JSON.parse(
          readFileSync(join(dir, REPORT), "utf8"),
        ) as {
          cancelReceived: boolean;
          cancelCount: number;
          prompts: string[];
        };
        assert.equal(firstReport.cancelReceived, true);
        assert.equal(firstReport.cancelCount, 1);
        assert.equal(firstReport.prompts.length, 1);
        assert.ok(!firstReport.prompts[0]!.includes("steer while busy"));
        writeFileSync(gate, "");
        await running;
        assert.equal(assistantMessages.length, 2);
        assert.equal(retryStarts, 0, "a steer consumed the host retry budget");
        const [interrupted, canonical] = assistantMessages;
        assert.ok(interrupted && canonical);
        // Host persistence retains the empty terminal entry. It must not gain
        // visible answer text, a fallback, or a tool call.
        assert.equal(
          interrupted.content.some((block) => block.type === "toolCall"),
          false,
        );
        assert.equal(
          interrupted.content.some(
            (block) => block.type === "text" && block.text.trim().length > 0,
          ),
          false,
        );
        assert.equal(
          canonical.content.some(
            (block) =>
              block.type === "text" &&
              block.text.includes("(Vibe returned no text)"),
          ),
          false,
        );
        assert.equal(
          canonical.content.some(
            (block) => block.type === "text" && block.text.trim().length > 0,
          ),
          true,
        );
        const messages = session.state.messages as Message[];
        const textOf = (message: Message): string =>
          typeof message.content === "string"
            ? message.content
            : message.content
                .map((block) => (block.type === "text" ? block.text : ""))
                .join("\n");
        const conversation = messages.filter(
          (message) => message.role === "user" || message.role === "assistant",
        );
        assert.deepEqual(
          conversation.map((message) => message.role),
          ["user", "assistant", "user", "assistant"],
        );
        assert.equal(textOf(conversation[2]!).trim(), "steer while busy");
        assert.equal(
          conversation.filter(
            (message) =>
              message.role === "user" &&
              textOf(message).includes("steer while busy"),
          ).length,
          1,
          "the host did not deliver the canonical steer exactly once",
        );
      } finally {
        writeFileSync(gate, "");
        await running?.catch(() => undefined);
        await shutdown();
      }
      secondReport = JSON.parse(readFileSync(join(dir, REPORT), "utf8")) as {
        prompts: string[];
        promptContents: Array<
          Array<{ type: string; data?: string; mimeType?: string }>
        >;
        overlaps: number;
        newSessionIds: string[];
      };
    } finally {
      if (previousBin === undefined) {
        delete process.env.VIBE_ACP_BIN;
      } else {
        // eslint-disable-next-line require-atomic-updates -- This restores the saved value.
        process.env.VIBE_ACP_BIN = previousBin;
      }
    }
    assert.ok(secondReport);
    assert.equal(secondReport.overlaps, 0);
    assert.equal(secondReport.prompts.length, 1);
    assert.doesNotMatch(secondReport.prompts[0]!, /\nAssistant:\n/);
    assert.equal(
      secondReport.prompts[0]!.split("steer while busy").length - 1,
      1,
      "the real host reprompt did not contain the canonical steer once",
    );
    assert.equal(secondReport.newSessionIds.length, 1);
    assert.deepEqual(
      secondReport.promptContents[0]?.filter((block) => block.type === "image"),
      [{ type: "image", data: STEER_IMAGE, mimeType: "image/png" }],
    );
  }),
);

test(
  "branch navigation keeps the warm worker instead of rebuilding it",
  { skip: process.platform === "win32" ? WINDOWS_SHIM_REASON : false },
  withTempDir(async (dir) => {
    const spawnLog = join(dir, "spawns.log");
    const shim = writeAgentShim(
      dir,
      "--behavior",
      "provider-multi",
      "--spawn-log",
      spawnLog,
    );

    await withBin(shim, async () => {
      const app = await startExtension(dir);
      await app.useBinary(shim);
      try {
        const messages: Message[] = [userMessage("First question")];
        const first = await app.stream(messages);
        assert.equal(first.type, "done");
        const answer = (
          first as Extract<AssistantMessageEvent, { type: "done" }>
        ).message;

        // Same Pi session, new leaf: the transcript check on the next turn decides.
        await app.tree();
        const second = await app.stream([
          ...messages,
          answer,
          userMessage("Second question"),
        ]);
        assert.equal(second.type, "done");
        await app.command("");

        assert.equal(
          spawnCount(spawnLog),
          1,
          "navigating the tree respawned the agent",
        );
        assert.match(app.notifications.join("\n"), /last turn: reused/);
      } finally {
        await app.shutdown();
      }
    });
  }),
);

test(
  "/vibe reads and writes every provider setting through arguments without a UI",
  withTempDir(async (dir) => {
    const app = await startExtension(dir);
    const read = async (args: string): Promise<string> => {
      app.notifications.length = 0;
      await app.command(args);
      assert.equal(app.notifications.length, 1);
      return app.notifications[0]!;
    };
    try {
      assert.equal(await read("mode"), "vibe mode: default (Vibe's config)");
      assert.equal(
        await read("permission"),
        "vibe permission: default (deny in bridge-only mode or without a UI, else ask)",
      );

      await app.command("mode accept-edits");
      await app.command("permission approve");
      await app.command("bridge off");
      await app.command("bridge-only off");

      assert.equal(await read("mode"), "vibe mode: accept-edits");
      assert.equal(await read("permission"), "vibe permission: approve");
      assert.equal(
        await read("bridge"),
        "vibe bridge: off (Pi tools over loopback MCP)",
      );
      assert.equal(
        await read("bridge-only"),
        "vibe bridge-only: off (default on; rebuilds the warm session on the next turn)",
      );

      await app.command("mode default");
      await app.command("permission default");
      await app.command("bridge on");
      await app.command("bridge-only on");

      assert.equal(await read("mode"), "vibe mode: default (Vibe's config)");
      assert.equal(
        await read("permission"),
        "vibe permission: default (deny in bridge-only mode or without a UI, else ask)",
      );
      assert.equal(
        await read("bridge"),
        "vibe bridge: on (Pi tools over loopback MCP)",
      );
      assert.equal(
        await read("bridge-only"),
        "vibe bridge-only: on (default on; rebuilds the warm session on the next turn)",
      );
    } finally {
      await app.shutdown();
    }
  }),
);

test(
  "/vibe names why the last turn reused its session without quoting prompts or env",
  { skip: process.platform === "win32" ? WINDOWS_SHIM_REASON : false },
  withTempDir(async (dir) => {
    const spawnLog = join(dir, "spawns.log");
    const shim = writeAgentShim(
      dir,
      "--behavior",
      "provider-multi",
      "--spawn-log",
      spawnLog,
    );
    const secret = "sk-live-must-not-be-printed";
    const prompt = "PROMPT-TEXT-MUST-NOT-BE-LOGGED";

    await withBin(shim, async () => {
      const app = await startExtension(dir);
      await app.useBinary(shim, { MISTRAL_API_KEY: secret });
      try {
        const messages: Message[] = [userMessage(prompt)];
        const first = await app.stream(messages);
        assert.equal(first.type, "done");
        const answer = (
          first as Extract<AssistantMessageEvent, { type: "done" }>
        ).message;
        await app.stream([...messages, answer, userMessage("Second question")]);

        await app.command("");

        const report = app.notifications.join("\n");
        assert.match(report, /agent: @mistralai\/mistral-vibe 3\.1\.4-fake/);
        assert.equal(
          spawnCount(spawnLog),
          1,
          "/vibe spawned a second agent despite the warm session",
        );
        assert.match(
          report,
          /last turn: reused · the transcript continued the warm session/,
        );
        assert.match(report, /warm session: /);
        // `/vibe` output gets pasted into bug reports: no prompts, no keys.
        assert.doesNotMatch(report, new RegExp(prompt));
        assert.doesNotMatch(report, /Second question/);
        assert.doesNotMatch(report, new RegExp(secret));
      } finally {
        await app.shutdown();
      }
    });
  }),
);

test(
  "a Vibe session persists in Pi entries across extension restarts and reloads with session/load",
  { skip: process.platform === "win32" ? WINDOWS_SHIM_REASON : false },
  withTempDir(async (dir) => {
    const shim = writeAgentShim(dir, "--behavior", "provider-multi");
    const branch: Array<Record<string, unknown>> = [];

    await withBin(shim, async () => {
      const firstApp = await startExtension(dir, { branch });
      await firstApp.useBinary(shim);
      let secondApp: ExtensionHarness | undefined;
      try {
        const firstMessages = [userMessage("First question")];
        const first = await firstApp.stream(firstMessages);
        assert.equal(first.type, "done");
        const answer = (
          first as Extract<AssistantMessageEvent, { type: "done" }>
        ).message;
        await firstApp.shutdown();

        const persisted = branch.find(
          (entry) => entry.customType === "vibe-acp-session",
        );
        assert.ok(
          persisted,
          "the completed turn wrote no durable session entry",
        );
        assert.doesNotMatch(JSON.stringify(persisted), /First question/);

        secondApp = await startExtension(dir, { branch });
        await secondApp.useBinary(shim);
        const second = await secondApp.stream([
          ...firstMessages,
          answer,
          userMessage("Second question"),
        ]);
        assert.equal(second.type, "done");
        await secondApp.command("");
        assert.match(
          secondApp.notifications.join("\n"),
          /last turn: restored · the persisted Vibe session was loaded/,
        );
        await secondApp.shutdown();
        const report = JSON.parse(readFileSync(join(dir, REPORT), "utf8"));
        assert.ok(
          report.loadSession,
          "the restored turn did not call session/load",
        );
        assert.deepEqual(report.prompts, ["Second question"]);
      } finally {
        await firstApp.shutdown();
        await secondApp?.shutdown();
      }
    });
  }),
);

test(
  "a forked Pi session starts a fresh Vibe session instead of appending to its parent's",
  { skip: process.platform === "win32" ? WINDOWS_SHIM_REASON : false },
  withTempDir(async (dir) => {
    const shim = writeAgentShim(dir, "--behavior", "provider-multi");
    const branch: Array<Record<string, unknown>> = [];

    await withBin(shim, async () => {
      const firstApp = await startExtension(dir, { branch });
      await firstApp.useBinary(shim);
      let forked: ExtensionHarness | undefined;
      try {
        const firstMessages = [userMessage("First question")];
        const first = await firstApp.stream(firstMessages);
        assert.equal(first.type, "done");
        const answer = (
          first as Extract<AssistantMessageEvent, { type: "done" }>
        ).message;
        await firstApp.shutdown();
        assert.ok(
          branch.some((entry) => entry.customType === "vibe-acp-session"),
          "the parent turn wrote no durable session entry",
        );

        forked = await startExtension(dir, { branch, reason: "fork" });
        await forked.useBinary(shim);
        const second = await forked.stream([
          ...firstMessages,
          answer,
          userMessage("Second question"),
        ]);
        assert.equal(second.type, "done");
        await forked.shutdown();
        const report = JSON.parse(readFileSync(join(dir, REPORT), "utf8"));
        assert.equal(
          report.loadSession,
          null,
          "the fork appended to its parent's Vibe session",
        );
        assert.equal(
          report.prompts.length,
          1,
          "the fork sent more than one prompt",
        );
        assert.match(
          report.prompts[0],
          /First question/,
          "the fork did not replay the branch transcript",
        );
      } finally {
        await firstApp.shutdown();
        await forked?.shutdown();
      }
    });
  }),
);

test(
  "a fork that quits before its first turn does not adopt the parent's session later",
  { skip: process.platform === "win32" ? WINDOWS_SHIM_REASON : false },
  withTempDir(async (dir) => {
    // The fork copies the parent's record and then leaves without a turn of its
    // own, so opening that branch again has only the parent's record to find.
    // Resuming it would hand the copy a conversation the parent may have since
    // continued, which is the same two-writers outcome the fork rule avoids.
    const shim = writeAgentShim(dir, "--behavior", "provider-multi");
    const branch: Array<Record<string, unknown>> = [];

    await withBin(shim, async () => {
      const parent = await startExtension(dir, { branch });
      await parent.useBinary(shim);
      let forked: ExtensionHarness | undefined;
      let reopened: ExtensionHarness | undefined;
      try {
        const firstMessages = [userMessage("First question")];
        const first = await parent.stream(firstMessages);
        assert.equal(first.type, "done");
        const answer = (
          first as Extract<AssistantMessageEvent, { type: "done" }>
        ).message;
        await parent.shutdown();

        forked = await startExtension(dir, { branch, reason: "fork" });
        await forked.shutdown();
        const recorded = branch
          .filter((entry) => entry.customType === "vibe-acp-session")
          .at(-1);
        assert.deepEqual(
          recorded?.data,
          { version: 1, cleared: true },
          "the fork left no record that it starts cold",
        );

        reopened = await startExtension(dir, { branch, reason: "resume" });
        await reopened.useBinary(shim);
        const turn = await reopened.stream([
          ...firstMessages,
          answer,
          userMessage("Second question"),
        ]);
        assert.equal(turn.type, "done");
        await reopened.shutdown();
        const report = JSON.parse(readFileSync(join(dir, REPORT), "utf8"));
        assert.equal(
          report.loadSession,
          null,
          "the reopened fork adopted its parent's Vibe session",
        );
        assert.match(
          report.prompts[0],
          /First question/,
          "the reopened fork did not replay the branch",
        );
      } finally {
        await parent.shutdown();
        await forked?.shutdown();
        await reopened?.shutdown();
      }
    });
  }),
);

test(
  "/vibe reset writes a tombstone so a restarted Pi session starts cold",
  { skip: process.platform === "win32" ? WINDOWS_SHIM_REASON : false },
  withTempDir(async (dir) => {
    const shim = writeAgentShim(dir, "--behavior", "provider-multi");
    const branch: Array<Record<string, unknown>> = [];

    await withBin(shim, async () => {
      const firstApp = await startExtension(dir, { branch });
      await firstApp.useBinary(shim);
      let secondApp: ExtensionHarness | undefined;
      try {
        const firstMessages = [userMessage("First question")];
        const first = await firstApp.stream(firstMessages);
        assert.equal(first.type, "done");
        const answer = (
          first as Extract<AssistantMessageEvent, { type: "done" }>
        ).message;
        await firstApp.command("reset");
        const latest = branch
          .filter((entry) => entry.customType === "vibe-acp-session")
          .at(-1);
        assert.deepEqual(latest?.data, { version: 1, cleared: true });
        await firstApp.shutdown();

        secondApp = await startExtension(dir, { branch });
        await secondApp.useBinary(shim);
        const second = await secondApp.stream([
          ...firstMessages,
          answer,
          userMessage("Second question"),
        ]);
        assert.equal(second.type, "done");
        await secondApp.command("");
        assert.match(
          secondApp.notifications.join("\n"),
          /last turn: rebuilt · no warm session/,
        );
        await secondApp.shutdown();
        const report = JSON.parse(readFileSync(join(dir, REPORT), "utf8"));
        assert.equal(report.loadSession, null);
        assert.ok(report.newSession);
      } finally {
        await firstApp.shutdown();
        await secondApp?.shutdown();
      }
    });
  }),
);

test(
  "a Vibe session that changed no persisted setting survives a model switch",
  { skip: process.platform === "win32" ? WINDOWS_SHIM_REASON : false },
  withTempDir(async (dir) => {
    const spawnLog = join(dir, "spawns.log");
    const shim = writeAgentShim(
      dir,
      "--behavior",
      "provider-multi",
      "--spawn-log",
      spawnLog,
    );

    await withBin(shim, async () => {
      const app = await startExtension(dir);
      await app.useBinary(shim);
      try {
        const firstMessages = [userMessage("First question")];
        const first = await app.stream(firstMessages);
        assert.equal(first.type, "done");
        const answer = (
          first as Extract<AssistantMessageEvent, { type: "done" }>
        ).message;

        await app.modelSelect("other");
        await app.modelSelect("vibe");
        const second = await app.stream([
          ...firstMessages,
          answer,
          userMessage("Second question"),
        ]);
        assert.equal(second.type, "done");
        assert.equal(
          spawnCount(spawnLog),
          1,
          "the switch away disposed a worker that changed no persisted config",
        );

        await app.command("");
        assert.match(
          app.notifications.join("\n"),
          /last turn: reused · the transcript continued the warm session/,
        );
      } finally {
        await app.shutdown();
      }
    });
  }),
);

test(
  "/vibe reports a failed turn without repeating the agent's error text",
  { skip: process.platform === "win32" ? WINDOWS_SHIM_REASON : false },
  withTempDir(async (dir) => {
    const shim = writeAgentShim(
      dir,
      "--behavior",
      "exit-mid",
      "--error-sentinel",
      SENTINEL,
    );

    await withBin(shim, async () => {
      const app = await startExtension(dir);
      await app.useBinary(shim);
      try {
        const last = await app.stream([userMessage("Do it")]);
        assert.equal(last.type, "error");
        // The agent's failure text reaches Pi for the turn itself...
        assert.match(
          (last as { error: { errorMessage: string } }).error.errorMessage,
          new RegExp(SENTINEL),
        );

        await app.command("");

        const report = app.notifications.join("\n");
        // ...but `/vibe` reports the fixed reason and nothing derived from it.
        assert.match(
          report,
          /last turn: rebuilt · no warm session for this workspace/,
        );
        assert.match(report, /then closed after a turn failed/);
        assert.doesNotMatch(report, new RegExp(SENTINEL));
        assert.doesNotMatch(report, /exploded/);
      } finally {
        await app.shutdown();
      }
    });
  }),
);

test(
  "a rewind to an older branch point does not load the Vibe session ahead of it",
  { skip: process.platform === "win32" ? WINDOWS_SHIM_REASON : false },
  withTempDir(async (dir) => {
    // Vibe cannot rewind, so the record on an older branch names a conversation
    // that already contains the turns the user discarded. Only the records
    // outside the active branch show that, which is why the check reads them.
    const spawnLog = join(dir, "spawns.log");
    const shim = writeAgentShim(
      dir,
      "--behavior",
      "provider-multi",
      "--spawn-log",
      spawnLog,
    );
    const branch: Array<Record<string, unknown>> = [];

    await withBin(shim, async () => {
      const firstApp = await startExtension(dir, { branch });
      await firstApp.useBinary(shim);
      let rewound: ExtensionHarness | undefined;
      try {
        const firstInput = [userMessage("First question")];
        const first = await firstApp.stream(firstInput);
        assert.equal(first.type, "done");
        const firstAnswer = (
          first as Extract<AssistantMessageEvent, { type: "done" }>
        ).message;
        const second = await firstApp.stream([
          ...firstInput,
          firstAnswer,
          userMessage("Second question"),
        ]);
        assert.equal(second.type, "done");
        await firstApp.shutdown();

        const records = branch.filter(
          (entry) => entry.customType === "vibe-acp-session",
        );
        assert.equal(
          records.length,
          2,
          "two completed turns wrote fewer than two records",
        );
        // Rewind to the first record: the branch loses the second turn, while the
        // Pi session still holds the record that reached it.
        const truncated = branch.slice(0, branch.indexOf(records[0]!) + 1);
        const spawnedBefore = spawnCount(spawnLog);

        rewound = await startExtension(dir, {
          branch: truncated,
          entries: [...branch],
        });
        await rewound.useBinary(shim);
        // Starting the session must not spawn anything: a prewarm here would be
        // the conversation the refusal just rejected.
        assert.equal(
          spawnCount(spawnLog),
          spawnedBefore,
          "the rewound branch prewarmed anyway",
        );
        const third = await rewound.stream([
          ...firstInput,
          firstAnswer,
          userMessage("Second question, retried"),
        ]);
        assert.equal(third.type, "done");
        await rewound.command("");
        assert.match(rewound.notifications.join("\n"), /last turn: rebuilt/);
        assert.doesNotMatch(
          rewound.notifications.join("\n"),
          /restored/,
          "the rewound branch reported a restore",
        );
        await rewound.shutdown();
        // One cold worker for the rewound turn, and no loaded conversation.
        assert.equal(
          spawnCount(spawnLog),
          spawnedBefore + 1,
          "the rewound branch restored the conversation anyway",
        );
        const report = JSON.parse(readFileSync(join(dir, REPORT), "utf8"));
        assert.equal(
          report.loadSession,
          null,
          "the rewound branch loaded a conversation that is ahead of it",
        );
      } finally {
        await firstApp.shutdown();
        await rewound?.shutdown();
      }
    });
  }),
);
