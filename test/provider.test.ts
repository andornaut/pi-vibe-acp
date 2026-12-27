import "./vibe-home.js";

import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  type AssistantMessage,
  type AssistantMessageEvent,
  type AuthContext,
  getSupportedThinkingLevels,
  type Message,
  type Model,
  type ModelsRefreshOptions,
  type ModelsRefreshResult,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  calculateContextTokens,
  estimateTokens,
} from "@earendil-works/pi-coding-agent";

import {
  AcpClient,
  PROMPT_MAX_TIMEOUT_ENV,
} from "../extensions/lib/acp-client.js";
import {
  createVibeProvider,
  createVibeRuntime,
  VIBE_API_ID,
  VIBE_PROVIDER_ID,
} from "../extensions/lib/provider.js";
import {
  buildThinkingLevelMap,
  discoverVibeModels,
  isVibeAcpAvailable,
  modelFromDiscovery,
  refreshVibeModelsInRegistry,
} from "../extensions/lib/provider-models.js";
import {
  describeLaunch,
  fingerprintMessages,
  parsePersistedVibeSession,
  renderColdPrompt,
  renderDeltaPrompt,
  VibeSessionPool,
} from "../extensions/lib/provider-session.js";
import {
  sessionClaimFiles,
  sessionLockDir,
} from "../extensions/lib/session-lock.js";
import { reconcileTurnUsage, subtractUsage } from "../extensions/lib/vibe.js";
import {
  claimOutside,
  delay,
  FAKE_AGENT,
  type FakeReport,
  holdClaimOutside,
  waitFor,
} from "./helpers.js";

function withTempDir(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-vibe-provider-test-"));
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

function imageUserMessage(
  text: string,
  data: string,
  mimeType = "image/png",
): Message {
  return {
    role: "user",
    content: [
      { type: "text", text },
      { type: "image", data, mimeType },
    ],
    timestamp: Date.now(),
  };
}

function imageToolResultMessage(
  toolCallId: string,
  text: string,
  data: string,
  mimeType = "image/png",
): Message {
  return {
    role: "toolResult",
    toolCallId,
    toolName: "tool",
    content: [
      { type: "text", text },
      { type: "image", data, mimeType },
    ],
    isError: false,
    timestamp: Date.now(),
  };
}

function systemMessage(text: string): Message {
  return { role: "system", content: text, timestamp: Date.now() };
}

function fakeModel(
  id = "fake-one",
  imageInput = false,
): Model<typeof VIBE_API_ID> {
  return modelFromDiscovery({
    id,
    name: `Fake (${id})`,
    thinkingLevels: ["off", "low", "high"],
    imageInput,
  });
}

function authCtx(vars: Record<string, string | undefined> = {}): AuthContext {
  return {
    env: async (name) => vars[name],
    fileExists: async () => false,
  };
}

function transcript(messages: Message[]): TranscriptContext {
  return { messages } as TranscriptContext;
}

function textOf(events: AssistantMessageEvent[]): string {
  const last = events.at(-1);
  assert.equal(last?.type, "done");
  const message = (last as Extract<AssistantMessageEvent, { type: "done" }>)
    .message;
  return message.content
    .filter(
      (block): block is { type: "text"; text: string } => block.type === "text",
    )
    .map((block) => block.text)
    .join("");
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
  assert.equal(last?.type, "done");
  return (last as Extract<AssistantMessageEvent, { type: "done" }>).message;
}

test("buildThinkingLevelMap marks unsupported levels null so Pi only offers advertised ones", () => {
  const large = modelFromDiscovery({
    id: "mistral-large-4-0",
    name: "Mistral Large 4",
    thinkingLevels: ["low", "medium", "high"],
  });
  assert.deepEqual(getSupportedThinkingLevels(large), [
    "low",
    "medium",
    "high",
  ]);

  const medium = modelFromDiscovery({
    id: "mistral-medium-latest",
    name: "Mistral Medium",
    thinkingLevels: ["off", "high"],
  });
  assert.deepEqual(getSupportedThinkingLevels(medium), ["off", "high"]);

  const noThinking = modelFromDiscovery({
    id: "plain",
    name: "Plain",
    thinkingLevels: ["off"],
  });
  assert.equal(noThinking.reasoning, false);
  assert.equal(buildThinkingLevelMap(["off"]), undefined);
  assert.deepEqual(getSupportedThinkingLevels(noThinking), ["off"]);
});

test("model discovery strips hosted display suffixes without changing ids or other names", () => {
  const hosted = modelFromDiscovery({
    id: "glm-5-3",
    name: "GLM 5.3 (Mistral hosted)",
    thinkingLevels: ["off"],
    imageInput: true,
  });
  assert.equal(hosted.id, "glm-5-3");
  assert.equal(hosted.name, "GLM 5.3");
  assert.deepEqual(hosted.input, ["text", "image"]);

  const mixedCase = modelFromDiscovery({
    id: "fake-two",
    name: "Fake Two (mistral HOSTED)  ",
    thinkingLevels: ["off"],
  });
  assert.equal(mixedCase.id, "fake-two");
  assert.equal(mixedCase.name, "Fake Two");
  assert.deepEqual(mixedCase.input, ["text"]);

  const ordinary = modelFromDiscovery({
    id: "custom",
    name: "Mistral hosted model (custom)",
    thinkingLevels: ["off"],
  });
  assert.equal(ordinary.name, "Mistral hosted model (custom)");
});

test("isVibeAcpAvailable detects an executable binary and rejects missing ones", () => {
  assert.equal(isVibeAcpAvailable(process.execPath), true);
  assert.equal(
    isVibeAcpAvailable("/definitely/missing/vibe-acp-binary"),
    false,
  );
});

test(
  "isVibeAcpAvailable uses Windows Path and native executable suffixes",
  withTempDir((dir) => {
    const exe = join(dir, "vibe-acp.exe");
    writeFileSync(exe, "");
    writeFileSync(join(dir, "vibe.acp.exe"), "");
    writeFileSync(join(dir, "batch-only.cmd"), "");
    mkdirSync(join(dir, "not-a-file.exe"));

    const env = { Path: `${join(dir, "missing")};"${dir}"`, PATHEXT: ".CMD" };
    assert.equal(isVibeAcpAvailable(undefined, env, "win32"), true);
    assert.equal(isVibeAcpAvailable("vibe.acp", { path: dir }, "win32"), true);
    assert.equal(
      isVibeAcpAvailable(
        undefined,
        { vibe_acp_bin: join(dir, "vibe-acp") },
        "win32",
      ),
      true,
    );
    assert.equal(isVibeAcpAvailable(exe, {}, "win32"), true);
    assert.equal(isVibeAcpAvailable("batch-only", env, "win32"), false);
    assert.equal(isVibeAcpAvailable("batch-only.cmd", env, "win32"), false);
    assert.equal(isVibeAcpAvailable("not-a-file", env, "win32"), false);
    assert.equal(isVibeAcpAvailable(undefined, { Path: "" }, "win32"), false);
    assert.equal(isVibeAcpAvailable(undefined, { PATH: dir }, "linux"), false);
    assert.equal(
      isVibeAcpAvailable(join(dir, "not-a-file.exe"), {}, "linux"),
      false,
    );
  }),
);

test(
  "Windows discovers models from vibe-acp.exe on mixed-case Path",
  {
    skip: process.platform !== "win32",
  },
  withTempDir(async (dir) => {
    const binDir = join(dir, "bin");
    mkdirSync(binDir);
    copyFileSync(process.execPath, join(binDir, "vibe-acp.exe"));
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) =>
          !["PATH", "PATHEXT", "VIBE_ACP_BIN"].includes(key.toUpperCase()),
      ),
    );
    env.Path = `${join(dir, "missing")};${binDir}`;
    env.PATHEXT = ".CMD";

    assert.equal(isVibeAcpAvailable(undefined, env), true);
    const models = await discoverVibeModels({
      cwd: dir,
      args: [FAKE_AGENT],
      env,
    });
    assert.deepEqual(
      models.map((model) => model.id),
      ["fake-one", "fake-two"],
    );
  }),
);

test(
  "discoverVibeModels queries models and per-model thinking levels over ACP",
  withTempDir(async (dir) => {
    const reportPath = join(dir, "report.json");
    const models = await discoverVibeModels({
      cwd: dir,
      command: process.execPath,
      args: [FAKE_AGENT, "--report", reportPath],
    });

    assert.equal(models.length, 2);
    assert.deepEqual(
      models.map((m) => m.id),
      ["fake-one", "fake-two"],
    );
    assert.equal(models[0].provider, VIBE_PROVIDER_ID);
    assert.equal(models[0].api, VIBE_API_ID);
    assert.deepEqual(getSupportedThinkingLevels(models[0]), [
      "off",
      "low",
      "high",
    ]);

    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.equal(report.closeSession, true);
    // Discovery runs in a staged private VIBE_HOME, so switching to fake-two to
    // probe thinking levels never touches ~/.vibe/config.toml and needs no restore.
    assert.deepEqual(report.configOptions, [
      { configId: "model", value: "fake-two" },
    ]);
    assert.notEqual(report.env.VIBE_HOME, process.env.VIBE_HOME);
    assert.equal(
      existsSync(report.env.VIBE_HOME),
      false,
      "staged VIBE_HOME was not cleaned up",
    );
  }),
);

test(
  "discovery advertises images only when runtime and per-model metadata allow them",
  withTempDir(async (dir) => {
    const vibeHome = join(dir, "vibe-home");
    mkdirSync(vibeHome);
    writeFileSync(
      join(vibeHome, "model_catalog_cache.json"),
      JSON.stringify({
        account: {
          payload: {
            models: [
              { id: "fake-one", capabilities: { vision: true } },
              // Direct option metadata also says false below; either source must win.
              { id: "fake-two", capabilities: { vision: true } },
            ],
          },
        },
      }),
    );
    const choices = JSON.stringify([
      { name: "GLM 5.3 (Mistral hosted)" },
      {
        name: "Text model (mistral HOSTED)",
        _meta: { supports_images: false },
      },
    ]);
    const reportPath = join(dir, "report.json");
    const models = await discoverVibeModels({
      cwd: dir,
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--report",
        reportPath,
        "--image-capability",
        "true",
        "--model-choices",
        choices,
      ],
      env: { ...process.env, VIBE_HOME: vibeHome },
      fresh: true,
    });

    assert.deepEqual(
      models.map((model) => model.id),
      ["fake-one", "fake-two"],
    );
    assert.deepEqual(
      models.map((model) => model.name),
      ["GLM 5.3", "Text model"],
    );
    assert.deepEqual(
      models.map((model) => model.input),
      [["text", "image"], ["text"]],
    );

    const withoutRuntimeSupport = await discoverVibeModels({
      cwd: dir,
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--report",
        join(dir, "text-report.json"),
        "--model-choices",
        choices,
      ],
      env: { ...process.env, VIBE_HOME: vibeHome },
      fresh: true,
    });
    assert.deepEqual(
      withoutRuntimeSupport.map((model) => model.input),
      [["text"], ["text"]],
    );

    for (const [label, catalog] of [
      ["missing", undefined],
      [
        "conflicting",
        [
          { id: "fake-one", capabilities: { vision: true } },
          { id: "fake-one", capabilities: { vision: false } },
        ],
      ],
    ] as const) {
      const home = join(dir, `${label}-home`);
      mkdirSync(home);
      if (catalog) {
        writeFileSync(
          join(home, "model_catalog_cache.json"),
          JSON.stringify({
            account: { payload: { models: catalog } },
          }),
        );
      }
      // eslint-disable-next-line no-await-in-loop -- The cases share one cache.
      const unknownMetadata = await discoverVibeModels({
        cwd: dir,
        command: process.execPath,
        args: [
          FAKE_AGENT,
          "--report",
          join(dir, `${label}-report.json`),
          "--image-capability",
          "true",
          "--model-choices",
          choices,
        ],
        env: { ...process.env, VIBE_HOME: home },
        fresh: true,
      });
      assert.deepEqual(
        unknownMetadata.map((model) => model.input),
        [["text"], ["text"]],
        label,
      );
    }

    const conflictingChoices = JSON.stringify([
      {
        name: "Conflict",
        _meta: { supports_images: true, supportsImages: false },
      },
      {
        name: "Nested conflict",
        fieldMeta: { supports_images: false },
        _meta: { supports_images: true, capabilities: { vision: false } },
      },
    ]);
    const conflictingMetadata = await discoverVibeModels({
      cwd: dir,
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--report",
        join(dir, "metadata-conflict-report.json"),
        "--image-capability",
        "true",
        "--model-choices",
        conflictingChoices,
      ],
      env: { ...process.env, VIBE_HOME: vibeHome },
      fresh: true,
    });
    assert.deepEqual(
      conflictingMetadata.map((model) => model.input),
      [["text"], ["text"]],
    );

    // The child writes a new catalog only in its staged home during session/new.
    // Discovery must read that file, not require a pre-existing source cache.
    const generatedHome = join(dir, "generated-home");
    mkdirSync(generatedHome);
    const generatedCatalog = JSON.stringify({
      account: {
        payload: {
          models: [
            { id: "fake-one", capabilities: { vision: true } },
            { id: "fake-two", capabilities: { vision: true } },
          ],
        },
      },
    });
    const generated = await discoverVibeModels({
      cwd: dir,
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--report",
        join(dir, "generated-report.json"),
        "--image-capability",
        "true",
        "--model-choices",
        choices,
        "--write-model-catalog",
        generatedCatalog,
      ],
      env: { ...process.env, VIBE_HOME: generatedHome },
      fresh: true,
    });
    assert.deepEqual(
      generated.map((model) => model.input),
      [["text", "image"], ["text"]],
    );
  }),
);

for (const [behavior, secondaryWindow] of [
  ["discovery-window", 202_144],
  ["discovery-window-invalid", 256_000],
  ["discovery-window-mismatch", 256_000],
] as const) {
  test(
    `${behavior}: discover context windows without prompting`,
    withTempDir(async (dir) => {
      const reportPath = join(dir, "report.json");
      const models = await discoverVibeModels({
        cwd: dir,
        command: process.execPath,
        args: [FAKE_AGENT, "--behavior", behavior, "--report", reportPath],
      });
      assert.deepEqual(
        models.map(({ contextWindow, id }) => [id, contextWindow]),
        [
          ["fake-one", 400_000],
          ["fake-two", secondaryWindow],
        ],
      );
      const report = JSON.parse(readFileSync(reportPath, "utf8"));
      assert.deepEqual(report.prompts, []);
      assert.deepEqual(
        report.configOptions.map(({ value }: { value: string }) => value),
        ["fake-two"],
      );
      assert.equal(
        report.methods.filter((method: string) => method === "session/close")
          .length,
        2,
      );
    }),
  );
}

test(
  "discovery waits for an unknown model's late context window",
  withTempDir(async (dir) => {
    const reportPath = join(dir, "report.json");
    const models = await discoverVibeModels({
      cwd: dir,
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--behavior",
        "discovery-window",
        "--window-delay",
        "250",
        "--report",
        reportPath,
      ],
    });
    assert.deepEqual(
      models.map(({ contextWindow, id }) => [id, contextWindow]),
      [
        ["fake-one", 400_000],
        ["fake-two", 202_144],
      ],
    );
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.deepEqual(report.prompts, []);
    assert.equal(report.newSessionIds.length, 2);
  }),
);

test(
  "discovery skips the missing initial window wait when the catalog is complete",
  withTempDir(async (dir) => {
    const vibeHome = join(dir, "home");
    mkdirSync(vibeHome);
    const reportPath = join(dir, "report.json");
    const originalSetTimeout = globalThis.setTimeout;
    const windowTimerDelays: number[] = [];
    const setTimeoutWithoutWindowTimers = <TArgs extends unknown[]>(
      callback: (...args: TArgs) => void,
      delay?: number,
      ...args: TArgs
    ): NodeJS.Timeout => {
      if (delay === 3_000) {
        windowTimerDelays.push(delay);
        throw new Error("unexpected 3-second ACP window timer");
      }
      return originalSetTimeout(callback, delay, ...args);
    };
    globalThis.setTimeout =
      setTimeoutWithoutWindowTimers as typeof globalThis.setTimeout;
    try {
      const models = await discoverVibeModels({
        cwd: dir,
        command: process.execPath,
        args: [
          FAKE_AGENT,
          "--report",
          reportPath,
          "--model-choices",
          JSON.stringify([
            { description: "catalog-one" },
            { description: "catalog-two" },
          ]),
          "--write-model-catalog",
          JSON.stringify({
            account: {
              payload: {
                models: [
                  { id: "catalog-one", max_context_length: 1_048_576 },
                  { id: "fake-two", max_context_length: 262_144 },
                ],
              },
            },
          }),
        ],
        env: { ...process.env, VIBE_HOME: vibeHome },
        fresh: true,
      });
      assert.deepEqual(
        models.map(({ contextWindow, id }) => [id, contextWindow]),
        [
          ["fake-one", 1_048_576],
          ["fake-two", 262_144],
        ],
      );
      assert.deepEqual(
        windowTimerDelays,
        [],
        "complete catalog discovery scheduled an ACP window timer",
      );
    } finally {
      // eslint-disable-next-line require-atomic-updates -- Restore the saved global timer.
      globalThis.setTimeout = originalSetTimeout;
    }
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.deepEqual(report.prompts, []);
    assert.equal(
      report.newSessionIds.length,
      1,
      "known windows need no probe session",
    );
  }),
);

