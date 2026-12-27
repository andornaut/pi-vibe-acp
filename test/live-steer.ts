/**
 * Live steering consistency checks against the real `vibe-acp`.
 *
 *   PI_VIBE_LIVE_AGENT=/path/to/vibe-acp node --import ./test/resolve-hook.mjs test/live-steer.ts
 *
 * This spends model turns and is intentionally excluded from `npm test`.
 * Set PI_VIBE_LIVE_MODEL to choose a model and PI_VIBE_LIVE_KEEP=1 to retain
 * the temporary ACP logs. The native-action probe uses a bounded shell wait and
 * writes only inside its temporary directory.
 */
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  AssistantMessage,
  AssistantMessageEvent,
  Message,
  TranscriptContext,
} from "@earendil-works/pi-ai";

import { createVibeProvider } from "../extensions/lib/provider.js";
import {
  discoverVibeModels,
  type VibeModel,
} from "../extensions/lib/provider-models.js";
import {
  type VibeProviderTurnOptions,
  type VibeProviderTurnResult,
  VibeSessionPool,
} from "../extensions/lib/provider-session.js";

const AGENT_BIN = process.env.PI_VIBE_LIVE_AGENT?.trim() || "vibe-acp";
const TURN_TIMEOUT_MS = 90_000;
const SESSION_ID = "live-steer";
const CANONICAL = "CANONICAL_OK";
const FAST_HINT = /medium|flash|small|mini|nano/i;

type WireRecord = {
  kind: string;
  direction?: string;
  method?: string;
  sessionId?: string;
  prompt?: string;
  update?: string;
  stopReason?: string;
  childPid?: number;
  code?: number | null;
  signal?: string | null;
  t: number;
};

type Proxy = {
  bin: string;
  records(): WireRecord[];
};

function proxySource(log: string, target: string): string {
  return `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";

const log = ${JSON.stringify(log)};
const target = ${JSON.stringify(target)};
const record = (value) =>
  appendFileSync(log, JSON.stringify({ t: Date.now(), ...value }) + "\\n");
record({ kind: "spawn", pid: process.pid });
const child = spawn(target, process.argv.slice(2), {
  stdio: ["pipe", "pipe", "inherit"],
});
record({ kind: "child", pid: process.pid, childPid: child.pid });
const requests = new Map();
const requestSessions = new Map();
let inputTail = "";
let outputTail = "";
const promptText = (prompt) => {
  if (typeof prompt === "string") return prompt;
  if (!Array.isArray(prompt)) return "";
  return prompt.map((block) => block?.type === "text" ? block.text : "").join("\\n");
};
const inspect = (direction, line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const base = { kind: "frame", direction };
  const params = message.params ?? {};
  if (message.method) {
    base.method = message.method;
    if (typeof params.sessionId === "string") base.sessionId = params.sessionId;
    if (message.id !== undefined) {
      requests.set(message.id, message.method);
      if (typeof params.sessionId === "string") {
        requestSessions.set(message.id, params.sessionId);
      }
    }
    if (message.method === "session/prompt") {
      base.prompt = promptText(params.prompt);
    }
    if (message.method === "session/update") {
      base.update = params.update?.sessionUpdate;
    }
  } else if (message.id !== undefined) {
    const requestMethod = requests.get(message.id);
    base.method = requestMethod ? requestMethod + "/result" : "response";
    base.sessionId = requestSessions.get(message.id);
    const result = message.result ?? {};
    if (typeof result.sessionId === "string") base.sessionId = result.sessionId;
    if (typeof result.stopReason === "string") base.stopReason = result.stopReason;
  }
  record(base);
};
const drain = (tail, chunk, direction) => {
  let rest = tail + chunk.toString("utf8");
  for (;;) {
    const offset = rest.indexOf("\\n");
    if (offset === -1) return rest;
    inspect(direction, rest.slice(0, offset));
    rest = rest.slice(offset + 1);
  }
};
process.stdin.on("data", (chunk) => {
  inputTail = drain(inputTail, chunk, "client");
  child.stdin.write(chunk);
});
process.stdin.on("end", () => child.stdin.end());
child.stdout.on("data", (data) => {
  outputTail = drain(outputTail, data, "agent");
  process.stdout.write(data);
});
child.on("exit", (code, signal) => {
  record({ kind: "exit", pid: process.pid, childPid: child.pid, code, signal });
  process.exit(code ?? 0);
});
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => child.kill(signal));
}
`;
}