test(
  "discovery prefers the catalog's context window to the threshold that ACP reports",
  withTempDir(async (dir) => {
    const vibeHome = join(dir, "home");
    mkdirSync(vibeHome);
    const reportPath = join(dir, "report.json");
    const models = await discoverVibeModels({
      cwd: dir,
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--behavior",
        "discovery-window-mismatch",
        "--report",
        reportPath,
        "--write-model-catalog",
        JSON.stringify({
          account: {
            payload: {
              models: [
                { id: "fake-one", max_context_length: 1_048_576 },
                { id: "fake-two", max_context_length: 262_144 },
              ],
            },
          },
        }),
      ],
      env: { ...process.env, VIBE_HOME: vibeHome },
      fresh: true,
    });
    assert.deepEqual(
      models.map(({ contextWindow, id }) => [id, contextWindow]),
      [
        ["fake-one", 1_048_576],
        ["fake-two", 262_144],
      ],
    );
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.equal(
      report.newSessionIds.length,
      1,
      "a known window needs no probe session",
    );
  }),
);

test("refreshVibeModelsInRegistry forces a fresh Vibe-only refresh and reports its models", async () => {
  const calls: Array<ModelsRefreshOptions | undefined> = [];
  const registry = {
    async refresh(
      options?: ModelsRefreshOptions,
    ): Promise<ModelsRefreshResult> {
      calls.push(options);
      return { aborted: false, errors: new Map<string, Error>() };
    },
    getAll: () => [
      { provider: VIBE_PROVIDER_ID },
      { provider: VIBE_PROVIDER_ID },
      { provider: "other" },
    ],
  };
  assert.equal(await refreshVibeModelsInRegistry(registry), 2);
  assert.deepEqual(calls, [{ providers: [VIBE_PROVIDER_ID], force: true }]);

  await assert.rejects(
    () =>
      refreshVibeModelsInRegistry({
        ...registry,
        async refresh() {
          return {
            aborted: false,
            errors: new Map([
              [VIBE_PROVIDER_ID, new Error("discovery failed")],
            ]),
          };
        },
      }),
    /discovery failed/,
  );

  // A registry without explicit errors reports zero Vibe models.
  assert.equal(
    await refreshVibeModelsInRegistry({
      ...registry,
      getAll: () => [{ provider: "other" }],
    }),
    0,
  );
});

test(
  "explicit empty model refresh prunes previously discovered models",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    const freshModel = modelFromDiscovery({
      id: "retired-model",
      name: "Retired",
      thinkingLevels: ["off"],
    });
    const runtime = createVibeRuntime({
      pool,
      getCwd: () => dir,
      getSettings: () => ({ permission: "deny" }),
      discoverModels: async (options) => (options.fresh ? [] : [freshModel]),
    });
    try {
      const publish = async (publication: { update?: () => void }) => {
        publication.update?.();
        return true;
      };
      const signal = new AbortController().signal;

      // Populate the initial catalogue without force (normal discovery).
      await runtime.provider.refreshModels!({
        publish,
        allowNetwork: true,
        force: false,
        signal,
      });
      assert.deepEqual(
        runtime.provider.getModels().map((model) => model.id),
        ["retired-model"],
      );
      assert.equal(
        runtime.provider.filterModels!([freshModel], undefined).length,
        1,
      );

      // An explicit refresh that returns no models (all retired) must prune the
      // old id from Pi's cached catalogue too.
      await runtime.provider.refreshModels!({
        publish,
        allowNetwork: true,
        force: true,
        signal,
      });
      assert.deepEqual(runtime.provider.getModels(), []);
      assert.deepEqual(
        runtime.provider.filterModels!([freshModel], undefined),
        [],
      );
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "discovery distinguishes missing model choices from an explicitly empty list",
  withTempDir(async (dir) => {
    await assert.rejects(
      () =>
        discoverVibeModels({
          cwd: dir,
          command: process.execPath,
          args: [FAKE_AGENT, "--model-options-mode", "missing"],
        }),
      /did not advertise model choices/,
    );

    const empty = await discoverVibeModels({
      cwd: dir,
      command: process.execPath,
      args: [FAKE_AGENT, "--model-options-mode", "empty"],
      fresh: true,
    });
    assert.deepEqual(empty, []);
  }),
);

test(
  "discoverVibeModels reuses a recent catalog and refreshes on request",
  withTempDir(async (dir) => {
    const spawnLog = join(dir, "spawns.log");
    const reportPath = join(dir, "report.json");
    const args = [FAKE_AGENT, "--report", reportPath, "--spawn-log", spawnLog];
    const first = await discoverVibeModels({
      cwd: dir,
      command: process.execPath,
      args,
    });
    const cached = await discoverVibeModels({
      cwd: dir,
      command: process.execPath,
      args,
    });

    assert.deepEqual(
      cached.map((model) => model.id),
      first.map((model) => model.id),
    );
    assert.deepEqual(
      getSupportedThinkingLevels(cached[0]!),
      getSupportedThinkingLevels(first[0]!),
    );
    assert.equal(
      spawnCount(spawnLog),
      1,
      "the recent catalog spawned another agent",
    );

    const fresh = await discoverVibeModels({
      cwd: dir,
      command: process.execPath,
      args,
      fresh: true,
    });
    assert.equal(fresh.length, 2);
    assert.equal(
      spawnCount(spawnLog),
      2,
      "fresh discovery did not query the agent",
    );
  }),
);

test("reconciles a per-turn prompt result with session-cumulative counters", () => {
  const baseline = {
    inputTokens: 8_100,
    outputTokens: 3,
    totalTokens: 8_103,
    cachedReadTokens: 7_000,
  };
  const cumulative = {
    inputTokens: 16_200,
    outputTokens: 6,
    totalTokens: 16_206,
    cachedReadTokens: 14_000,
  };
  const perTurn = {
    inputTokens: 8_100,
    outputTokens: 3,
    totalTokens: 8_103,
    cachedReadTokens: 7_000,
  };

  // vibe-acp 3.2.x: the result is this turn, the counters are the session. The
  // counters win for the cumulative figure and the result stays the delta —
  // merging the two reported zero new tokens from the second turn on.
  assert.deepEqual(reconcileTurnUsage(baseline, cumulative, perTurn), {
    cumulative,
    perTurn,
  });

  // No newer counters arrived, so the delta is folded onto the baseline.
  assert.deepEqual(reconcileTurnUsage(baseline, baseline, perTurn), {
    cumulative,
    perTurn,
  });

  // vibe-acp 3.1.x echoed the session totals; they are only usable as a delta.
  assert.deepEqual(reconcileTurnUsage(baseline, cumulative, cumulative), {
    cumulative,
    perTurn,
  });

  // No prompt result at all: the counters still carry the turn.
  assert.deepEqual(reconcileTurnUsage(baseline, cumulative, undefined), {
    cumulative,
    perTurn,
  });

  // A first turn has nothing to subtract and both shapes coincide.
  assert.deepEqual(reconcileTurnUsage(undefined, cumulative, cumulative), {
    cumulative,
    perTurn: cumulative,
  });
  assert.deepEqual(reconcileTurnUsage(undefined, cumulative, perTurn), {
    cumulative,
    perTurn,
  });

  // A turn that spent nothing reports nothing rather than zeros.
  assert.deepEqual(reconcileTurnUsage(baseline, baseline, undefined), {
    cumulative: baseline,
    perTurn: undefined,
  });
});

test("subtractUsage computes per-turn token deltas from session-cumulative counts", () => {
  const first = subtractUsage(
    {
      inputTokens: 100,
      outputTokens: 25,
      totalTokens: 125,
      cachedReadTokens: 10,
    },
    undefined,
  );
  assert.deepEqual(first, {
    inputTokens: 100,
    outputTokens: 25,
    totalTokens: 125,
    cachedReadTokens: 10,
  });

  const second = subtractUsage(
    {
      inputTokens: 240,
      outputTokens: 60,
      totalTokens: 300,
      cachedReadTokens: 30,
    },
    {
      inputTokens: 100,
      outputTokens: 25,
      totalTokens: 125,
      cachedReadTokens: 10,
    },
  );
  assert.deepEqual(second, {
    inputTokens: 140,
    outputTokens: 35,
    totalTokens: 175,
    cachedReadTokens: 20,
  });
});

test("prompt renderers format cold transcripts and keep single-user deltas clean", () => {
  const cold = renderColdPrompt("Be concise.", [userMessage("Hello")]);
  assert.match(
    cold,
    /<system_instructions>\nBe concise\.\n<\/system_instructions>/,
  );
  assert.match(cold, /Hello$/);

  const delta = renderDeltaPrompt([userMessage("Follow up")]);
  assert.equal(delta, "Follow up");

  const interrupted = assistantReply("");
  assert.equal(
    renderDeltaPrompt([interrupted, userMessage("canonical")]),
    "canonical",
  );
  assert.doesNotMatch(
    renderColdPrompt(undefined, [
      userMessage("start"),
      interrupted,
      userMessage("canonical"),
    ]),
    /Assistant:/,
  );

  // Command/skill quoting happens in runTurn with the session's live names.
  assert.equal(
    renderDeltaPrompt([userMessage("/compact is broken")]),
    "/compact is broken",
  );
  assert.equal(
    renderDeltaPrompt([userMessage("  /loop 5m check")]),
    "  /loop 5m check",
  );
  assert.equal(
    renderDeltaPrompt([userMessage("$my-skill explain")]),
    "$my-skill explain",
  );
  assert.equal(
    renderColdPrompt(undefined, [userMessage("/help me")]),
    "/help me",
  );
  assert.match(
    renderColdPrompt("Stay brief.", [userMessage("/help me")]),
    /^<system_instructions>/,
  );

  const fp1 = fingerprintMessages([userMessage("a")]);
  const fp2 = fingerprintMessages([userMessage("b")]);
  assert.notEqual(fp1, fp2);
  // Text-only fingerprints remain compatible with persisted sync points.
  assert.equal(
    fp1,
    "d3e97820841cc4eb4fee2abe8b23933831b5acf1184ab66979034ed75dfa627f",
  );

  const imageA = imageUserMessage("a", "aGk=");
  const imageB = imageUserMessage("a", "aGz=");
  const imageOtherMime = imageUserMessage("a", "aGk=", "image/jpeg");
  assert.notEqual(fingerprintMessages([imageA]), fingerprintMessages([imageB]));
  assert.notEqual(
    fingerprintMessages([imageA]),
    fingerprintMessages([imageOtherMime]),
  );
  assert.equal(renderDeltaPrompt([imageA]), "a\n[image attached]");
});

for (const behavior of [
  "provider-context",
  "provider-no-context",
  "provider-estimated-fit",
]) {
  test(
    `${behavior}: Pi context does not count repeated model calls`,
    withTempDir(async (dir) => {
      const pool = new VibeSessionPool();
      try {
        const provider = createVibeProvider({
          pool,
          getCwd: () => dir,
          getSettings: () => ({ permission: "deny" }),
          args: [FAKE_AGENT, "--behavior", behavior],
        });
        provider.setEnv({ VIBE_ACP_BIN: process.execPath });
        const estimateFits = behavior === "provider-estimated-fit";
        const messages = [
          userMessage(estimateFits ? "x".repeat(800) : "A tiny prompt"),
        ];
        const events = await collectEvents(
          provider.streamSimple!(fakeModel(), transcript(messages)),
        );
        const done = events.at(-1);
        assert.equal(done?.type, "done");
        const { message } = done;
        const expected =
          behavior === "provider-context"
            ? 32_000
            : [...messages, message].reduce(
                (sum, entry) => sum + estimateTokens(entry),
                0,
              );
        if (estimateFits) {
          assert.ok(expected > 125);
        } // The entire spend fits the estimate.
        assert.equal(calculateContextTokens(message.usage), expected);
        assert.equal(message.usage.input + message.usage.output, expected);
        assert.equal(message.usage.cacheRead, 0);
        assert.deepEqual(pool.getStatus(dir)?.cumulativeUsage, {
          totalTokens: estimateFits ? 125 : 1_310_846,
          inputTokens: estimateFits ? 100 : 1_302_686,
          cachedReadTokens: estimateFits ? 10 : 1_288_576,
          outputTokens: estimateFits ? 25 : 8_160,
        });
      } finally {
        await pool.reset();
      }
    }),
  );
}

test(
  "provider shows each Vibe retry and tells the host which Pi provider session to annotate",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    const statuses: Array<string | undefined> = [];
    const retries: Array<{
      retry: { sessionId: string; category: string; detail: string };
      sessionId: string | undefined;
    }> = [];
    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSettings: () => ({ permission: "deny" }),
      ui: {
        hasUI: () => false,
        setStatus: (_key, text) => statuses.push(text),
      },
      onRetry: (retry, context) =>
        retries.push({ retry, sessionId: context.sessionId }),
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-retry",
        "--retry-detail",
        "Rate\u0007 limit\n",
      ],
    });
    provider.setEnv({ VIBE_ACP_BIN: process.execPath });

    try {
      const events = await collectEvents(
        provider.streamSimple!(
          fakeModel(),
          transcript([userMessage("Retry")]),
          {
            sessionId: "pi-provider-session",
          },
        ),
      );
      const done = events.at(-1);
      assert.equal(done?.type, "done");
      const acpSessionId = pool.getStatus(
        dir,
        "pi-provider-session",
      )?.sessionId;
      assert.ok(acpSessionId);
      assert.deepEqual(retries, [
        {
          retry: {
            sessionId: acpSessionId,
            category: "rate limited",
            detail: "Rate limit",
          },
          sessionId: "pi-provider-session",
        },
        {
          retry: {
            sessionId: acpSessionId,
            category: "rate limited",
            detail: "Rate limit",
          },
          sessionId: "pi-provider-session",
        },
      ]);
      assert.deepEqual(
        statuses.filter((status) => status?.includes("retry")),
        [
          "vibe · retry 1 · rate limited · Rate limit",
          "vibe · retry 2 · rate limited · Rate limit",
        ],
      );
      assert.equal(statuses.at(-1), undefined);
      const message = (done as Extract<AssistantMessageEvent, { type: "done" }>)
        .message;
      assert.doesNotMatch(JSON.stringify(message.content), /Rate limit/);
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "provider streams thinking, text, status, and reuses warm session with delta usage",
  withTempDir(async (dir) => {
    const reportPath = join(dir, "report.json");
    const pool = new VibeSessionPool();
    const statuses: Array<string | undefined> = [];

    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSettings: () => ({ permission: "deny" }),
      ui: {
        hasUI: () => false,
        setStatus: (_key, text) => statuses.push(text),
      },
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--report",
        reportPath,
      ],
    });

    // Resolve provider env so VIBE_ACP_BIN points to node.
    provider.setEnv({ VIBE_ACP_BIN: process.execPath });

    const model = fakeModel("fake-one");
    const turn1Messages: Message[] = [
      systemMessage("Stay brief."),
      userMessage("First question"),
    ];
    const stream1 = provider.streamSimple!(model, transcript(turn1Messages), {
      reasoning: "high",
    });
    const events1 = await collectEvents(stream1);

    const done1 = events1.at(-1);
    assert.equal(done1?.type, "done");
    const msg1 = (done1 as Extract<AssistantMessageEvent, { type: "done" }>)
      .message;
    assert.equal(msg1.stopReason, "stop");
    assert.equal(msg1.content[0]?.type, "thinking");
    assert.equal(msg1.content[1]?.type, "text");
    assert.match((msg1.content[1] as { text: string }).text, /reply 1:/);
    assert.equal(msg1.usage.input + msg1.usage.output, 100);
    assert.equal(msg1.usage.cacheRead, 0);
    assert.equal(msg1.usage.totalTokens, 100);
    assert.ok(statuses.some((s) => s?.includes("read: file-1.ts")));
    assert.equal(statuses.at(-1), undefined);

    // Turn 2 continues the same transcript: should reuse the warm session and send only the delta!
    const turn2Messages: Message[] = [
      ...turn1Messages,
      msg1,
      userMessage("Second question"),
    ];
    const stream2 = provider.streamSimple!(model, transcript(turn2Messages), {
      reasoning: "high",
    });
    const events2 = await collectEvents(stream2);

    const done2 = events2.at(-1);
    assert.equal(done2?.type, "done");
    const msg2 = (done2 as Extract<AssistantMessageEvent, { type: "done" }>)
      .message;
    assert.equal(
      (msg2.content[1] as { text: string }).text,
      "reply 2: Second question",
    );
    // Context grows even though the spend delta is the same as on turn 1.
    assert.equal(
      msg2.usage.input + msg2.usage.cacheRead + msg2.usage.output,
      200,
    );
    assert.equal(msg2.usage.output, estimateTokens(msg2));
    assert.equal(msg2.usage.cacheRead, 0);
    assert.equal(pool.getStatus(dir)?.cumulativeUsage?.cachedReadTokens, 20);
    assert.equal(msg2.usage.totalTokens, 200);
    assert.equal(pool.getStatus(dir)?.cumulativeUsage?.totalTokens, 250);

    await pool.reset();
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.equal(report.prompts.length, 2);
    assert.match(report.prompts[0], /Stay brief\./);
    assert.equal(report.prompts[1], "Second question");
    assert.equal(report.closeSession, true);
  }),
);

test(
  "provider sends real images with cold, delta and instructions-update prompts",
  withTempDir(async (dir) => {
    const reportPath = join(dir, "report.json");
    const pool = new VibeSessionPool();
    const disclosures: Array<{ key: string }> = [];
    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSettings: () => ({ permission: "deny" }),
      recordDisclosure: (entry) => disclosures.push(entry),
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--report",
        reportPath,
        "--image-capability",
        "true",
      ],
    });
    provider.setEnv({ VIBE_ACP_BIN: process.execPath });
    const model = fakeModel("fake-one", true);

    try {
      const firstMessages: Message[] = [
        systemMessage("Stay brief."),
        imageUserMessage("first", "aGk="),
      ];
      const msg1 = doneMessage(
        await collectEvents(
          provider.streamSimple!(model, transcript(firstMessages)),
        ),
      );

      // A delta can carry a tool-result image just like a user image.
      const secondMessages: Message[] = [
        ...firstMessages,
        msg1,
        imageToolResultMessage("tool-1", "second", "aGz=", "image/jpeg"),
      ];
      const msg2 = doneMessage(
        await collectEvents(
          provider.streamSimple!(model, transcript(secondMessages)),
        ),
      );

      // Changing only the system message reuses the conversation and rides with
      // the next delta, which carries its own image too.
      const thirdMessages: Message[] = [
        systemMessage("Be exact."),
        ...secondMessages.slice(1),
        msg2,
        imageUserMessage("third", "aGT=", "image/webp"),
      ];
      await collectEvents(
        provider.streamSimple!(model, transcript(thirdMessages)),
      );
    } finally {
      await pool.reset();
    }

    const report = JSON.parse(readFileSync(reportPath, "utf8")) as FakeReport;
    assert.equal(report.promptContents.length, 3);
    const imagesAt = (index: number) =>
      report.promptContents[index]!.filter((block) => block.type === "image");
    assert.deepEqual(imagesAt(0), [
      { type: "image", data: "aGk=", mimeType: "image/png" },
    ]);
    assert.deepEqual(imagesAt(1), [
      { type: "image", data: "aGz=", mimeType: "image/jpeg" },
    ]);
    assert.deepEqual(imagesAt(2), [
      { type: "image", data: "aGT=", mimeType: "image/webp" },
    ]);

    // The established text render is unchanged and still carries placeholders.
    assert.match(report.prompts[0]!, /first\n\[image attached\]/);
    assert.equal(report.prompts[1], "Tool (tool):\nsecond\n[image output]");
    assert.match(report.prompts[2]!, /<system_instructions_update>/);
    assert.match(report.prompts[2]!, /third\n\[image attached\]/);
    assert.equal(
      disclosures.some((entry) => entry.key === "vibe-prompt-images-flattened"),
      false,
    );
  }),
);

test(
  "editing an image diverges the warm transcript instead of reusing identical text",
  withTempDir(async (dir) => {
    const reportPath = join(dir, "report.json");
    const pool = new VibeSessionPool();
    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSettings: () => ({ permission: "deny" }),
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--report",
        reportPath,
        "--image-capability",
        "true",
      ],
    });
    provider.setEnv({ VIBE_ACP_BIN: process.execPath });
    const model = fakeModel("fake-one", true);

    try {
      const firstMessages: Message[] = [imageUserMessage("same text", "aGk=")];
      const msg1 = doneMessage(
        await collectEvents(
          provider.streamSimple!(model, transcript(firstMessages)),
        ),
      );
      const editedMessages: Message[] = [
        imageUserMessage("same text", "aGz="),
        msg1,
        userMessage("next"),
      ];
      await collectEvents(
        provider.streamSimple!(model, transcript(editedMessages)),
      );
      assert.equal(pool.getLastDecision(dir)?.reason, "transcript-divergence");
    } finally {
      await pool.reset();
    }

    const report = JSON.parse(readFileSync(reportPath, "utf8")) as FakeReport;
    const lastPrompt = report.prompts.at(-1)!;
    const lastContent = report.promptContents.at(-1)!;
    assert.match(lastPrompt, /same text/);
    assert.match(lastPrompt, /next/);
    assert.deepEqual(
      lastContent.filter((block) => block.type === "image"),
      [{ type: "image", data: "aGz=", mimeType: "image/png" }],
    );
  }),
);

test(
  "image delivery follows the model confirmed by configuration, not the requested one",
  withTempDir(async (dir) => {
    const reportPath = join(dir, "report.json");
    const pool = new VibeSessionPool();
    const disclosures: Array<{ key: string }> = [];
    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSettings: () => ({ permission: "deny" }),
      recordDisclosure: (entry) => disclosures.push(entry),
      args: [
        FAKE_AGENT,
        "--behavior",
        "config-stale",
        "--report",
        reportPath,
        "--image-capability",
        "true",
      ],
    });
    provider.setEnv({ VIBE_ACP_BIN: process.execPath });

    try {
      const firstMessages: Message[] = [imageUserMessage("first", "aGk=")];
      const msg1 = doneMessage(
        await collectEvents(
          provider.streamSimple!(
            fakeModel("fake-one", false),
            transcript(firstMessages),
          ),
        ),
      );
      const secondMessages: Message[] = [
        ...firstMessages,
        msg1,
        imageUserMessage("second", "aGz="),
      ];
      await collectEvents(
        provider.streamSimple!(
          fakeModel("fake-two", true),
          transcript(secondMessages),
        ),
      );
    } finally {
      await pool.reset();
    }

    const report = JSON.parse(readFileSync(reportPath, "utf8")) as FakeReport;
    assert.equal(report.promptContents.length, 2);
    for (const content of report.promptContents) {
      assert.equal(
        content.some((block) => block.type === "image"),
        false,
      );
    }
    assert.equal(
      disclosures.filter(
        (entry) => entry.key === "vibe-prompt-images-flattened",
      ).length,
      2,
    );
  }),
);

test(
  "provider coalesces a burst of small deltas without losing text",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    const statuses: Array<string | undefined> = [];
    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSettings: () => ({ permission: "deny" }),
      ui: {
        hasUI: () => false,
        setStatus: (_key, text) => statuses.push(text),
      },
      args: [FAKE_AGENT, "--behavior", "provider-burst"],
    });
    await provider.auth.apiKey!.resolve({
      ctx: authCtx({ VIBE_ACP_BIN: process.execPath }),
      signal: new AbortController().signal,
    });
    try {
      const events = await collectEvents(
        provider.streamSimple!(
          fakeModel(),
          transcript([userMessage("Burst")]),
          { reasoning: "high" },
        ),
      );
      const done = events.at(-1);
      assert.equal(done?.type, "done");
      const textDeltas = events.filter((event) => event.type === "text_delta");
      const thinkingDeltas = events.filter(
        (event) => event.type === "thinking_delta",
      );
      const expectedText = Array.from(
        { length: 60 },
        (_, index) => `c${index};`,
      ).join("");
      const expectedThinking = Array.from(
        { length: 8 },
        (_, index) => `t${index}`,
      ).join("");
      assert.equal(
        textDeltas.map((event) => (event as { delta: string }).delta).join(""),
        expectedText,
      );
      assert.equal(
        thinkingDeltas
          .map((event) => (event as { delta: string }).delta)
          .join(""),
        expectedThinking,
      );
      assert.ok(
        textDeltas.length < 10,
        `expected coalesced text deltas, got ${textDeltas.length}`,
      );
      assert.ok(
        thinkingDeltas.length < 5,
        `expected coalesced thinking deltas, got ${thinkingDeltas.length}`,
      );
      const doneMessage = (
        done as Extract<AssistantMessageEvent, { type: "done" }>
      ).message;
      assert.equal(
        (doneMessage.content[0] as { thinking: string }).thinking,
        expectedThinking,
      );
      assert.equal(
        (doneMessage.content[1] as { text: string }).text,
        expectedText,
      );
      // Three identical tool updates produce one status transition.
      assert.equal(
        statuses.filter((status) => status === "vibe · bash: ls -la").length,
        1,
      );
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "a trailing thought closes the reply block without duplicating it",
  withTempDir(async (dir) => {
    // Closing the text block when a thought arrives leaves no open text for the
    // end of the turn, so the "no text came back" fallback must not run: it would
    // append the whole reply a second time. The event order pins that the reply
    // block closes before the next thought opens.
    const pool = new VibeSessionPool();
    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSettings: () => ({ permission: "deny" }),
      ui: { hasUI: () => false, setStatus: () => {} },
      args: [FAKE_AGENT, "--behavior", "provider-think-after-answer"],
    });

    provider.setEnv({ VIBE_ACP_BIN: process.execPath });

    try {
      const stream = provider.streamSimple!(
        fakeModel(),
        transcript([userMessage("Question")]),
        {
          reasoning: "high",
        },
      );
      const events = await collectEvents(stream);
      const done = events.at(-1) as Extract<
        AssistantMessageEvent,
        { type: "done" }
      >;
      assert.deepEqual(
        done.message.content.map((block) => block.type),
        ["thinking", "text", "thinking"],
      );
      assert.equal(
        (done.message.content[0] as { thinking: string }).thinking,
        "thought before",
      );
      assert.equal(
        (done.message.content[1] as { text: string }).text,
        "reply 1",
      );
      assert.equal(
        (done.message.content[2] as { thinking: string }).thinking,
        "thought after",
      );
      assert.deepEqual(
        events.flatMap((event) =>
          event.type === "thinking_start" ||
          event.type === "text_start" ||
          event.type === "text_end"
            ? [`${event.type}:${event.contentIndex}`]
            : [],
        ),
        ["thinking_start:0", "text_start:1", "text_end:1", "thinking_start:2"],
      );
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "each step's reasoning sits above the text it belongs to, answer last",
  withTempDir(async (dir) => {
    // Live shape from vibe-acp 3.1.5 on a two-step turn: narration, reasoning for
    // the next step, answer. A shared text block made the answer the tail of a
    // block that had been growing since the first narration line, and merged
    // reasoning put step 2's thought above step 1's text.
    const pool = new VibeSessionPool();
    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSettings: () => ({ permission: "deny" }),
      ui: { hasUI: () => false, setStatus: () => {} },
      args: [FAKE_AGENT, "--behavior", "provider-narrate-between-steps"],
    });

    provider.setEnv({ VIBE_ACP_BIN: process.execPath });

    try {
      const stream = provider.streamSimple!(
        fakeModel(),
        transcript([userMessage("Question")]),
        {
          reasoning: "high",
        },
      );
      const events = await collectEvents(stream);
      const done = events.at(-1) as Extract<
        AssistantMessageEvent,
        { type: "done" }
      >;
      assert.deepEqual(
        done.message.content.map((block) => block.type),
        ["thinking", "text", "thinking", "text"],
      );
      assert.equal(
        (done.message.content[0] as { thinking: string }).thinking,
        "plan",
      );
      assert.equal(
        (done.message.content[1] as { text: string }).text,
        "First, I check.",
      );
      assert.equal(
        (done.message.content[2] as { thinking: string }).thinking,
        "now answer",
      );
      assert.equal(
        (done.message.content[3] as { text: string }).text,
        "The answer is 42.",
      );
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "provider counts a per-turn prompt result without losing the session totals",
  withTempDir(async (dir) => {
    // Vibe 3.2.0 sends this turn's spend in the prompt result and the session's
    // cumulative counters in `usage_update`. Treating the result as a total used
    // to replace the input/output counts with one turn's spend, so every turn
    // after the first looked like it spent far less than it did.
    const pool = new VibeSessionPool();
    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSettings: () => ({ permission: "deny" }),
      args: [FAKE_AGENT, "--behavior", "provider-split-usage"],
    });
    provider.setEnv({ VIBE_ACP_BIN: process.execPath });

    const model = fakeModel("fake-one");
    try {
      const turn1Messages: Message[] = [
        systemMessage("Stay brief."),
        userMessage("First question"),
      ];
      const done1 = (
        await collectEvents(
          provider.streamSimple!(model, transcript(turn1Messages)),
        )
      ).at(-1);
      assert.equal(done1?.type, "done");
      const msg1 = (done1 as Extract<AssistantMessageEvent, { type: "done" }>)
        .message;
      assert.deepEqual(pool.getStatus(dir)?.cumulativeUsage, {
        inputTokens: 100,
        outputTokens: 25,
        totalTokens: 125,
        cachedReadTokens: 10,
      });

      const turn2Messages: Message[] = [
        ...turn1Messages,
        msg1,
        userMessage("Second question"),
      ];
      const done2 = (
        await collectEvents(
          provider.streamSimple!(model, transcript(turn2Messages)),
        )
      ).at(-1);
      assert.equal(done2?.type, "done");
      // Both turns are counted: the counters are the session's, not one turn's.
      assert.deepEqual(pool.getStatus(dir)?.cumulativeUsage, {
        inputTokens: 200,
        outputTokens: 50,
        totalTokens: 250,
        cachedReadTokens: 20,
      });
    } finally {
      // A failing assertion must not leave the warm agent running.
      await pool.reset();
    }
  }),
);

test(
  "provider starts a fresh session when the transcript diverges",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSettings: () => ({ permission: "deny" }),
      args: [FAKE_AGENT, "--behavior", "provider-multi"],
    });

    provider.setEnv({ VIBE_ACP_BIN: process.execPath });

    const model = fakeModel("fake-one");
    try {
      const turn1Messages: Message[] = [
        systemMessage("Sys A"),
        userMessage("Turn 1"),
      ];
      const events1 = await collectEvents(
        provider.streamSimple!(model, transcript(turn1Messages)),
      );
      const msg1 = (
        events1.at(-1) as Extract<AssistantMessageEvent, { type: "done" }>
      ).message;

      // Diverge by rewriting an earlier turn (a Pi edit or `/tree` rewind), which
      // no delta can express. A changed system prompt is not this: those travel
      // as instructions updates inside the same conversation.
      const divergedMessages: Message[] = [
        systemMessage("Sys A"),
        userMessage("Turn 1, edited"),
        msg1,
        userMessage("Turn 2"),
      ];
      const events2 = await collectEvents(
        provider.streamSimple!(model, transcript(divergedMessages)),
      );
      const msg2 = (
        events2.at(-1) as Extract<AssistantMessageEvent, { type: "done" }>
      ).message;
      // Fresh agent process starts turnCount back at 1.
      assert.match((msg2.content[1] as { text: string }).text, /reply 1:/);
    } finally {
      // A failing assertion must not leave the warm agent running.
      await pool.reset();
    }
  }),
);

test(
  "provider asks UI for permission when interactive and cancels cleanly on abort",
  withTempDir(async (dir) => {
    const reportPath = join(dir, "report.json");
    const pool = new VibeSessionPool();
    const prompts: string[] = [];

    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSettings: () => ({ permission: "ask" }),
      ui: {
        hasUI: () => true,
        confirm: async (title, message) => {
          prompts.push(`${title}: ${message}`);
          return true;
        },
      },
      args: [FAKE_AGENT, "--report", reportPath],
    });

    provider.setEnv({ VIBE_ACP_BIN: process.execPath });

    const model = fakeModel("fake-one");
    const events = await collectEvents(
      provider.streamSimple!(model, transcript([userMessage("Run ls")])),
    );
    const done = events.at(-1);
    assert.equal(done?.type, "done");
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /bash: ls -la/);

    await pool.reset();
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.deepEqual(report.permissionOutcomes, ["selected:allow_once"]);
  }),
);

test(
  "bridge opt-in does not bypass approval for Vibe-native tools",
  withTempDir(async (dir) => {
    const reportPath = join(dir, "report.json");
    const pool = new VibeSessionPool();
    const prompts: string[] = [];
    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSettings: () => ({ permission: "ask" }),
      ui: {
        hasUI: () => true,
        confirm: async (title, message) => {
          prompts.push(`${title}: ${message}`);
          return true;
        },
      },
      args: [FAKE_AGENT, "--report", reportPath],
    });
    provider.setEnv({
      VIBE_ACP_BIN: process.execPath,
      PI_VIBE_ACP_CLIENT_TOOLS: "1",
    });

    const system: Message = {
      role: "system",
      content: "Use the available tools.",
      toolsAdded: ["write", "bash"].map((name) => ({
        name,
        description: name,
        parameters: {},
      })),
      timestamp: Date.now(),
    };
    const events = await collectEvents(
      provider.streamSimple!(
        fakeModel(),
        transcript([system, userMessage("Run ls")]),
      ),
    );
    assert.equal(events.at(-1)?.type, "done");
    assert.equal(prompts.length, 1);
    assert.match(prompts[0] ?? "", /bash: ls -la/);
    await pool.reset();
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.deepEqual(report.permissionOutcomes, ["selected:allow_once"]);
  }),
);