function readRecords(path: string): WireRecord[] {
  if (!existsSync(path)) {
    return [];
  }
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as WireRecord);
}

function makeProxy(dir: string, tag: string): Proxy {
  const log = join(dir, `proxy-${tag}.jsonl`);
  const bin = join(dir, `proxy-${tag}.mjs`);
  writeFileSync(bin, proxySource(log, AGENT_BIN), { mode: 0o755 });
  chmodSync(bin, 0o755);
  return { bin, records: () => readRecords(log) };
}

async function waitFor(
  check: () => boolean,
  label: string,
  timeoutMs = 60_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}`);
    }
    // eslint-disable-next-line no-await-in-loop -- Polling waits between checks.
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
  }
}

function userMessage(text: string): Message {
  return { role: "user", content: text, timestamp: Date.now() };
}

function transcript(messages: readonly Message[]): TranscriptContext {
  return { messages: [...messages] } as TranscriptContext;
}

async function collect(
  stream: AsyncIterable<AssistantMessageEvent>,
): Promise<AssistantMessageEvent[]> {
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) {
    events.push(event);
  }
  return events;
}

function finish(events: AssistantMessageEvent[]): AssistantMessage {
  const last = events.at(-1);
  assert.equal(
    last?.type,
    "done",
    `turn ended with ${last?.type ?? "no event"}`,
  );
  return (last as Extract<AssistantMessageEvent, { type: "done" }>).message;
}

function textOf(message: AssistantMessage): string {
  return message.content
    .filter(
      (block): block is { type: "text"; text: string } => block.type === "text",
    )
    .map((block) => block.text)
    .join("");
}

function occurrences(text: string | undefined, needle: string): number {
  return text === undefined ? 0 : text.split(needle).length - 1;
}

function methodCount(
  records: WireRecord[],
  method: string,
  sessionId?: string,
): number {
  return records.filter(
    (record) =>
      record.method === method &&
      (sessionId === undefined || record.sessionId === sessionId),
  ).length;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function checkNativeAction(
  model: VibeModel,
  root: string,
): Promise<Record<string, unknown>> {
  const dir = join(root, "native");
  mkdirSync(dir, { recursive: true });
  const proxy = makeProxy(dir, "native");
  const marker = join(dir, "marker");
  const release = join(dir, "release");
  const pool = new VibeSessionPool({ idleReapMs: 0 });
  const command =
    `i=0; while [ ! -f ${shellQuote(release)} ] && [ "$i" -lt 200 ]; do ` +
    `sleep 0.05; i=$((i+1)); done; ` +
    `if [ -f ${shellQuote(release)} ]; then printf '%s' native-ok > ${shellQuote(marker)}; fi`;
  let observation:
    | { markerAtNotification: boolean; releaseAtNotification: boolean }
    | undefined;
  let result: VibeProviderTurnResult | undefined;
  let beforeReset: WireRecord[] | undefined;
  const options: VibeProviderTurnOptions = {
    cwd: dir,
    sessionId: SESSION_ID,
    messages: [
      userMessage(
        `Run this exact shell command once with the shell tool, then stop. Do not use any other tool: \`${command}\``,
      ),
    ],
    systemPrompt: "Work only in the given temporary directory.",
    model: model.id,
    permission: "approve",
    command: proxy.bin,
    env: {
      ...process.env,
      VIBE_ACP_BIN: proxy.bin,
      PI_VIBE_ACP_CLIENT_TOOLS: "0",
    },
    timeoutMs: TURN_TIMEOUT_MS,
    onToolActivity: () => {
      if (observation) {
        return;
      }
      observation = {
        markerAtNotification: existsSync(marker),
        releaseAtNotification: existsSync(release),
      };
      // The update has reached the pool, so actionObserved is already set.
      pool.notifySteerRequested(dir, SESSION_ID);
      writeFileSync(release, "");
    },
  };
  try {
    result = await pool.runTurn(options);
    beforeReset = proxy.records();
  } finally {
    writeFileSync(release, "");
    await pool.reset();
  }
  assert.ok(result);
  assert.ok(beforeReset);
  assert.ok(
    observation,
    "the native action produced no client tool notification",
  );
  assert.equal(
    observation.markerAtNotification,
    false,
    "the marker existed before the tool notification",
  );
  assert.equal(observation.releaseAtNotification, false);
  assert.equal(readFileSync(marker, "utf8"), "native-ok");
  assert.equal(
    result.steerCancelled,
    undefined,
    "a native action was steer-cancelled",
  );
  assert.equal(result.cancelled, false);
  assert.equal(methodCount(beforeReset, "session/cancel"), 0);
  const toolUpdates = beforeReset.filter(
    (record) =>
      record.update === "tool_call" || record.update === "tool_call_update",
  ).length;
  assert.ok(toolUpdates > 0, "the proxy saw no native tool update");
  return {
    markerAtNotification: observation.markerAtNotification,
    releaseAtNotification: observation.releaseAtNotification,
    markerAfter: readFileSync(marker, "utf8"),
    toolUpdates,
    cancelCountBeforeReset: methodCount(beforeReset, "session/cancel"),
    steerCancelled: result.steerCancelled === true,
    stopReason: result.stopReason,
  };
}