test(
  "default settings refuse Vibe's own requests in bridge-only mode",
  withTempDir(async (dir) => {
    const reportPath = join(dir, "report.json");
    const pool = new VibeSessionPool();
    const prompts: string[] = [];

    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSettings: () => ({}),
      ui: {
        hasUI: () => true,
        confirm: async (title, message) => {
          prompts.push(`${title}: ${message}`);
          return true;
        },
      },
      args: [FAKE_AGENT, "--report", reportPath],
    });

    provider.setEnv({ VIBE_ACP_BIN: process.execPath });

    const events = await collectEvents(
      provider.streamSimple!(
        fakeModel("fake-one"),
        transcript([userMessage("Run ls")]),
      ),
    );
    assert.equal(events.at(-1)?.type, "done");
    assert.deepEqual(prompts, []);

    await pool.reset();
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.deepEqual(report.permissionOutcomes, ["cancelled"]);
  }),
);

test(
  "default settings show Vibe's requests when its own tools are on",
  withTempDir(async (dir) => {
    const reportPath = join(dir, "report.json");
    const pool = new VibeSessionPool();
    const prompts: string[] = [];

    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSettings: () => ({ bridgeOnly: false }),
      ui: {
        hasUI: () => true,
        confirm: async (title, message) => {
          prompts.push(`${title}: ${message}`);
          return true;
        },
      },
      args: [FAKE_AGENT, "--report", reportPath],
    });

    provider.setEnv({ VIBE_ACP_BIN: process.execPath });

    const events = await collectEvents(
      provider.streamSimple!(
        fakeModel("fake-one"),
        transcript([userMessage("Run ls")]),
      ),
    );
    assert.equal(events.at(-1)?.type, "done");
    assert.equal(prompts.length, 1);

    await pool.reset();
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.deepEqual(report.permissionOutcomes, ["selected:allow_once"]);
  }),
);

test(
  "provider aborts cleanly and drops the warm session",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSettings: () => ({ permission: "deny" }),
      args: [FAKE_AGENT, "--behavior", "slow"],
      abortGraceMs: 500,
    });

    provider.setEnv({ VIBE_ACP_BIN: process.execPath });

    const controller = new AbortController();
    const model = fakeModel("fake-one");
    const stream = provider.streamSimple!(
      model,
      transcript([userMessage("Slow task")]),
      { signal: controller.signal },
    );

    const events: AssistantMessageEvent[] = [];
    for await (const event of stream) {
      events.push(event);
      if (event.type === "text_delta" && !controller.signal.aborted) {
        controller.abort();
      }
    }

    const end = events.at(-1);
    assert.equal(end?.type, "error");
    assert.equal((end as { reason: string }).reason, "aborted");
    assert.equal(pool.getStatus(dir), undefined);
  }),
);

test(
  "provider runs in a staged VIBE_HOME so model switches need no config restore",
  withTempDir(async (dir) => {
    const reportPath = join(dir, "report.json");
    const pool = new VibeSessionPool();
    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSettings: () => ({ permission: "deny" }),
      args: [FAKE_AGENT, "--report", reportPath],
    });

    provider.setEnv({ VIBE_ACP_BIN: process.execPath });

    // fake-one is the agent's persisted model; ask for fake-two instead.
    const other = modelFromDiscovery({
      id: "fake-two",
      name: "Fake two",
      thinkingLevels: ["off", "low", "high"],
    });
    const events = await collectEvents(
      provider.streamSimple!(other, transcript([userMessage("Switch models")])),
    );
    assert.equal(events.at(-1)?.type, "done");

    await pool.reset();
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    // The worker ran in its own staged VIBE_HOME, so switching models never
    // mutates ~/.vibe/config.toml and closing needs no restore write.
    assert.deepEqual(report.configOptions, [
      { configId: "model", value: "fake-two" },
    ]);
    assert.notEqual(report.env.VIBE_HOME, process.env.VIBE_HOME);
    assert.equal(
      existsSync(report.env.VIBE_HOME),
      false,
      "staged VIBE_HOME was not cleaned up on reset",
    );
  }),
);

test(
  "provider keeps the persisted model when the turn never changed it",
  withTempDir(async (dir) => {
    const reportPath = join(dir, "report.json");
    const pool = new VibeSessionPool();
    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSettings: () => ({ permission: "deny" }),
      args: [FAKE_AGENT, "--report", reportPath],
    });

    provider.setEnv({ VIBE_ACP_BIN: process.execPath });

    const events = await collectEvents(
      provider.streamSimple!(
        fakeModel("fake-one"),
        transcript([userMessage("Stay put")]),
      ),
    );
    assert.equal(events.at(-1)?.type, "done");

    await pool.reset();
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.deepEqual(report.configOptions, []);
  }),
);

test(
  "provider serializes concurrent turns so one ACP session never takes two prompts",
  withTempDir(async (dir) => {
    const reportPath = join(dir, "report.json");
    const pool = new VibeSessionPool();
    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSettings: () => ({ permission: "deny" }),
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-overlap",
        "--report",
        reportPath,
      ],
    });

    provider.setEnv({ VIBE_ACP_BIN: process.execPath });

    const model = fakeModel("fake-one");
    const [first, second] = await Promise.all([
      collectEvents(
        provider.streamSimple!(model, transcript([userMessage("First")])),
      ),
      collectEvents(
        provider.streamSimple!(model, transcript([userMessage("Second")])),
      ),
    ]);

    // Both turns must answer their own prompt: an unserialized pair overwrites the
    // active callback map, so one stream loses its text entirely.
    assert.match(textOf(first), /First$/);
    assert.match(textOf(second), /Second$/);

    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.equal(
      report.overlaps,
      0,
      "the pool let two prompts run on one session at once",
    );

    await pool.reset();
  }),
);

test("provider auth check hides provider when vibe-acp is missing", async () => {
  const pool = new VibeSessionPool();
  const provider = createVibeProvider({
    pool,
    getCwd: () => process.cwd(),
    getSettings: () => ({}),
    checkAvailable: () => false,
  });

  const status = await provider.auth.apiKey!.check!({
    ctx: authCtx(),
    signal: new AbortController().signal,
  });
  assert.equal(status, undefined);
});

test(
  "provider names the stage and turns silence into a visible status",
  withTempDir(async (dir) => {
    const reportPath = join(dir, "report.json");
    const pool = new VibeSessionPool();
    const statuses: Array<string | undefined> = [];

    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSettings: () => ({ permission: "deny" }),
      ui: {
        hasUI: () => false,
        setStatus: (_key, text) => statuses.push(text),
      },
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--report",
        reportPath,
      ],
    });
    provider.setEnv({ VIBE_ACP_BIN: process.execPath });

    // Reasoning is the first thing Vibe produces; before it there is only silence.
    await collectEvents(
      provider.streamSimple!(
        fakeModel("fake-one"),
        transcript([
          systemMessage("Stay brief."),
          userMessage("First question"),
        ]),
        { reasoning: "high" },
      ),
    );

    assert.equal(
      statuses[0],
      "vibe · starting",
      "status is named before the handshake completes",
    );
    assert.ok(
      statuses.includes("vibe · thinking"),
      "reasoning changes the status",
    );
    assert.ok(statuses.includes("vibe · replying"), "text changes the status");
    await pool.reset();
  }),
);

test(
  "pool reports a silent agent instead of waiting out the deadline",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    const idles: number[] = [];
    const abort = new AbortController();

    const result = await pool.runTurn({
      cwd: dir,
      messages: [systemMessage("Stay brief."), userMessage("Do it")],
      model: "fake-one",
      permission: "deny",
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--behavior",
        "hang",
        "--report",
        join(dir, "report.json"),
      ],
      // Bounded so a regression against the old tree fails in seconds instead of
      // sitting out the real fifteen-minute turn deadline.
      timeoutMs: 3_000,
      idleReportMs: 40,
      abortGraceMs: 50,
      onIdle: (silentMs) => {
        idles.push(silentMs);
        abort.abort();
      },
      signal: abort.signal,
    });

    assert.ok(idles.length >= 1, "onIdle fired while the agent said nothing");
    assert.ok(
      idles[0]! >= 40,
      `silentMs should reflect the silence, got ${idles[0]}`,
    );
    assert.equal(result.cancelled, true);
    await pool.reset();
  }),
);

function spawnCount(path: string): number {
  try {
    return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}

/** The report of the one agent whose last prompt carried this text. */
function reportFor(dir: string, prompt: string): FakeReport {
  const reports = readdirSync(dir)
    .filter((name) => name.startsWith("report-") && name.endsWith(".json"))
    .map(
      (name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as FakeReport,
    );
  // The last prompt, because a cold prompt restates the whole transcript: an
  // earlier question's text also appears in later agents' prompts.
  const matching = reports.filter((report) =>
    (report.prompts.at(-1) ?? "").includes(prompt),
  );
  assert.equal(
    matching.length,
    1,
    `${matching.length} agents were last prompted with ${JSON.stringify(prompt)}`,
  );
  return matching[0]!;
}

test(
  "a suspended worker loads its persisted Vibe session and sends only the delta",
  withTempDir(async (dir) => {
    const reportPath = join(dir, "report.json");
    const spawnLog = join(dir, "spawns.log");
    const pool = new VibeSessionPool({ idleReapMs: 60 });
    const spec = {
      cwd: dir,
      model: "fake-two",
      permission: "deny" as const,
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--report",
        reportPath,
        "--spawn-log",
        spawnLog,
      ],
    };
    const reply = (text: string): AssistantMessage =>
      ({
        role: "assistant",
        content: [{ type: "text", text }],
        timestamp: Date.now(),
      }) as unknown as AssistantMessage;
    try {
      const firstInput = [
        systemMessage("Stay brief."),
        userMessage("First question"),
      ];
      const first = await pool.runTurn({
        ...spec,
        sessionId: "s1",
        messages: firstInput,
      });
      const answer = reply(first.text);
      first.commitSync(answer);

      // Idle reap closes the worker and remembers its completed session.
      await waitFor(
        () => pool.getStatus(dir, "s1") === undefined,
        "worker to be idle-reaped",
      );
      assert.equal(readFileSync(spawnLog, "utf8").trim().split("\n").length, 1);

      const second = await pool.runTurn({
        ...spec,
        sessionId: "s1",
        messages: [...firstInput, answer, userMessage("Second question")],
      });
      assert.equal(second.reusedSession, true);
      assert.equal(pool.getLastDecision(dir, "s1")?.reason, "restored");
      assert.equal(readFileSync(spawnLog, "utf8").trim().split("\n").length, 2);
      assert.equal(
        second.usageDelta?.inputTokens,
        100,
        "the loaded session's cumulative baseline was not kept",
      );
      assert.equal(
        pool.getStatus(dir, "s1")?.cumulativeUsage?.inputTokens,
        200,
      );
      const live = pool.getStatus(dir, "s1")?.sessionId;

      await pool.reset();
      const report = JSON.parse(readFileSync(reportPath, "utf8"));
      assert.deepEqual(report.loadSession, {
        cwd: dir,
        sessionId: live,
        mcpServers: [],
      });
      assert.equal(
        report.prompts.length,
        1,
        "the restored turn replayed the transcript into a fresh session",
      );
      assert.deepEqual(
        report.prompts,
        ["Second question"],
        "the restored turn replayed the transcript",
      );
      // No throwaway session/new settings probe is needed with a staged VIBE_HOME.
      assert.equal(
        report.newSessionIds.length,
        0,
        "the restore opened an unnecessary session/new probe",
      );
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "a second Pi session never adopts a Vibe session another key is using",
  withTempDir(async (dir) => {
    // Two Pi sessions appending to one persisted Vibe conversation would interleave
    // their transcripts, so only the key that already owns it may resume it.
    const pool = new VibeSessionPool();
    const spec = {
      cwd: dir,
      model: "fake-two",
      permission: "deny" as const,
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--report",
        join(dir, "report-{pid}.json"),
      ],
    };
    const records: unknown[] = [];
    const capturing = new VibeSessionPool({
      onPersist: (record) => records.push(record),
    });
    const answerTo = (text: string): AssistantMessage =>
      ({
        role: "assistant",
        content: [{ type: "text", text }],
        timestamp: Date.now(),
      }) as unknown as AssistantMessage;
    const firstInput = [
      systemMessage("Stay brief."),
      userMessage("First question"),
    ];
    try {
      const first = await capturing.runTurn({
        ...spec,
        sessionId: "a",
        messages: firstInput,
      });
      const reply = answerTo(first.text);
      first.commitSync(reply);
      await capturing.reset();
      const persisted = parsePersistedVibeSession(records[0]);
      assert.ok(persisted, "the first turn persisted no resumable session");

      // Key "a" resumes that conversation, so it is the key holding it. Offering
      // the same Vibe session to key "b" must be refused.
      pool.adoptPersisted(dir, "a", persisted);
      await pool.runTurn({
        ...spec,
        sessionId: "a",
        messages: [...firstInput, reply, userMessage("Second question")],
      });
      assert.equal(pool.getLastDecision(dir, "a")?.reason, "restored");

      pool.adoptPersisted(dir, "b", persisted);
      await pool.runTurn({
        ...spec,
        sessionId: "b",
        messages: [...firstInput, reply, userMessage("Third question")],
      });
      assert.notEqual(pool.getLastDecision(dir, "b")?.reason, "restored");
      await pool.reset();
      // An agent writes its report as it exits, so read them after the close.
      assert.equal(
        reportFor(dir, "Third question").loadSession,
        null,
        "key b loaded a Vibe session key a holds",
      );
      assert.equal(
        reportFor(dir, "Second question").loadSession?.sessionId,
        persisted.sessionId,
      );
    } finally {
      await capturing.reset();
      await pool.reset();
    }
  }),
);

test(
  "a Vibe session another Pi process holds is not restored here",
  withTempDir(async (dir) => {
    // Two Pi processes can share one session file, and each would load the same
    // persisted Vibe conversation. Only the process that holds its claim may
    // resume it; the other has to start cold and say why.
    // One launch profile for every turn, so a snapshot survives on its own merits
    // rather than on a matching args list. `{pid}` keeps a report per agent.
    const spec = {
      cwd: dir,
      model: "fake-two",
      permission: "deny" as const,
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--report",
        join(dir, "report-{pid}.json"),
      ],
    };
    const answerTo = (text: string): AssistantMessage =>
      ({
        role: "assistant",
        content: [{ type: "text", text }],
        timestamp: Date.now(),
      }) as unknown as AssistantMessage;
    const firstInput = [
      systemMessage("Stay brief."),
      userMessage("First question"),
    ];
    const records: unknown[] = [];
    const seed = new VibeSessionPool({
      onPersist: (record) => records.push(record),
    });
    const blocked = new VibeSessionPool();
    const resumed = new VibeSessionPool();
    let holder: Awaited<ReturnType<typeof holdClaimOutside>> | undefined;
    try {
      const first = await seed.runTurn({
        ...spec,
        sessionId: "s1",
        messages: firstInput,
      });
      const reply = answerTo(first.text);
      first.commitSync(reply);
      const persisted = parsePersistedVibeSession(records[0]);
      assert.ok(persisted, "the seed turn persisted no resumable session");
      await seed.reset();

      holder = await holdClaimOutside(persisted.sessionId);
      blocked.adoptPersisted(dir, "s1", persisted);
      const blockedTurn = await blocked.runTurn({
        ...spec,
        sessionId: "s1",
        messages: [...firstInput, reply, userMessage("Second question")],
      });
      const blockedDecision = blocked.getLastDecision(dir, "s1");
      assert.notEqual(
        blockedDecision?.reason,
        "restored",
        "a foreign claim was ignored",
      );
      assert.match(
        String(blockedDecision?.detail),
        new RegExp(`another live Pi process \\(pid ${holder.pid}\\)`),
        "the cold start did not name the process holding the session",
      );
      assert.equal(
        blockedTurn.reusedSession,
        false,
        "the blocked turn reused something",
      );
      await blocked.reset();
      const blockedReport = reportFor(dir, "Second question");
      assert.equal(
        blockedReport.loadSession,
        null,
        "a foreign session was loaded anyway",
      );

      await holder.stop();
      holder = undefined;

      // With the other process gone its claim is stale, so this one may resume.
      resumed.adoptPersisted(dir, "s1", persisted);
      const resumedTurn = await resumed.runTurn({
        ...spec,
        sessionId: "s1",
        messages: [...firstInput, reply, userMessage("Third question")],
      });
      assert.equal(resumedTurn.reusedSession, true);
      assert.equal(resumed.getLastDecision(dir, "s1")?.reason, "restored");

      // The claim follows the holder: gone once nothing here holds the session.
      assert.ok(
        sessionClaimFiles(persisted.sessionId).length > 0,
        "the resumed conversation was not claimed",
      );
      await resumed.reset();
      assert.equal(
        sessionClaimFiles(persisted.sessionId).length,
        0,
        "reset left the claim behind",
      );
      // An agent writes its report as it exits, so read it after the close.
      assert.equal(
        reportFor(dir, "Third question").loadSession?.sessionId,
        persisted.sessionId,
      );
    } finally {
      await holder?.stop();
      await seed.reset();
      await blocked.reset();
      await resumed.reset();
    }
  }),
);

test(
  "draining closes idle workers at once and lets a running turn finish",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    const turn = (sessionId: string, delayMs: number) =>
      pool.runTurn({
        cwd: dir,
        sessionId,
        model: "fake-two",
        permission: "deny",
        command: process.execPath,
        args: [
          FAKE_AGENT,
          "--behavior",
          "normal",
          "--turn-delay",
          String(delayMs),
        ],
        messages: [systemMessage("Stay brief."), userMessage("First question")],
      });
    try {
      await turn("idle", 0);
      const running = turn("busy", 1_500);
      await waitFor(
        () => pool.getStatus(dir, "busy") !== undefined,
        "the busy worker to open",
      );
      const drained = pool.drain();
      await waitFor(
        () => pool.getStatus(dir, "idle") === undefined,
        "the idle worker to close",
      );
      assert.ok(
        pool.getStatus(dir, "busy"),
        "the running turn lost its worker",
      );
      const result = await running;
      assert.equal(result.cancelled, false);
      assert.ok(result.text.length > 0);
      await drained;
      assert.equal(pool.getStatus(dir, "busy"), undefined);
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "a new idle limit applies to a session that is already open",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool({ idleReapMs: 60_000 });
    try {
      await pool.runTurn({
        cwd: dir,
        sessionId: "s1",
        model: "fake-two",
        permission: "deny",
        command: process.execPath,
        args: [FAKE_AGENT, "--behavior", "provider-multi"],
        messages: [systemMessage("Stay brief."), userMessage("First question")],
      });
      assert.ok(pool.getStatus(dir, "s1"));
      pool.setIdleReapMs(60);
      await waitFor(
        () => pool.getStatus(dir, "s1") === undefined,
        "worker to be idle-reaped",
      );
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "a conversation this process runs is claimed for it, and freed on close",
  withTempDir(async (dir) => {
    // The claim has to exist for a conversation that was never resumed, or a
    // second Pi reading its persisted entry later would load and append to it.
    const pool = new VibeSessionPool({ idleReapMs: 250 });
    const spec = {
      cwd: dir,
      model: "fake-two",
      permission: "deny" as const,
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--report",
        join(dir, "report.json"),
      ],
    };
    const messages = [
      systemMessage("Stay brief."),
      userMessage("First question"),
    ];
    let live: string | undefined;
    try {
      const first = await pool.runTurn({ ...spec, sessionId: "s1", messages });
      live = pool.getStatus(dir, "s1")?.sessionId;
      assert.ok(live, "the turn left no warm session to claim");
      const reply = {
        role: "assistant",
        content: [{ type: "text", text: first.text }],
        timestamp: Date.now(),
      } as unknown as AssistantMessage;
      first.commitSync(reply);

      const seen = await claimOutside(live);
      assert.equal(
        seen.ok,
        false,
        "another process could claim a conversation this one is running",
      );
      assert.equal(seen.reason, "held");
      assert.equal(
        seen.owner?.pid,
        process.pid,
        "the claim names the wrong owner",
      );

      // A suspended conversation stays claimed: returning may resume it.
      await waitFor(
        () => pool.getStatus(dir, "s1") === undefined,
        "worker to be idle-reaped",
      );
      assert.ok(
        sessionClaimFiles(live).length > 0,
        "the suspended conversation lost its claim",
      );
      assert.equal(
        (await claimOutside(live)).ok,
        false,
        "a suspended conversation was claimable",
      );

      await pool.reset();
      assert.equal(
        sessionClaimFiles(live).length,
        0,
        "reset left the claim behind",
      );
      // The probing process claims and exits, leaving a lock this test removes.
      assert.ok(
        (await claimOutside(live)).ok,
        "a closed conversation stayed claimed",
      );
    } finally {
      await pool.reset();
      if (live) {
        rmSync(sessionLockDir(live), { recursive: true, force: true });
      }
    }
  }),
);

test(
  "a completed restore never replaces a worker that is already live",
  withTempDir(async (dir) => {
    // Two workers for one key would leak the replaced agent process and its
    // settings claim, so a snapshot must never be loaded over a live worker.
    const reportPath = join(dir, "report.json");
    const spawnLog = join(dir, "spawns.log");
    // Same launch profile for every worker: the snapshot only survives when its
    // launch key still matches, which is what makes this a real restore attempt.
    const spec = {
      cwd: dir,
      model: "fake-two",
      permission: "deny" as const,
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--report",
        reportPath,
        "--spawn-log",
        spawnLog,
      ],
    };
    const answerTo = (text: string): AssistantMessage =>
      ({
        role: "assistant",
        content: [{ type: "text", text }],
        timestamp: Date.now(),
      }) as unknown as AssistantMessage;
    const firstInput = [
      systemMessage("Stay brief."),
      userMessage("First question"),
    ];
    const records: unknown[] = [];
    const seed = new VibeSessionPool({
      onPersist: (record) => records.push(record),
    });
    const pool = new VibeSessionPool();
    try {
      const first = await seed.runTurn({
        ...spec,
        sessionId: "s1",
        messages: firstInput,
      });
      const reply = answerTo(first.text);
      first.commitSync(reply);
      await seed.reset();
      const persisted = parsePersistedVibeSession(records[0]);
      assert.ok(persisted, "the seed turn persisted no resumable session");
      const spawned = spawnCount(spawnLog);
      assert.equal(spawned, 1, "the seed turn did not open exactly one worker");

      await pool.prewarm({ ...spec, sessionId: "s1", messages: [] });
      assert.equal(
        spawnCount(spawnLog),
        spawned + 1,
        "prewarm did not open a worker",
      );
      const live = pool.getStatus(dir, "s1")?.sessionId;
      pool.adoptPersisted(dir, "s1", persisted);

      await pool.runTurn({
        ...spec,
        sessionId: "s1",
        messages: [...firstInput, reply, userMessage("Second question")],
      });
      assert.equal(pool.getLastDecision(dir, "s1")?.reason, "adopted");
      assert.equal(
        pool.getStatus(dir, "s1")?.sessionId,
        live,
        "the turn replaced the live worker",
      );
      assert.equal(
        spawnCount(spawnLog),
        spawned + 1,
        "the turn opened a second worker beside the live one",
      );
    } finally {
      await seed.reset();
      await pool.reset();
    }
  }),
);

test(
  "a failed session load falls back to a cold session instead of failing the turn",
  withTempDir(async (dir) => {
    const reportPath = join(dir, "report.json");
    const pool = new VibeSessionPool({ idleReapMs: 60 });
    const spec = {
      cwd: dir,
      model: "fake-two",
      permission: "deny" as const,
      command: process.execPath,
      args: [FAKE_AGENT, "--behavior", "load-fails", "--report", reportPath],
    };
    try {
      const firstInput = [
        systemMessage("Stay brief."),
        userMessage("First question"),
      ];
      const first = await pool.runTurn({
        ...spec,
        sessionId: "s1",
        messages: firstInput,
      });
      const answer = {
        role: "assistant",
        content: [{ type: "text", text: first.text }],
        timestamp: Date.now(),
      } as unknown as AssistantMessage;
      first.commitSync(answer);
      await waitFor(
        () => pool.getStatus(dir, "s1") === undefined,
        "worker to be idle-reaped",
      );

      const second = await pool.runTurn({
        ...spec,
        sessionId: "s1",
        messages: [...firstInput, answer, userMessage("Second question")],
      });
      // Load failed (-32000), so the turn rebuilt cold with the full transcript,
      // reporting the idle-expiry that closed the previous worker.
      assert.equal(second.reusedSession, false);
      assert.equal(pool.getLastDecision(dir, "s1")?.reason, "idle-expiry");
      await pool.reset();
      assert.equal(
        existsSync(`${reportPath}.load-attempted`),
        true,
        "the failed load was never attempted",
      );
      const report = JSON.parse(readFileSync(reportPath, "utf8"));
      assert.match(report.prompts[0], /First question/);
      assert.match(report.prompts[0], /Second question/);
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "a suspended session is not loaded after its transcript diverges",
  withTempDir(async (dir) => {
    const reportPath = join(dir, "report.json");
    const pool = new VibeSessionPool({ idleReapMs: 60 });
    const spec = {
      cwd: dir,
      model: "fake-two",
      permission: "deny" as const,
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--report",
        reportPath,
      ],
    };
    try {
      const firstInput = [
        systemMessage("Stay brief."),
        userMessage("First question"),
      ];
      const first = await pool.runTurn({
        ...spec,
        sessionId: "s1",
        messages: firstInput,
      });
      const answer = {
        role: "assistant",
        content: [{ type: "text", text: first.text }],
        timestamp: Date.now(),
      } as unknown as AssistantMessage;
      first.commitSync(answer);
      await waitFor(
        () => pool.getStatus(dir, "s1") === undefined,
        "worker to be idle-reaped",
      );

      const second = await pool.runTurn({
        ...spec,
        sessionId: "s1",
        messages: [
          systemMessage("Stay brief."),
          userMessage("Edited first question"),
          answer,
          userMessage("Second"),
        ],
      });
      assert.equal(second.reusedSession, false);
      await pool.reset();
      const report = JSON.parse(readFileSync(reportPath, "utf8"));
      assert.equal(report.loadSession, null);
      assert.match(report.prompts[0], /Edited first question/);
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "prewarm restores a suspended session instead of opening a cold worker",
  withTempDir(async (dir) => {
    const reportPath = join(dir, "report.json");
    const spawnLog = join(dir, "spawns.log");
    const pool = new VibeSessionPool({ idleReapMs: 60 });
    const spec = {
      cwd: dir,
      model: "fake-two",
      permission: "deny" as const,
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--report",
        reportPath,
        "--spawn-log",
        spawnLog,
      ],
    };
    try {
      const firstInput = [
        systemMessage("Stay brief."),
        userMessage("First question"),
      ];
      const first = await pool.runTurn({
        ...spec,
        sessionId: "s1",
        messages: firstInput,
      });
      const answer = {
        role: "assistant",
        content: [{ type: "text", text: first.text }],
        timestamp: Date.now(),
      } as unknown as AssistantMessage;
      first.commitSync(answer);
      await waitFor(
        () => pool.getStatus(dir, "s1") === undefined,
        "worker to be idle-reaped",
      );

      await pool.prewarm({ ...spec, sessionId: "s1", messages: [] });
      assert.ok(
        pool.getStatus(dir, "s1"),
        "prewarm did not open a restored worker",
      );
      assert.equal(readFileSync(spawnLog, "utf8").trim().split("\n").length, 2);

      const second = await pool.runTurn({
        ...spec,
        sessionId: "s1",
        messages: [...firstInput, answer, userMessage("Second question")],
      });
      assert.equal(second.reusedSession, true);
      assert.equal(pool.getLastDecision(dir, "s1")?.reason, "reused");
      await pool.reset();
      const report = JSON.parse(readFileSync(reportPath, "utf8"));
      assert.ok(
        report.loadSession,
        "prewarm opened a cold worker instead of loading the persisted session",
      );
      assert.deepEqual(report.prompts, ["Second question"]);
    } finally {
      await pool.reset();
    }
  }),
);

test("a persisted session record is rejected unless every field validates", () => {
  const hex = (fill: string) => fill.repeat(64);
  const valid = () => ({
    version: 1,
    sessionId: "3f8a1c2e-9b40-4c11-8c77-5f1a2b3c4d5e",
    cwd: "/home/someone/project",
    bridgeKey: "write,terminal",
    launchKey: hex("a"),
    sync: {
      systemPromptFingerprint: hex("b"),
      syncedInputCount: 3,
      syncedInputFingerprint: hex("c"),
      syncedAssistantFingerprint: hex("d"),
    },
  });
  const accepted = parsePersistedVibeSession(valid());
  assert.ok(accepted, "the reference record did not validate");
  assert.equal(accepted.bridgeKey, "write,terminal");

  const rejections: Array<
    [string, (record: ReturnType<typeof valid>) => unknown]
  > = [
    ["a non-object", () => undefined],
    ["a cleared tombstone", () => ({ version: 1, cleared: true })],
    ["another version", (record) => ({ ...record, version: 2 })],
    [
      "a session id with a path separator",
      (record) => ({ ...record, sessionId: "a/b" }),
    ],
    [
      "an over-long session id",
      (record) => ({ ...record, sessionId: "a".repeat(129) }),
    ],
    ["an empty cwd", (record) => ({ ...record, cwd: "" })],
    ["an over-long cwd", (record) => ({ ...record, cwd: "/".repeat(4097) })],
    ["a numeric bridge key", (record) => ({ ...record, bridgeKey: 7 })],
    [
      "an over-long bridge key",
      (record) => ({ ...record, bridgeKey: "a".repeat(257) }),
    ],
    [
      "a non-hex launch key",
      (record) => ({ ...record, launchKey: "z".repeat(64) }),
    ],
    [
      "a short launch key",
      (record) => ({ ...record, launchKey: "a".repeat(63) }),
    ],
    ["no sync", (record) => ({ ...record, sync: undefined })],
    ["a non-object sync", (record) => ({ ...record, sync: "sync" })],
    [
      "a non-hex system fingerprint",
      (record) => ({
        ...record,
        sync: { ...record.sync, systemPromptFingerprint: "B".repeat(64) },
      }),
    ],
    [
      "a missing input fingerprint",
      (record) => ({
        ...record,
        sync: { ...record.sync, syncedInputFingerprint: undefined },
      }),
    ],
    [
      "a missing assistant fingerprint",
      (record) => ({
        ...record,
        sync: { ...record.sync, syncedAssistantFingerprint: undefined },
      }),
    ],
    [
      "a fractional input count",
      (record) => ({
        ...record,
        sync: { ...record.sync, syncedInputCount: 1.5 },
      }),
    ],
    [
      "a negative input count",
      (record) => ({
        ...record,
        sync: { ...record.sync, syncedInputCount: -1 },
      }),
    ],
    [
      "a string input count",
      (record) => ({
        ...record,
        sync: { ...record.sync, syncedInputCount: "3" },
      }),
    ],
  ];
  for (const [label, mutate] of rejections) {
    assert.equal(
      parsePersistedVibeSession(mutate(valid())),
      undefined,
      `accepted ${label}`,
    );
  }
  // A zero count is legal: a completed turn can consist of the system prompt only.
  assert.ok(
    parsePersistedVibeSession({
      ...valid(),
      sync: { ...valid().sync, syncedInputCount: 0 },
    }),
  );
});

test(
  "completed sync points persist without prompt text and restore in a new pool",
  withTempDir(async (dir) => {
    const reportPath = join(dir, "report.json");
    const spec = {
      cwd: dir,
      model: "fake-two",
      permission: "deny" as const,
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--report",
        reportPath,
      ],
    };
    const records: unknown[] = [];
    const firstPool = new VibeSessionPool({
      onPersist: (record) => records.push(record),
    });
    const secondPool = new VibeSessionPool();
    const firstInput = [
      systemMessage("TOP SECRET SYSTEM PROMPT"),
      userMessage("First question"),
    ];
    const answer = (text: string): AssistantMessage =>
      ({
        role: "assistant",
        content: [{ type: "text", text }],
        timestamp: Date.now(),
      }) as unknown as AssistantMessage;
    try {
      const first = await firstPool.runTurn({
        ...spec,
        sessionId: "s1",
        messages: firstInput,
        systemPrompt: "TOP SECRET SYSTEM PROMPT",
      });
      const reply = answer(first.text);
      first.commitSync(reply);
      assert.equal(records.length, 1);
      assert.doesNotMatch(JSON.stringify(records[0]), /TOP SECRET/);
      assert.doesNotMatch(JSON.stringify(records[0]), /First question/);
      const persisted = parsePersistedVibeSession(records[0]);
      assert.ok(persisted, "the emitted record did not validate");
      assert.equal(
        persisted.sessionId,
        firstPool.getStatus(dir, "s1")?.sessionId,
      );
      assert.equal(persisted.cwd, dir);
      assert.equal(
        parsePersistedVibeSession({ version: 1, sessionId: "x" }),
        undefined,
      );
      await firstPool.reset();

      secondPool.adoptPersisted(dir, "s1", persisted);
      const second = await secondPool.runTurn({
        ...spec,
        sessionId: "s1",
        messages: [...firstInput, reply, userMessage("Second question")],
        systemPrompt: "TOP SECRET SYSTEM PROMPT",
      });
      assert.equal(second.reusedSession, true);
      assert.equal(secondPool.getLastDecision(dir, "s1")?.reason, "restored");
      await secondPool.reset();
      const report = JSON.parse(readFileSync(reportPath, "utf8"));
      assert.deepEqual(report.loadSession, {
        cwd: dir,
        sessionId: persisted.sessionId,
        mcpServers: [],
      });
      assert.deepEqual(report.prompts, ["Second question"]);
    } finally {
      await firstPool.reset();
      await secondPool.reset();
    }
  }),
);

test(
  "idle warm sessions survive a model switch even after changing model",
  withTempDir(async (dir) => {
    const spawnLog = join(dir, "spawns.log");
    const pool = new VibeSessionPool();
    const spec = {
      cwd: dir,
      model: "fake-one",
      permission: "deny" as const,
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--spawn-log",
        spawnLog,
      ],
    };
    try {
      await pool.runTurn({
        ...spec,
        sessionId: "s1",
        messages: [userMessage("First")],
      });
      assert.equal(pool.canRetainOnModelSwitch(dir, "s1"), true);

      // Selecting a different model only writes to the worker's staged VIBE_HOME,
      // so both idle workers can stay warm until the ordinary idle reap.
      const changed = await pool.runTurn({
        ...spec,
        model: "fake-two",
        sessionId: "s2",
        messages: [userMessage("Second")],
      });
      assert.ok(changed.sessionId);
      assert.equal(pool.canRetainOnModelSwitch(dir, "s2"), true);
      assert.equal(pool.canRetainOnModelSwitch(dir, "s1"), true);
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "warm sessions are keyed by Pi session in the same workspace",
  withTempDir(async (dir) => {
    const spawnLog = join(dir, "spawns.log");
    const pool = new VibeSessionPool();
    const spec = {
      cwd: dir,
      model: "fake-one",
      permission: "deny" as const,
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--spawn-log",
        spawnLog,
      ],
    };
    const reply = (text: string): AssistantMessage =>
      ({
        role: "assistant",
        content: [{ type: "text", text }],
        timestamp: Date.now(),
      }) as AssistantMessage;
    const turn = async (sessionId: string, messages: Message[]) => {
      const result = await pool.runTurn({ ...spec, sessionId, messages });
      result.commitSync(reply(result.text));
      return result;
    };

    try {
      const firstA = [systemMessage("Stay brief."), userMessage("A first")];
      const firstB = [systemMessage("Stay brief."), userMessage("B first")];
      const a1 = await turn("session-a", firstA);
      const b1 = await turn("session-b", firstB);
      assert.equal(
        spawnCount(spawnLog),
        2,
        "each Pi session should open its own warm worker",
      );
      assert.ok(
        pool.getStatus(dir, "session-a"),
        "session A has no warm worker",
      );
      assert.ok(
        pool.getStatus(dir, "session-b"),
        "session B has no warm worker",
      );
      assert.equal(
        pool.getStatus(dir),
        undefined,
        "a session-scoped worker should not answer an unscoped lookup",
      );

      // Returning to session A must reuse A's worker instead of rebuilding it or
      // using the worker session B replaced it with.
      const a2 = await turn("session-a", [
        ...firstA,
        reply(a1.text),
        userMessage("A second"),
      ]);
      assert.equal(
        spawnCount(spawnLog),
        2,
        "returning to session A rebuilt its worker",
      );
      assert.match(a2.text, /reply 2:/);
      assert.equal(pool.getLastDecision(dir, "session-a")?.reason, "reused");

      const b2 = await turn("session-b", [
        ...firstB,
        reply(b1.text),
        userMessage("B second"),
      ]);
      assert.equal(
        spawnCount(spawnLog),
        2,
        "returning to session B rebuilt its worker",
      );
      assert.match(b2.text, /reply 2:/);
      assert.equal(pool.getLastDecision(dir, "session-b")?.reason, "reused");

      await pool.reset(dir, "session-a");
      assert.equal(
        pool.getStatus(dir, "session-a"),
        undefined,
        "reset did not close the named session",
      );
      assert.ok(
        pool.getStatus(dir, "session-b"),
        "reset closed another Pi session in the same workspace",
      );
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "provider passes Pi's session id into the warm-session key",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSessionId: () => "pi-session-alpha",
      getSettings: () => ({ permission: "deny" }),
      args: [FAKE_AGENT, "--behavior", "provider-multi"],
    });
    provider.setEnv({ VIBE_ACP_BIN: process.execPath });

    try {
      const events = await collectEvents(
        provider.streamSimple!(
          fakeModel(),
          transcript([userMessage("Keyed by Pi session")]),
          {
            sessionId: "pi-session-alpha",
          },
        ),
      );
      assert.equal(events.at(-1)?.type, "done");
      assert.ok(
        pool.getStatus(dir, "pi-session-alpha"),
        "the turn left no warm session for its Pi session",
      );
      assert.equal(
        pool.getStatus(dir),
        undefined,
        "the turn used an unscoped workspace key",
      );
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "two live workers in one workspace each run in their own staged VIBE_HOME",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSettings: () => ({ permission: "deny" }),
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--report",
        join(dir, "report-{pid}.json"),
      ],
    });
    provider.setEnv({ VIBE_ACP_BIN: process.execPath });

    const reports = () =>
      readdirSync(dir)
        .filter((name) => name.startsWith("report-"))
        .map(
          (name) =>
            JSON.parse(readFileSync(join(dir, name), "utf8")) as {
              env: Record<string, string>;
              configOptions: Array<{ configId: string; value: string }>;
            },
        );

    try {
      const turn = (sessionId: string) =>
        collectEvents(
          provider.streamSimple!(
            fakeModel("fake-two"),
            transcript([userMessage("Switch models")]),
            { sessionId },
          ),
        );
      assert.equal((await turn("session-a")).at(-1)?.type, "done");
      assert.equal((await turn("session-b")).at(-1)?.type, "done");
      assert.ok(
        pool.getStatus(dir, "session-a"),
        "session A has no warm worker",
      );
      assert.ok(
        pool.getStatus(dir, "session-b"),
        "session B has no warm worker",
      );

      await pool.reset(dir, "session-a");
      await waitFor(() => reports().length >= 1, "the first worker to exit");
      await pool.reset(dir, "session-b");
      await waitFor(() => reports().length >= 2, "the second worker to exit");

      const all = reports();
      assert.notEqual(
        all[0].env.VIBE_HOME,
        all[1].env.VIBE_HOME,
        "workers shared the same staged VIBE_HOME",
      );
      for (const report of all) {
        assert.notEqual(report.env.VIBE_HOME, process.env.VIBE_HOME);
        assert.equal(
          existsSync(report.env.VIBE_HOME),
          false,
          "staged VIBE_HOME was not cleaned up",
        );
        assert.deepEqual(report.configOptions, [
          { configId: "model", value: "fake-two" },
        ]);
      }
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "prewarm opens the agent once and the first turn adopts it",
  withTempDir(async (dir) => {
    const spawnLog = join(dir, "spawns.log");
    const pool = new VibeSessionPool();
    const spec = {
      cwd: dir,
      messages: [] as Message[],
      model: "fake-one",
      permission: "deny" as const,
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--report",
        join(dir, "report.json"),
        "--spawn-log",
        spawnLog,
      ],
    };

    try {
      await pool.prewarm(spec);
      assert.equal(spawnCount(spawnLog), 1, "prewarm started an agent");
      const warm = pool.getStatus(dir);
      assert.ok(warm, "prewarm left a session ready");

      // Two prewarms in the same workspace must not open two agents.
      await pool.prewarm(spec);
      assert.equal(spawnCount(spawnLog), 1);

      const result = await pool.runTurn({
        ...spec,
        messages: [systemMessage("Stay brief."), userMessage("First question")],
      });

      // The turn used the prewarmed agent: no second handshake, same session.
      assert.equal(
        spawnCount(spawnLog),
        1,
        "the turn paid the handshake a second time",
      );
      assert.equal(pool.getStatus(dir)?.sessionId, warm.sessionId);
      assert.match(result.text, /reply 1:/);
    } finally {
      // A failed assertion must not leave an agent holding the event loop open.
      await pool.reset();
    }
  }),
);

test(
  "a prewarm opened with the turn's own tools is adopted instead of replaced",
  withTempDir(async (dir) => {
    const spawnLog = join(dir, "spawns.log");
    const pool = new VibeSessionPool();
    const runtime = createVibeRuntime({
      pool,
      getCwd: () => dir,
      getSettings: () => ({ permission: "deny" }),
      getActiveToolNames: () => new Set(["write", "bash"]),
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--report",
        join(dir, "report.json"),
        "--spawn-log",
        spawnLog,
      ],
    });
    runtime.provider.setEnv({
      VIBE_ACP_BIN: process.execPath,
      PI_VIBE_ACP_CLIENT_TOOLS: "1",
    });

    // What the first turn will declare: the same two tools the prewarm described.
    const system: Message = {
      role: "system",
      content: "Use the available tools.",
      toolsAdded: ["write", "bash"].map((name) => ({
        name,
        description: name,
        parameters: {},
      })),
      timestamp: Date.now(),
    };

    try {
      await runtime.prewarm(fakeModel());
      assert.equal(spawnCount(spawnLog), 1, "prewarm started an agent");

      // A prewarm without capabilities negotiates a different tool set, and the
      // turn has to throw the handshake away and open its own worker.
      const events = await collectEvents(
        runtime.provider.streamSimple!(
          fakeModel(),
          transcript([system, userMessage("Run ls")]),
        ),
      );
      assert.equal(events.at(-1)?.type, "done");
      assert.equal(
        spawnCount(spawnLog),
        1,
        "the bridged turn replaced the prewarmed agent",
      );
      assert.equal(pool.getLastDecision(dir)?.reason, "adopted");
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "prewarm and turn racing still use one agent",
  withTempDir(async (dir) => {
    const spawnLog = join(dir, "spawns.log");
    const pool = new VibeSessionPool();
    const spec = {
      cwd: dir,
      messages: [
        systemMessage("Stay brief."),
        userMessage("First question"),
      ] as Message[],
      model: "fake-one",
      permission: "deny" as const,
      command: process.execPath,
      // Slow handshake so the turn provably starts while the prewarm is open.
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--report",
        join(dir, "report.json"),
        "--spawn-log",
        spawnLog,
        "--init-delay",
        "120",
      ],
    };

    try {
      const warming = pool.prewarm(spec);
      const turn = pool.runTurn(spec);
      await Promise.all([warming, turn]);
      assert.equal(spawnCount(spawnLog), 1, "the race opened two agents");
    } finally {
      await pool.reset();
    }
  }),
);

/** Pids of the agents a spawn log recorded, oldest first. */
function spawnPids(path: string): number[] {
  try {
    return readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as { pid: number }).pid);
  } catch {
    return [];
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test(
  "a different executable replaces the warm worker instead of reusing it",
  withTempDir(async (dir) => {
    const spawnLog = join(dir, "spawns.log");
    const reportPath = join(dir, "report.json");
    // A second path to the same program: what changes is how the agent was
    // launched, which is the thing a running process cannot be talked out of.
    const otherBinary = join(
      dir,
      process.platform === "win32" ? "node-alias.exe" : "node-alias",
    );
    if (process.platform === "win32") {
      copyFileSync(process.execPath, otherBinary);
    } else {
      symlinkSync(process.execPath, otherBinary);
    }

    const pool = new VibeSessionPool();
    const spec = {
      cwd: dir,
      model: "fake-one",
      permission: "deny" as const,
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--report",
        reportPath,
        "--spawn-log",
        spawnLog,
      ],
    };

    try {
      await pool.prewarm({ ...spec, messages: [] });
      const warmed = pool.getStatus(dir);
      assert.ok(warmed, "prewarm left a session ready");

      const reused = await pool.runTurn({
        ...spec,
        messages: [systemMessage("Stay brief."), userMessage("First question")],
      });
      assert.equal(
        spawnCount(spawnLog),
        1,
        "the matching launch was not adopted",
      );
      assert.equal(pool.getStatus(dir)?.sessionId, warmed.sessionId);
      assert.match(reused.text, /reply 1:/);

      // Same workspace, same args, different program. The warm agent was spawned
      // by the old executable, so it must be replaced, not reused.
      const replaced = await pool.runTurn({
        ...spec,
        command: otherBinary,
        messages: [
          systemMessage("Stay brief."),
          userMessage("Second question"),
        ],
      });

      assert.equal(
        spawnCount(spawnLog),
        2,
        "the agent launched for the old executable was reused",
      );
      // Turn numbers restart because a new process is answering.
      assert.match(replaced.text, /reply 1: Second question/);

      const pids = spawnPids(spawnLog);
      await waitFor(() => !isAlive(pids[0]!), "the replaced worker to exit");
    } finally {
      await pool.reset();
    }

    // Disposal closes the ACP session before the process goes away.
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
      closeSession: boolean;
    };
    assert.equal(report.closeSession, true);
  }),
);

test(
  "a different launch environment replaces the warm worker instead of reusing it",
  withTempDir(async (dir) => {
    const spawnLog = join(dir, "spawns.log");
    const reportPath = join(dir, "report.json");
    const pool = new VibeSessionPool();
    // `HOME` decides which Vibe configuration the agent opens, so a warm agent
    // started under another one is not the agent this turn asked for.
    const homeA = join(dir, "home-a");
    const homeB = join(dir, "home-b");
    const envA = { ...process.env, HOME: homeA };
    const envB = { ...process.env, HOME: homeB };
    const spec = {
      cwd: dir,
      model: "fake-one",
      permission: "deny" as const,
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--report",
        reportPath,
        "--spawn-log",
        spawnLog,
      ],
    };

    try {
      await pool.prewarm({ ...spec, env: envA, messages: [] });
      const warmed = pool.getStatus(dir);
      assert.ok(warmed, "prewarm left a session ready");

      // The same environment must still be adopted: the fingerprint has to be
      // stable, not merely different every time it is computed.
      await pool.runTurn({
        ...spec,
        env: envA,
        messages: [systemMessage("Stay brief."), userMessage("First question")],
      });
      assert.equal(
        spawnCount(spawnLog),
        1,
        "an unchanged environment was treated as a new launch",
      );
      assert.equal(pool.getStatus(dir)?.sessionId, warmed.sessionId);

      const replacement = await pool.runTurn({
        ...spec,
        env: envB,
        messages: [
          systemMessage("Stay brief."),
          userMessage("Second question"),
        ],
      });
      assert.equal(
        spawnCount(spawnLog),
        2,
        "the agent launched under the old environment was reused",
      );
      assert.match(
        replacement.text,
        /reply 1: Second question/,
        "the old agent answered the new turn",
      );

      await pool.prewarm({
        ...spec,
        env: { ...envB, VIBE_HOME: join(dir, "vibe-home") },
        messages: [],
      });
      assert.equal(
        spawnCount(spawnLog),
        3,
        "prewarm ignored the new Vibe config root",
      );

      const pids = spawnPids(spawnLog);
      await waitFor(
        () => pids.slice(0, 2).every((pid) => !isAlive(pid)),
        "the replaced workers to exit",
      );
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "an omitted environment is the same launch as the process environment",
  withTempDir(async (dir) => {
    const spawnLog = join(dir, "spawns.log");
    const reportPath = join(dir, "report.json");
    const pool = new VibeSessionPool();
    const spec = {
      cwd: dir,
      model: "fake-one",
      permission: "deny" as const,
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--report",
        reportPath,
        "--spawn-log",
        spawnLog,
      ],
    };

    try {
      // `AcpClient` spawns with `options.env ?? process.env`, so no environment
      // and the explicit process environment describe the same launch.
      await pool.prewarm({ ...spec, messages: [] });
      await pool.runTurn({
        ...spec,
        env: { ...process.env },
        messages: [systemMessage("Stay brief."), userMessage("First question")],
      });
      assert.equal(
        spawnCount(spawnLog),
        1,
        "an omitted environment looked like a different launch",
      );

      // And the other way round, so neither spelling is special-cased.
      await pool.runTurn({
        ...spec,
        messages: [
          systemMessage("Stay brief."),
          userMessage("Second question"),
        ],
      });
      assert.equal(
        spawnCount(spawnLog),
        1,
        "dropping the explicit environment replaced the worker",
      );
    } finally {
      await pool.reset();
    }
  }),
);

test("launch profiles distinguish missing and empty search paths", () => {
  assert.notEqual(
    describeLaunch({ env: {} }),
    describeLaunch({ env: { PATH: "" } }),
  );
});

test(
  "launch profiles use Windows PATH casing and duplicate precedence",
  {
    skip: process.platform !== "win32",
  },
  () => {
    const withPath = (path: string) => describeLaunch({ env: { Path: path } });
    assert.equal(withPath("first"), describeLaunch({ env: { PATH: "first" } }));
    assert.notEqual(withPath("first"), withPath("second"));
    assert.equal(
      withPath("first"),
      describeLaunch({ env: { Path: "ignored", PATH: "first" } }),
    );
  },
);

test("a changed ACP client version is a different launch", () => {
  assert.equal(
    describeLaunch({}),
    describeLaunch({ clientVersion: "unknown" }),
  );
  assert.notEqual(
    describeLaunch({ clientVersion: "1" }),
    describeLaunch({ clientVersion: "2" }),
  );
});

test(
  "a different ACP client name replaces the warm worker instead of reusing it",
  withTempDir(async (dir) => {
    const spawnLog = join(dir, "spawns.log");
    const reportPath = join(dir, "report.json");
    const pool = new VibeSessionPool();
    // The client name is negotiated at `initialize`, so it is part of the launch
    // profile rather than something a running session can be told again.
    const envWith = (name: string) => ({
      ...process.env,
      PI_VIBE_ACP_CLIENT_NAME: name,
    });
    const spec = {
      cwd: dir,
      model: "fake-one",
      permission: "deny" as const,
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--report",
        reportPath,
        "--spawn-log",
        spawnLog,
      ],
    };

    try {
      await pool.prewarm({ ...spec, env: envWith("pi-first"), messages: [] });
      await pool.runTurn({
        ...spec,
        env: envWith("pi-first"),
        messages: [systemMessage("Stay brief."), userMessage("First question")],
      });
      assert.equal(
        spawnCount(spawnLog),
        1,
        "an unchanged client name replaced the worker",
      );

      const replaced = await pool.runTurn({
        ...spec,
        env: envWith("pi-second"),
        messages: [
          systemMessage("Stay brief."),
          userMessage("Second question"),
        ],
      });
      assert.equal(
        spawnCount(spawnLog),
        2,
        "the agent that introduced itself as another client was reused",
      );
      assert.equal(pool.getLastDecision(dir)?.reason, "launch-config-changed");
      // Turn numbers restart because a new process is answering.
      assert.match(replaced.text, /reply 1: Second question/);

      const pids = spawnPids(spawnLog);
      await waitFor(() => !isAlive(pids[0]!), "the replaced worker to exit");
    } finally {
      await pool.reset();
    }

    const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
      initialize: { clientInfo?: { name?: string } } | null;
    };
    assert.equal(
      report.initialize?.clientInfo?.name,
      "pi-second",
      "the replacement did not announce the new client name",
    );
  }),
);

test(
  "a turn can be cancelled while waiting for prewarm",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    const prewarmAbort = new AbortController();
    const turnAbort = new AbortController();
    const spec = {
      cwd: dir,
      messages: [userMessage("Do it")],
      model: "fake-one",
      permission: "deny" as const,
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--behavior",
        "hang-init",
        "--report",
        join(dir, "report.json"),
      ],
      timeoutMs: 1_000,
    };
    const warming = pool.prewarm({ ...spec, signal: prewarmAbort.signal });
    const turn = pool.runTurn({ ...spec, signal: turnAbort.signal });
    const cancelled = assert.rejects(turn, /prompt cancelled/);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Let the turn reach the wait before aborting it, but leave prewarm blocked.
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      turnAbort.abort();
      await Promise.race([
        cancelled,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("cancel waited for prewarm")),
            500,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
      prewarmAbort.abort();
      await warming;
      await cancelled;
      await pool.reset();
    }
  }),
);