async function checkSteerAndReprompt(
  model: VibeModel,
  root: string,
): Promise<Record<string, unknown>> {
  const dir = join(root, "steer");
  mkdirSync(dir, { recursive: true });
  const proxy = makeProxy(dir, "steer");
  const pool = new VibeSessionPool({ idleReapMs: 0 });
  const provider = createVibeProvider({
    pool,
    getCwd: () => dir,
    getSessionId: () => SESSION_ID,
    getSettings: () => ({
      bridge: false,
      bridgeOnly: false,
      permission: "deny",
    }),
    ui: { hasUI: () => false, setStatus: () => undefined },
  });
  provider.setEnv({
    ...process.env,
    VIBE_ACP_BIN: proxy.bin,
    PI_VIBE_ACP_BRIDGE: "0",
    PI_VIBE_ACP_CLIENT_TOOLS: "0",
  });
  const firstMessages = [
    userMessage(
      "Explain why the sky appears blue in at least 400 words. Do not use any tools.",
    ),
  ];
  let firstEvents: AssistantMessageEvent[] | undefined;
  let secondEvents: AssistantMessageEvent[] | undefined;
  let firstSession: string | undefined;
  let secondSession: string | undefined;
  try {
    const firstRunning = collect(
      provider.streamSimple!(model, transcript(firstMessages), {
        signal: AbortSignal.timeout(TURN_TIMEOUT_MS),
      }),
    );
    await waitFor(
      () =>
        proxy
          .records()
          .some(
            (record) =>
              record.direction === "client" &&
              record.method === "session/prompt",
          ),
      "the first real prompt to be dispatched",
    );
    pool.notifySteerRequested(dir, SESSION_ID);
    pool.notifySteerRequested(dir, SESSION_ID);
    firstEvents = await firstRunning;
    const first = finish(firstEvents);
    assert.equal(first.stopReason, "stop");
    assert.equal(firstEvents.at(-1)?.type, "done");
    assert.equal(
      first.content.some((block) => block.type === "toolCall"),
      false,
    );
    assert.equal(
      first.content.some(
        (block) =>
          block.type === "text" &&
          block.text.includes("(Vibe returned no text)"),
      ),
      false,
    );
    assert.equal(pool.getStatus(dir, SESSION_ID), undefined);
    const firstPrompt = proxy
      .records()
      .find(
        (record) =>
          record.direction === "client" && record.method === "session/prompt",
      );
    firstSession = firstPrompt?.sessionId;
    assert.ok(firstSession);

    const secondRunning = collect(
      provider.streamSimple!(
        model,
        transcript([
          ...firstMessages,
          first,
          userMessage(`Reply with exactly: ${CANONICAL}`),
        ]),
        {
          signal: AbortSignal.timeout(TURN_TIMEOUT_MS),
        },
      ),
    );
    secondEvents = await secondRunning;
    const second = finish(secondEvents);
    assert.equal(second.stopReason, "stop");
    assert.equal(textOf(second).trim(), CANONICAL);
    const prompts = proxy
      .records()
      .filter(
        (record) =>
          record.direction === "client" && record.method === "session/prompt",
      );
    assert.equal(prompts.length, 2);
    const secondPrompt = prompts.at(-1);
    secondSession = secondPrompt?.sessionId;
    assert.ok(secondSession);
    assert.notEqual(secondSession, firstSession);
    assert.equal(occurrences(firstPrompt?.prompt, CANONICAL), 0);
    assert.equal(occurrences(secondPrompt?.prompt, CANONICAL), 1);
    assert.equal(pool.getStatus(dir, SESSION_ID)?.sessionId, secondSession);
  } finally {
    await pool.reset();
  }
  const records = proxy.records();
  assert.ok(firstEvents);
  assert.ok(secondEvents);
  assert.ok(firstSession);
  assert.ok(secondSession);
  assert.equal(methodCount(records, "session/cancel", firstSession), 1);
  assert.equal(methodCount(records, "session/cancel", secondSession), 0);
  assert.ok(methodCount(records, "session/close", firstSession) >= 1);
  assert.ok(methodCount(records, "session/close", secondSession) >= 1);
  await waitFor(
    () => records.filter((record) => record.kind === "exit").length >= 2,
    "both real agent processes to exit",
    10_000,
  );
  const first = finish(firstEvents);
  const second = finish(secondEvents);
  return {
    firstStopReason: first.stopReason,
    firstTextLength: textOf(first).length,
    firstSession,
    secondSession,
    secondText: textOf(second).trim(),
    cancelCountFirst: methodCount(records, "session/cancel", firstSession),
    cancelCountSecond: methodCount(records, "session/cancel", secondSession),
    closeCountFirst: methodCount(records, "session/close", firstSession),
    closeCountSecond: methodCount(records, "session/close", secondSession),
    promptCount: records.filter(
      (record) =>
        record.direction === "client" && record.method === "session/prompt",
    ).length,
    canonicalCountFirst: occurrences(
      records.find(
        (record) =>
          record.direction === "client" &&
          record.method === "session/prompt" &&
          record.sessionId === firstSession,
      )?.prompt,
      CANONICAL,
    ),
    canonicalCountSecond: occurrences(
      records.find(
        (record) =>
          record.direction === "client" &&
          record.method === "session/prompt" &&
          record.sessionId === secondSession,
      )?.prompt,
      CANONICAL,
    ),
    proxyExits: records.filter((record) => record.kind === "exit").length,
  };
}

const root = await mkdtemp(join(tmpdir(), "pi-vibe-live-steer-"));
let succeeded = false;
try {
  const discoveryDir = join(root, "discovery");
  mkdirSync(discoveryDir, { recursive: true });
  const models = await discoverVibeModels({
    cwd: discoveryDir,
    command: AGENT_BIN,
    env: process.env,
    fresh: true,
  });
  const wanted = process.env.PI_VIBE_LIVE_MODEL?.trim();
  const model = wanted
    ? models.find((candidate) => candidate.id === wanted)
    : (models.find((candidate) =>
        FAST_HINT.test(`${candidate.id} ${candidate.name}`),
      ) ?? models[0]);
  assert.ok(model, "the real agent advertised no usable model");
  const native = await checkNativeAction(model, root);
  const steer = await checkSteerAndReprompt(model, root);
  succeeded = true;
  process.stdout.write(
    `${JSON.stringify({ ok: true, agent: AGENT_BIN, model: model.id, native, steer }, null, 2)}\n`,
  );
} finally {
  if (succeeded && process.env.PI_VIBE_LIVE_KEEP !== "1") {
    await rm(root, { recursive: true, force: true });
  } else {
    process.stderr.write(`live evidence retained at ${root}\n`);
  }
}