test(
  "a failed prewarm is silent and leaves no session behind",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    try {
      await pool.prewarm({
        cwd: dir,
        messages: [],
        model: "fake-one",
        permission: "deny",
        command: join(dir, "definitely-not-a-binary"),
      });
      assert.equal(pool.getStatus(dir), undefined);
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "reset during a prewarm does not resurrect the session",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    const warming = pool.prewarm({
      cwd: dir,
      messages: [],
      model: "fake-one",
      permission: "deny",
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--behavior",
        "normal",
        "--report",
        join(dir, "report.json"),
        "--init-delay",
        "80",
      ],
    });
    try {
      await pool.reset();
      await warming;
      assert.equal(
        pool.getStatus(dir),
        undefined,
        "a session outlived the reset that cancelled it",
      );
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "reset reaps a prewarm that never completes its handshake",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    const abort = new AbortController();
    const fallback = AbortSignal.timeout(3_000);
    const reportPath = join(dir, "report.json");
    const spawnLog = join(dir, "spawns.log");
    const warming = pool.prewarm({
      cwd: dir,
      messages: [],
      model: "fake-one",
      permission: "deny",
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--behavior",
        "hang-init",
        "--report",
        reportPath,
        "--spawn-log",
        spawnLog,
      ],
      signal: AbortSignal.any([abort.signal, fallback]),
    });
    try {
      await waitFor(() => spawnCount(spawnLog) > 0, "prewarm child to start");
      await pool.reset(dir);
      assert.equal(
        fallback.aborted,
        false,
        "reset did not cancel the handshake itself",
      );
      // The fake writes its report at process exit, not at receipt of the abort.
      const report = JSON.parse(readFileSync(reportPath, "utf8"));
      assert.equal(report.behavior, "hang-init");
      await warming;
      assert.equal(pool.getStatus(dir), undefined);
    } finally {
      abort.abort();
      await warming;
      await pool.reset();
    }
  }),
);

test(
  "an unsupported thinking level snaps to one the model offers",
  withTempDir(async (dir) => {
    const reportPath = join(dir, "report.json");
    const pool = new VibeSessionPool();
    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSettings: () => ({ permission: "deny" }),
      ui: { hasUI: () => false },
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--report",
        reportPath,
      ],
    });
    provider.setEnv({ VIBE_ACP_BIN: process.execPath });

    // The fake agent offers off/low/high, so "medium" is not a level it has. It
    // used to send nothing, which left Vibe at whatever config.toml persisted.
    const model = fakeModel("fake-one");
    await collectEvents(
      provider.streamSimple!(
        model,
        transcript([systemMessage("Stay brief."), userMessage("Q")]),
        {
          reasoning: "medium",
        },
      ),
    );

    await pool.reset();
    const configs: Array<{ configId: string; value: string }> = JSON.parse(
      readFileSync(reportPath, "utf8"),
    ).configOptions;
    assert.deepEqual(
      configs.find((option) => option.configId === "thinking"),
      { configId: "thinking", value: "high" },
      "medium must snap to a level the model offers, not vanish",
    );
  }),
);

test(
  "a level the model lacks snaps down or up instead of deferring to Vibe's config",
  withTempDir(async (dir) => {
    const reportPath = join(dir, "report.json");
    const pool = new VibeSessionPool();
    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSettings: () => ({ permission: "deny" }),
      ui: { hasUI: () => false },
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--report",
        reportPath,
        // Vibe's own config sits at "high" and the agent offers low/medium/high;
        // the model below offers the same three, so nothing is snapped away as
        // unsupported by the agent — only Pi's "minimal" needs snapping.
        "--thinking-levels",
        "low,medium,high",
        "--thinking-current",
        "high",
      ],
    });
    provider.setEnv({ VIBE_ACP_BIN: process.execPath });

    const model = modelFromDiscovery({
      id: "fake-one",
      name: "Fake (no minimal)",
      thinkingLevels: ["low", "medium", "high"],
    });
    await collectEvents(
      provider.streamSimple!(
        model,
        transcript([systemMessage("Stay brief."), userMessage("Q")]),
        {
          reasoning: "minimal",
        },
      ),
    );

    await pool.reset();
    const configs: Array<{ configId: string; value: string }> = JSON.parse(
      readFileSync(reportPath, "utf8"),
    ).configOptions;
    assert.deepEqual(
      configs.find((option) => option.configId === "thinking"),
      { configId: "thinking", value: "low" },
      "minimal must snap to the cheapest level the model has, not leave the persisted high",
    );
  }),
);

test(
  "silence is measured from the prompt, not from when the agent was opened",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    const spec = {
      cwd: dir,
      model: "fake-one",
      permission: "deny" as const,
      command: process.execPath,
      // This agent never speaks: it sends no prompt echo, no permission request,
      // and no answer, so nothing but the clock can make it look alive.
      args: [
        FAKE_AGENT,
        "--behavior",
        "hang",
        "--report",
        join(dir, "report.json"),
      ],
      // A quarter-second watchdog. The pre-prompt gap below must be much larger
      // than this, so "measured from the prompt" and "measured from when the agent
      // was opened" cannot produce the same number under CI timing jitter.
      idleReportMs: 250,
    };
    const abort = new AbortController();

    try {
      await pool.prewarm({ ...spec, messages: [] });
      // The agent sat idle after being opened. That gap is not silence *during* a
      // turn, and reporting it as the turn's silence is what made the status line
      // claim `silent 3m` moments into a fresh turn.
      const idleGapMs = 1_500;
      await delay(idleGapMs);

      const reports: number[] = [];
      const turn = pool.runTurn({
        ...spec,
        messages: [systemMessage("Stay brief."), userMessage("Do it")],
        abortGraceMs: 50,
        signal: abort.signal,
        onIdle: (silentMs) => {
          reports.push(silentMs);
          abort.abort();
        },
      });
      await turn;

      assert.ok(reports.length >= 1, "the watchdog reported the silence");
      // Correct reports are a watchdog interval or two (~250-750ms). Counting the
      // pause instead puts the first one at the whole gap, so the bound is the gap
      // itself rather than a number the correct path can hit.
      assert.ok(
        reports[0]! < idleGapMs,
        `the report counted time before the prompt (${reports[0]}ms >= ${idleGapMs}ms gap), not this turn's silence`,
      );
    } finally {
      await pool.reset();
    }
  }),
);

function toolResultMessage(toolCallId: string, text: string): Message {
  return {
    role: "toolResult",
    toolCallId,
    toolName: "tool",
    content: [{ type: "text", text }],
    isError: false,
    timestamp: Date.now(),
  };
}

test(
  "an idle warm session is reaped and cleans up its staged VIBE_HOME",
  withTempDir(async (dir) => {
    const spawnLog = join(dir, "spawns.log");
    const reportPath = join(dir, "report.json");
    const pool = new VibeSessionPool({ idleReapMs: 120 });
    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSettings: () => ({ permission: "deny" }),
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--report",
        reportPath,
        "--spawn-log",
        spawnLog,
      ],
    });

    try {
      provider.setEnv({ VIBE_ACP_BIN: process.execPath });

      const other = modelFromDiscovery({
        id: "fake-two",
        name: "Fake two",
        thinkingLevels: ["off", "low", "high"],
      });
      const events = await collectEvents(
        provider.streamSimple!(
          other,
          transcript([userMessage("Switch models")]),
        ),
      );
      assert.equal(events.at(-1)?.type, "done");
      assert.ok(pool.getStatus(dir), "the turn left no warm session to reap");

      // Vibe stays selected, but nothing prompted the worker: it is 160-280 MB of
      // nothing, so the pool closes it through the ordinary disposal path.
      await waitFor(
        () => pool.getStatus(dir) === undefined,
        "the idle warm session to be reaped",
      );
      assert.equal(pool.getLastDecision(dir)?.reason, "idle-expiry");
      await waitFor(() => {
        try {
          return (
            JSON.parse(readFileSync(reportPath, "utf8")).closeSession === true
          );
        } catch {
          return false;
        }
      }, "the reaped session to close");

      const report = JSON.parse(readFileSync(reportPath, "utf8"));
      assert.deepEqual(report.configOptions, [
        { configId: "model", value: "fake-two" },
      ]);
      assert.equal(
        report.closeSession,
        true,
        "the reaped session was not closed",
      );
      await waitFor(
        () => !existsSync(report.env.VIBE_HOME),
        "the reaped session's staged VIBE_HOME to be removed",
      );

      // The next turn pays a fresh handshake: reaping disposed the old worker
      // rather than only forgetting it.
      const again = await collectEvents(
        provider.streamSimple!(
          fakeModel("fake-two"),
          transcript([userMessage("Second question")]),
        ),
      );
      assert.equal(again.at(-1)?.type, "done");
      assert.equal(spawnCount(spawnLog), 2, "the reaped worker was reused");
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "an idle-reaped completed session resumes through session/load on the next turn",
  withTempDir(async (dir) => {
    const reportPath = join(dir, "report.json");
    const pool = new VibeSessionPool({ idleReapMs: 120 });
    const spec = {
      cwd: dir,
      model: "fake-two",
      permission: "deny" as const,
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--report",
        reportPath,
      ],
    };
    try {
      const firstInput = [
        systemMessage("Stay brief."),
        userMessage("First question"),
      ];
      const first = await pool.runTurn({
        ...spec,
        sessionId: "s1",
        messages: firstInput,
      });
      const answer = {
        role: "assistant",
        content: [{ type: "text", text: first.text }],
        timestamp: Date.now(),
      } as unknown as AssistantMessage;
      first.commitSync(answer);
      await waitFor(
        () => pool.getStatus(dir, "s1") === undefined,
        "the idle worker to be reaped",
      );
      assert.equal(pool.getLastDecision(dir, "s1")?.reason, "idle-expiry");

      const second = await pool.runTurn({
        ...spec,
        sessionId: "s1",
        messages: [...firstInput, answer, userMessage("Second question")],
      });
      assert.equal(second.reusedSession, true);
      assert.equal(pool.getLastDecision(dir, "s1")?.reason, "restored");
      await pool.reset();
      const report = JSON.parse(readFileSync(reportPath, "utf8"));
      assert.ok(report.loadSession, "the idle-reaped session was not loaded");
      assert.deepEqual(report.prompts, ["Second question"]);
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "a worker with a turn in flight is not reaped, and is reaped once it is idle",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool({ idleReapMs: 80 });
    try {
      // Six updates 80ms apart: the turn is provably alive across several idle
      // windows, so a reaper that reaped on the timer alone would kill it.
      const result = await pool.runTurn({
        cwd: dir,
        messages: [systemMessage("Stay brief."), userMessage("Keep going")],
        model: "fake-one",
        permission: "deny",
        command: process.execPath,
        args: [
          FAKE_AGENT,
          "--behavior",
          "keepalive-updates",
          "--report",
          join(dir, "report.json"),
        ],
        timeoutMs: 3_000,
      });

      assert.equal(result.stopReason, "end_turn");
      assert.equal(result.cancelled, false);
      assert.ok(
        pool.getStatus(dir),
        "the turn's own session did not survive it",
      );

      // Same pool, same configuration: now that the turn is over, the reaper acts.
      await waitFor(
        () => pool.getStatus(dir) === undefined,
        "the idle worker to be reaped",
      );
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "a parked turn is not reaped while Pi still owes it an action",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool({ idleReapMs: 80 });
    const reportPath = join(dir, "report.json");
    const spec = {
      cwd: dir,
      model: "fake-one",
      permission: "approve" as const,
      capabilities: { fs: { writeTextFile: true } },
      command: process.execPath,
      args: [FAKE_AGENT, "--behavior", "client-tools", "--report", reportPath],
      timeoutMs: 5_000,
    };
    try {
      const first = await pool.runTurn({
        ...spec,
        messages: [systemMessage("Stay brief."), userMessage("do it")],
      });
      assert.equal(first.stopReason, "tool_use");
      const park = first.parks?.[0];
      assert.ok(park, "the agent asked Pi to do nothing");

      // Several idle windows pass while Vibe is suspended on Pi's answer: the
      // worker is not idle, it is holding a request Pi has not answered yet.
      await delay(300);
      assert.ok(
        pool.getStatus(dir),
        "the parked worker was reaped while Pi still owed it an action",
      );

      // Pi answers, the same turn resumes, and only then does the idle clock apply.
      const resumed = await pool.runTurn({
        ...spec,
        messages: [
          systemMessage("Stay brief."),
          userMessage("do it"),
          toolResultMessage(park.id, "Wrote note.txt"),
        ],
      });
      assert.equal(resumed.stopReason, "end_turn");
      assert.match(
        resumed.text,
        /write=ok/,
        "the resumed turn never saw Pi's result",
      );
      await waitFor(
        () => pool.getStatus(dir) === undefined,
        "the worker to be reaped once idle",
      );
    } finally {
      await pool.reset();
    }
  }),
);

/** A turn parked on a client tool, plus what its tests need to steer and resume it. */
async function parkedTurn(
  dir: string,
  behavior: "client-tools" | "client-tools-once",
  pool: VibeSessionPool,
  options: { imageInput?: boolean; extraArgs?: string[] } = {},
) {
  const reportPath = join(dir, "report.json");
  const spec = {
    cwd: dir,
    model: "fake-one",
    permission: "approve" as const,
    capabilities: { fs: { writeTextFile: true } },
    command: process.execPath,
    args: [
      FAKE_AGENT,
      "--behavior",
      behavior,
      "--report",
      reportPath,
      ...(options.extraArgs ?? []),
    ],
    timeoutMs: 5_000,
    imageInput: options.imageInput === true,
  };
  const opening = [systemMessage("Stay brief."), userMessage("do it")];
  const first = await pool.runTurn({ ...spec, messages: opening });
  const park = first.parks?.[0];
  assert.ok(park, "the agent asked Pi to do nothing");
  const report = () =>
    JSON.parse(readFileSync(reportPath, "utf8")) as FakeReport;
  return {
    spec,
    input: [...opening, toolResultMessage(park.id, "Wrote note.txt")],
    prompts: () => report().prompts,
    report,
  };
}

function assistantReply(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    timestamp: Date.now(),
  } as unknown as AssistantMessage;
}

test(
  "a message steered mid-turn is answered in the same turn and never resent",
  withTempDir(async (dir) => {
    const records: unknown[] = [];
    const pool = new VibeSessionPool({
      onPersist: (record) => records.push(record),
    });
    const restarted = new VibeSessionPool();
    try {
      const { input, prompts, report, spec } = await parkedTurn(
        dir,
        "client-tools-once",
        pool,
      );
      const steered = [...input, userMessage("also clean up zed")];
      pool.notifySteerRequested(dir);
      // A parked turn keeps ownership of delivery; notification is a no-op.
      let streamed = "";
      const resumed = await pool.runTurn({
        ...spec,
        messages: steered,
        onTextDelta: (delta) => {
          streamed += delta;
        },
      });
      assert.equal(resumed.stopReason, "end_turn");
      assert.match(
        resumed.text,
        /^write=ok .*\n\nanswer 2$/s,
        "the two replies ran together",
      );
      assert.equal(streamed, resumed.text);
      // Both prompts were spent in this Pi turn: 18 for the first, 30 for the second.
      assert.equal(resumed.usageDelta?.totalTokens, 48);
      assert.equal(resumed.cumulativeUsage?.totalTokens, 48);
      const answer = assistantReply(resumed.text);
      resumed.commitSync(answer);
      assert.doesNotMatch(
        JSON.stringify(records.at(-1)),
        /also clean up zed/,
        "steering text reached the private sync record",
      );
      await pool.reset();
      assert.equal(prompts().length, 2);
      assert.equal(prompts()[1], "also clean up zed");
      assert.equal(report().cancelCount, 0, "a parked turn was cancelled");

      // A new process restores from the persisted record; nothing is owed.
      const persisted = parsePersistedVibeSession(records.at(-1));
      assert.ok(persisted);
      restarted.adoptPersisted(dir, undefined, persisted);
      const next = await restarted.runTurn({
        ...spec,
        messages: [...steered, answer, userMessage("next question")],
      });
      assert.equal(next.reusedSession, true);
      await restarted.reset();
      assert.deepEqual(prompts(), ["next question"]);
    } finally {
      await pool.reset();
      await restarted.reset();
    }
  }),
);

test(
  "steering is delivered once each when the follow-up prompt parks too",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    try {
      const { input, prompts, spec } = await parkedTurn(
        dir,
        "client-tools",
        pool,
      );
      let messages: Message[] = [...input, userMessage("first correction")];
      for (const next of ["second correction", undefined]) {
        // eslint-disable-next-line no-await-in-loop -- Each pass resumes the previous parked prompt.
        const turn = await pool.runTurn({ ...spec, messages });
        const park = turn.parks?.[0];
        assert.ok(park, "the follow-up prompt did not park");
        messages = [
          ...messages,
          assistantReply(turn.text),
          toolResultMessage(park.id, "Wrote note.txt"),
        ];
        if (next) {
          messages.push(userMessage(next));
        }
      }
      const last = await pool.runTurn({ ...spec, messages });
      assert.equal(last.stopReason, "end_turn");
      await pool.reset();
      assert.deepEqual(prompts().slice(1), [
        "first correction",
        "second correction",
      ]);
    } finally {
      await pool.reset();
    }
  }),
);

test("cancelling the follow-up prompt drops the session", async (t) => {
  await withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    const abort = new AbortController();
    const prompt = AcpClient.prototype.prompt;
    let promptCount = 0;
    t.mock.method(
      AcpClient.prototype,
      "prompt",
      function (this: AcpClient, ...args: Parameters<typeof prompt>) {
        const pending = prompt.apply(this, args);
        promptCount += 1;
        if (promptCount === 2) {
          setImmediate(() => abort.abort());
        }
        return pending;
      },
    );
    try {
      const { input, spec } = await parkedTurn(dir, "client-tools-once", pool);
      const result = await pool.runTurn({
        ...spec,
        messages: [...input, userMessage("hang")],
        signal: abort.signal,
      });
      assert.equal(result.cancelled, true);
      assert.equal(promptCount, 2);
      assert.equal(
        pool.getStatus(dir),
        undefined,
        "a cancelled session stayed warm",
      );
    } finally {
      await pool.reset();
    }
  })();
});

test(
  "a note an extension adds to one request does not trigger a follow-up prompt",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    try {
      const { input, prompts, spec } = await parkedTurn(
        dir,
        "client-tools-once",
        pool,
      );
      const steering = userMessage("real steering");
      const note = userMessage("<working-notes>");
      await pool.runTurn({
        ...spec,
        messages: [...input, steering, note],
        isRecordedMessage: (message) => message === steering,
      });
      await pool.reset();
      assert.deepEqual(prompts().slice(1), ["real steering"]);
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "a note without recorded steering does not trigger a follow-up prompt",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    try {
      const { input, prompts, spec } = await parkedTurn(
        dir,
        "client-tools-once",
        pool,
      );
      await pool.runTurn({
        ...spec,
        messages: [...input, userMessage("<working-notes>")],
        isRecordedMessage: () => false,
      });
      await pool.reset();
      assert.deepEqual(prompts().slice(1), []);
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "steering images travel with the follow-up prompt and disclosures",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    const disclosures: Array<{ key: string }> = [];
    try {
      const { input, report, spec } = await parkedTurn(
        dir,
        "client-tools-once",
        pool,
        {
          imageInput: true,
          extraArgs: ["--image-capability", "true"],
        },
      );
      const resumed = await pool.runTurn({
        ...spec,
        messages: [...input, imageUserMessage("steering image", "aGk=")],
        onDisclosure: (disclosure) => disclosures.push(disclosure),
      });
      assert.equal(resumed.stopReason, "end_turn");
      await pool.reset();
      const contents = report().promptContents;
      assert.equal(contents.length, 2);
      assert.deepEqual(
        contents[1]?.filter((block) => block.type === "image"),
        [{ type: "image", data: "aGk=", mimeType: "image/png" }],
      );
      assert.equal(report().prompts[1], "steering image\n[image attached]");
      assert.equal(
        disclosures.some(
          (entry) => entry.key === "vibe-prompt-images-flattened",
        ),
        false,
      );
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "a provider turn honors the wall-clock ceiling from its environment overlay",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    try {
      await assert.rejects(
        pool.runTurn({
          cwd: dir,
          messages: [
            systemMessage("Stay brief."),
            userMessage("Take a long time"),
          ],
          model: "fake-one",
          permission: "deny",
          command: process.execPath,
          args: [
            FAKE_AGENT,
            "--behavior",
            "keepalive-updates",
            "--report",
            join(dir, "report.json"),
          ],
          // The overlay, not process.env, is what the turn's agent runs with.
          env: { ...process.env, [PROMPT_MAX_TIMEOUT_ENV]: "250" },
          // The inactivity window is far longer, so only the wall clock can fire.
          timeoutMs: 60_000,
          abortGraceMs: 50,
        }),
        (error: unknown) => {
          assert.match(String(error), /hard time limit of 250ms/);
          assert.match(String(error), new RegExp(PROMPT_MAX_TIMEOUT_ENV));
          return true;
        },
      );
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "an approval dialog is not judged by the prompt's inactivity deadline",
  withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    let asked = 0;
    try {
      const result = await pool.runTurn({
        cwd: dir,
        messages: [systemMessage("Stay brief."), userMessage("Do it")],
        model: "fake-one",
        permission: "ask",
        command: process.execPath,
        args: [
          FAKE_AGENT,
          "--behavior",
          "normal",
          "--report",
          join(dir, "report.json"),
        ],
        // The dialog outlives the inactivity window: waiting on a person is not
        // the agent going quiet, and the prompt's hard ceiling still bounds it.
        timeoutMs: 120,
        abortGraceMs: 50,
        confirm: async () => {
          asked += 1;
          await delay(250);
          return true;
        },
      });

      assert.equal(asked, 1, "the dialog was never opened");
      assert.equal(result.stopReason, "end_turn");
      assert.equal(result.cancelled, false);
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "a branch rewound behind the Vibe session starts cold instead of loading it",
  withTempDir(async (dir) => {
    // Vibe cannot rewind: the conversation already contains the turns the branch
    // discarded, so loading it would answer with context Pi no longer has.
    const reportPath = join(dir, "report.json");
    const records: unknown[] = [];
    const pool = new VibeSessionPool({
      onPersist: (record) => records.push(record),
    });
    const spec = {
      cwd: dir,
      model: "fake-two",
      permission: "deny" as const,
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--report",
        reportPath,
      ],
    };
    const answerTo = (text: string): AssistantMessage =>
      ({
        role: "assistant",
        content: [{ type: "text", text }],
        timestamp: Date.now(),
      }) as unknown as AssistantMessage;
    const firstInput = [
      systemMessage("Stay brief."),
      userMessage("First question"),
    ];
    try {
      const first = await pool.runTurn({
        ...spec,
        sessionId: "s1",
        messages: firstInput,
      });
      const answer = answerTo(first.text);
      first.commitSync(answer);
      const second = await pool.runTurn({
        ...spec,
        sessionId: "s1",
        messages: [...firstInput, answer, userMessage("Second question")],
      });
      second.commitSync(answerTo(second.text));
      const older = parsePersistedVibeSession(records[0]);
      const newer = parsePersistedVibeSession(records[1]);
      assert.ok(
        older && newer,
        "two completed turns persisted fewer than two records",
      );
      assert.ok(
        newer.sync.syncedInputCount > older.sync.syncedInputCount,
        "the later turn did not reach a later sync point",
      );

      await pool.reset();
      // The pool knows the later point, then is offered the earlier one: the branch
      // the user rewound to is behind the conversation, so it must not resume it.
      pool.adoptPersisted(dir, "s1", newer);
      pool.adoptPersisted(dir, "s1", older);
      const third = await pool.runTurn({
        ...spec,
        sessionId: "s1",
        messages: [
          ...firstInput,
          answer,
          userMessage("Second question, retried"),
        ],
      });
      assert.equal(
        third.reusedSession,
        false,
        "the rewound branch reused a conversation",
      );
      assert.notEqual(pool.getLastDecision(dir, "s1")?.reason, "restored");
      await pool.reset();
      const report = JSON.parse(readFileSync(reportPath, "utf8")) as FakeReport;
      assert.equal(
        report.loadSession,
        null,
        "the rewound branch loaded a conversation ahead of it",
      );
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "prewarm drops a resume point it cannot restore and frees its claim",
  withTempDir(async (dir) => {
    // A live worker holds the key, so the snapshot can never be consulted again;
    // keeping it would freeze its process-wide claim on a conversation this
    // process will never load.
    const pool = new VibeSessionPool({ idleReapMs: 60 });
    const spec = {
      cwd: dir,
      model: "fake-two",
      permission: "deny" as const,
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--report",
        join(dir, "report.json"),
      ],
    };
    const firstInput = [
      systemMessage("Stay brief."),
      userMessage("First question"),
    ];
    let live: string | undefined;
    try {
      const first = await pool.runTurn({
        ...spec,
        sessionId: "s1",
        messages: firstInput,
      });
      live = pool.getStatus(dir, "s1")?.sessionId;
      assert.ok(live, "the turn left no warm session");
      first.commitSync({
        role: "assistant",
        content: [{ type: "text", text: first.text }],
        timestamp: Date.now(),
      } as unknown as AssistantMessage);
      await waitFor(
        () => pool.getStatus(dir, "s1") === undefined,
        "worker to be idle-reaped",
      );
      assert.ok(
        sessionClaimFiles(live).length > 0,
        "the suspended conversation lost its claim",
      );

      // A settled tool set the snapshot was not taken with: it can never match.
      await pool.prewarm({
        ...spec,
        sessionId: "s1",
        messages: [],
        capabilities: { fs: { writeTextFile: true } },
      });
      assert.ok(pool.getStatus(dir, "s1"), "prewarm opened no worker");
      assert.deepEqual(
        sessionClaimFiles(live),
        [],
        "a resume point that can never be used kept its claim",
      );
      // Another process is free to resume what this one will never load.
      const seen = await claimOutside(live);
      assert.equal(
        seen.ok,
        true,
        "a dropped resume point still blocked another process",
      );
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "an idle reap frees the claim of a conversation it cannot resume",
  withTempDir(async (dir) => {
    // A worker reaped before any completed turn leaves no resume point, so nothing
    // here can ever load that conversation again; its claim must not outlive it.
    const pool = new VibeSessionPool({ idleReapMs: 120 });
    const spec = {
      cwd: dir,
      model: "fake-two",
      permission: "deny" as const,
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--report",
        join(dir, "report.json"),
      ],
    };
    try {
      await pool.runTurn({
        ...spec,
        sessionId: "s1",
        messages: [systemMessage("Stay brief."), userMessage("First question")],
      });
      const running = pool.getStatus(dir, "s1")?.sessionId;
      assert.ok(running, "the turn left no warm session");
      assert.ok(
        sessionClaimFiles(running).length > 0,
        "the running conversation was not claimed",
      );

      // The worker leaves the pool at once, but its claim is released after the
      // agent has finished closing, so this waits for the release itself.
      await waitFor(
        () => sessionClaimFiles(running).length === 0,
        "the reap to free the claim of a conversation with no completed turn",
      );
      assert.equal(
        (await claimOutside(running)).ok,
        true,
        "a reaped conversation stayed claimed",
      );
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "forgetting a resume point stops a prewarm from loading it",
  withTempDir(async (dir) => {
    // The extension calls this when the branch sits behind the conversation, which
    // is exactly when a prewarm would otherwise load the discarded turns before the
    // next turn could refuse them.
    const reportPath = join(dir, "report.json");
    const records: unknown[] = [];
    const pool = new VibeSessionPool({
      onPersist: (record) => records.push(record),
    });
    const spec = {
      cwd: dir,
      model: "fake-two",
      permission: "deny" as const,
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--report",
        reportPath,
      ],
    };
    try {
      const firstInput = [
        systemMessage("Stay brief."),
        userMessage("First question"),
      ];
      const first = await pool.runTurn({
        ...spec,
        sessionId: "s1",
        messages: firstInput,
      });
      first.commitSync({
        role: "assistant",
        content: [{ type: "text", text: first.text }],
        timestamp: Date.now(),
      } as unknown as AssistantMessage);
      const persisted = parsePersistedVibeSession(records[0]);
      assert.ok(persisted, "the turn persisted no resumable session");
      await pool.reset();

      pool.adoptPersisted(dir, "s1", persisted);
      pool.forgetResumable(dir, "s1");
      await pool.prewarm({ ...spec, sessionId: "s1", messages: [] });
      assert.ok(pool.getStatus(dir, "s1"), "prewarm opened no worker");
      await pool.reset();
      const report = JSON.parse(readFileSync(reportPath, "utf8")) as FakeReport;
      assert.equal(
        report.loadSession,
        null,
        "a forgotten resume point was loaded anyway",
      );
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "a cold start names an owning process only while it is still running",
  withTempDir(async (dir) => {
    // The refusal is remembered and quoted on a later turn, so a pid that has since
    // exited must not be reported as a live owner.
    const pool = new VibeSessionPool();
    const spec = {
      cwd: dir,
      model: "fake-two",
      permission: "deny" as const,
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--report",
        join(dir, "report.json"),
      ],
    };
    const id = `held-${process.pid}-${Date.now()}`;
    const holder = await holdClaimOutside(id);
    const persisted = {
      version: 1 as const,
      sessionId: id,
      cwd: dir,
      bridgeKey: "",
      launchKey: "a".repeat(64),
      sync: {
        systemPromptFingerprint: "b".repeat(64),
        syncedInputCount: 1,
        syncedInputFingerprint: "c".repeat(64),
        syncedAssistantFingerprint: "d".repeat(64),
      },
    };
    try {
      pool.adoptPersisted(dir, "s1", persisted);
      await holder.stop();

      await pool.runTurn({
        ...spec,
        sessionId: "s1",
        messages: [systemMessage("Stay brief."), userMessage("First question")],
      });
      const detail = pool.getLastDecision(dir, "s1")?.detail ?? "";
      assert.doesNotMatch(
        detail,
        /owned by another live Pi process/,
        "the decision named an owner that had already exited",
      );
    } finally {
      await pool.reset();
      await holder.stop();
      // The holder exits without releasing, so its claim outlives the test.
      rmSync(sessionLockDir(id), { recursive: true, force: true });
    }
  }),
);

test(
  "a cold start names an owner on another machine without a pid",
  {
    skip: existsSync("/etc/machine-id")
      ? false
      : "needs /etc/machine-id to recognise a remote claim",
  },
  withTempDir(async (dir) => {
    // A home shared over the network carries claims from hosts whose process
    // tables this one cannot inspect: the pid means nothing here, so quoting one
    // would send the user looking for a process that never existed locally.
    const pool = new VibeSessionPool();
    const spec = {
      cwd: dir,
      model: "fake-two",
      permission: "deny" as const,
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--behavior",
        "provider-multi",
        "--report",
        join(dir, "report.json"),
      ],
    };
    const id = `remote-${process.pid}-${Date.now()}`;
    const claimDir = sessionLockDir(id);
    mkdirSync(claimDir, { recursive: true });
    writeFileSync(
      join(claimDir, `999999-1-another.claim`),
      JSON.stringify({
        pid: 999999,
        boot: "another-boot",
        start: "1",
        machine: "another-machine",
      }),
    );
    const persisted = {
      version: 1 as const,
      sessionId: id,
      cwd: dir,
      bridgeKey: "",
      launchKey: "a".repeat(64),
      sync: {
        systemPromptFingerprint: "b".repeat(64),
        syncedInputCount: 1,
        syncedInputFingerprint: "c".repeat(64),
        syncedAssistantFingerprint: "d".repeat(64),
      },
    };
    try {
      pool.adoptPersisted(dir, "s1", persisted);
      await pool.runTurn({
        ...spec,
        sessionId: "s1",
        messages: [systemMessage("Stay brief."), userMessage("First question")],
      });
      const detail = pool.getLastDecision(dir, "s1")?.detail ?? "";
      assert.match(
        detail,
        /on another machine/,
        `the refusal did not name the remote owner: ${detail}`,
      );
      assert.doesNotMatch(
        detail,
        /pid \d+/,
        `the refusal quoted a pid that is meaningless here: ${detail}`,
      );
    } finally {
      await pool.reset();
      rmSync(claimDir, { recursive: true, force: true });
    }
  }),
);
