import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { AssistantMessage, Message } from "@earendil-works/pi-ai";

import { AcpClient } from "../extensions/lib/acp-client.js";
import {
  type VibeProviderTurnOptions,
  VibeSessionPool,
} from "../extensions/lib/provider-session.js";
import { FAKE_AGENT, waitFor } from "./helpers.js";

const SESSION_ID = "pi-steer";

type Report = {
  prompts: string[];
  cancelReceived: boolean;
  cancelCount: number;
  overlaps: number;
  newSessionIds: string[];
  closedSessionIds: string[];
};

function withTempDir(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-vibe-steer-test-"));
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

function assistantReply(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    timestamp: Date.now(),
  } as unknown as AssistantMessage;
}

function pendingSpec(
  dir: string,
  gate: string,
  reportPath: string,
  extraArgs: string[] = [],
): VibeProviderTurnOptions {
  return {
    cwd: dir,
    sessionId: SESSION_ID,
    messages: [],
    model: "fake-one",
    permission: "deny",
    command: process.execPath,
    args: [
      FAKE_AGENT,
      "--behavior",
      "provider-steering-pending",
      "--prompt-gate",
      gate,
      "--report",
      reportPath,
      ...extraArgs,
    ],
    timeoutMs: 5_000,
  };
}

function readReport(path: string): Report {
  return JSON.parse(readFileSync(path, "utf8")) as Report;
}

async function runIdenticalSteerCycle(dir: string, suffix: string) {
  const gate = join(dir, `gate-${suffix}`);
  const reportPath = join(dir, `report-${suffix}.json`);
  const records: unknown[] = [];
  const pool = new VibeSessionPool({
    onPersist: (record) => records.push(record),
  });
  const spec = pendingSpec(dir, gate, reportPath);
  const opening = [systemMessage("Stay brief."), userMessage("start")];
  try {
    const pending = pool.runTurn({ ...spec, messages: opening });
    await waitFor(
      () => existsSync(`${gate}.received`),
      `the ${suffix} prompt to pend`,
    );
    pool.notifySteerRequested(dir, "another-session");
    pool.notifySteerRequested(dir, SESSION_ID);
    pool.notifySteerRequested(dir, SESSION_ID);
    const interrupted = await pending;
    assert.equal(interrupted.steerCancelled, true);
    assert.equal(interrupted.cancelled, false);
    assert.equal(interrupted.stopReason, "end_turn");
    assert.equal(interrupted.usageDelta?.totalTokens, 13);
    interrupted.commitSync(assistantReply(""));
    assert.equal(records.length, 0, "the interrupted turn committed sync");
    assert.equal(pool.getStatus(dir, SESSION_ID), undefined);

    const firstReport = readReport(reportPath);
    assert.equal(firstReport.cancelReceived, true);
    assert.equal(
      firstReport.cancelCount,
      1,
      "repeated notification sent twice",
    );
    assert.equal(firstReport.overlaps, 0);
    assert.equal(firstReport.prompts.length, 1);
    assert.ok(!firstReport.prompts[0]!.includes("steer while busy"));
    assert.equal(firstReport.newSessionIds.length, 1);
    assert.ok(
      firstReport.closedSessionIds.includes(firstReport.newSessionIds[0]!),
    );

    writeFileSync(gate, "");
    const canonical = await pool.runTurn({
      ...spec,
      messages: [
        ...opening,
        assistantReply(interrupted.text),
        userMessage("steer while busy"),
      ],
    });
    assert.equal(canonical.steerCancelled, undefined);
    assert.equal(canonical.stopReason, "end_turn");
    canonical.commitSync(assistantReply(canonical.text));
    assert.equal(records.length, 1, "the canonical turn did not commit sync");
  } finally {
    writeFileSync(gate, "");
    await pool.reset();
  }
  const secondReport = readReport(reportPath);
  assert.equal(secondReport.overlaps, 0);
  assert.equal(secondReport.prompts.length, 1);
  assert.doesNotMatch(secondReport.prompts[0]!, /\nAssistant:\n/);
  assert.equal(
    secondReport.prompts[0]!.split("steer while busy").length - 1,
    1,
    "the canonical message was not delivered exactly once",
  );
}

test(
  "notifySteerRequested preserves usage and sync across repeated identical input",
  withTempDir(async (dir) => {
    await runIdenticalSteerCycle(dir, "first");
    await runIdenticalSteerCycle(dir, "second");
  }),
);

test(
  "a pre-tool steer preserves partial text and thinking without a sync commit",
  withTempDir(async (dir) => {
    const gate = join(dir, "gate");
    const reportPath = join(dir, "report.json");
    const records: unknown[] = [];
    const pool = new VibeSessionPool({
      onPersist: (record) => records.push(record),
    });
    const spec = pendingSpec(dir, gate, reportPath, [
      "--steer-partial",
      "true",
    ]);
    try {
      const pending = pool.runTurn({
        ...spec,
        messages: [userMessage("start")],
      });
      await waitFor(() => existsSync(`${gate}.received`), "the prompt to pend");
      pool.notifySteerRequested(dir, SESSION_ID);
      const result = await pending;
      assert.equal(result.steerCancelled, true);
      assert.equal(result.text, "partial text");
      assert.equal(result.thinking, "partial thought");
      result.commitSync(assistantReply(result.text));
      assert.equal(records.length, 0);
    } finally {
      writeFileSync(gate, "");
      await pool.reset();
    }
    assert.equal(readReport(reportPath).cancelCount, 1);
  }),
);

test(
  "an explicit caller abort wins over a steer notification",
  withTempDir(async (dir) => {
    const gate = join(dir, "gate");
    const reportPath = join(dir, "report.json");
    const pool = new VibeSessionPool();
    const abort = new AbortController();
    const spec = pendingSpec(dir, gate, reportPath);
    try {
      const pending = pool.runTurn({
        ...spec,
        messages: [userMessage("start")],
        signal: abort.signal,
      });
      await waitFor(() => existsSync(`${gate}.received`), "the prompt to pend");
      pool.notifySteerRequested(dir, SESSION_ID);
      abort.abort();
      const result = await pending;
      assert.equal(result.cancelled, true);
      assert.equal(result.steerCancelled, undefined);
      assert.equal(result.stopReason, "cancelled");
      assert.equal(pool.getStatus(dir, SESSION_ID), undefined);
    } finally {
      writeFileSync(gate, "");
      await pool.reset();
    }
    const report = readReport(reportPath);
    assert.equal(report.cancelReceived, true);
    assert.equal(report.cancelCount, 1);
  }),
);

test(
  "notifySteerRequested refuses a prompt while permission is pending",
  withTempDir(async (dir) => {
    const gate = join(dir, "gate");
    const reportPath = join(dir, "report.json");
    const pool = new VibeSessionPool();
    let startConfirm!: () => void;
    const confirmStarted = new Promise<void>((resolve) => {
      startConfirm = resolve;
    });
    let answerConfirm!: (approved: boolean) => void;
    const confirmation = new Promise<boolean>((resolve) => {
      answerConfirm = resolve;
    });
    const spec = {
      ...pendingSpec(dir, gate, reportPath, ["--steer-permission", "true"]),
      permission: "ask" as const,
      confirm: () => {
        startConfirm();
        return confirmation;
      },
    };
    try {
      const pending = pool.runTurn({
        ...spec,
        messages: [userMessage("start")],
      });
      await confirmStarted;
      pool.notifySteerRequested(dir, SESSION_ID);
      answerConfirm(false);
      const result = await pending;
      assert.equal(result.steerCancelled, undefined);
      assert.equal(result.cancelled, false);
    } finally {
      writeFileSync(gate, "");
      await pool.reset();
    }
    const report = readReport(reportPath);
    assert.equal(report.cancelReceived, false);
    assert.equal(report.cancelCount, 0);
  }),
);

test(
  "notifySteerRequested refuses a prompt with native tool activity",
  withTempDir(async (dir) => {
    const gate = join(dir, "gate");
    const reportPath = join(dir, "report.json");
    const pool = new VibeSessionPool();
    let toolActivityObserved = false;
    const spec = {
      ...pendingSpec(dir, gate, reportPath, ["--steer-tool-activity", "true"]),
      onToolActivity: () => {
        toolActivityObserved = true;
      },
    };
    try {
      const pending = pool.runTurn({
        ...spec,
        messages: [userMessage("start")],
      });
      // The gate file can be observed before the client processes the update.
      // Wait for the pool callback so this tests refusal after action evidence.
      await waitFor(
        () => toolActivityObserved && existsSync(`${gate}.received`),
        "the native tool update to reach the pool",
      );
      pool.notifySteerRequested(dir, SESSION_ID);
      writeFileSync(gate, "");
      const result = await pending;
      assert.equal(result.steerCancelled, undefined);
      assert.equal(result.cancelled, false);
      assert.equal(result.stopReason, "end_turn");
    } finally {
      writeFileSync(gate, "");
      await pool.reset();
    }
    const report = readReport(reportPath);
    assert.equal(report.cancelReceived, false);
    assert.equal(report.cancelCount, 0);
    assert.equal(report.prompts.length, 1);
  }),
);

test("a parked call wins over a notification before the boundary resumes", async (t) => {
  await withTempDir(async (dir) => {
    const reportPath = join(dir, "report.json");
    const pool = new VibeSessionPool();
    type ClientToolRequestHandler = (
      this: AcpClient,
      id: string | number,
      method: string,
      params: unknown,
    ) => Promise<void>;
    const prototype = AcpClient.prototype as unknown as {
      onClientToolRequest: ClientToolRequestHandler;
    };
    const original = prototype.onClientToolRequest;
    t.mock.method(
      prototype,
      "onClientToolRequest",
      async function (
        this: AcpClient,
        id: string | number,
        method: string,
        params: unknown,
      ) {
        const result = original.call(this, id, method, params);
        // The real handler has queued the park, but awaitBoundary has not resumed.
        pool.notifySteerRequested(dir, SESSION_ID);
        return result;
      },
    );
    const spec: VibeProviderTurnOptions = {
      cwd: dir,
      sessionId: SESSION_ID,
      messages: [userMessage("do it")],
      model: "fake-one",
      permission: "approve",
      capabilities: { fs: { writeTextFile: true } },
      command: process.execPath,
      args: [
        FAKE_AGENT,
        "--behavior",
        "client-tools-once",
        "--report",
        reportPath,
      ],
      timeoutMs: 5_000,
    };
    try {
      const result = await pool.runTurn(spec);
      assert.equal(result.stopReason, "tool_use");
      assert.equal(result.steerCancelled, undefined);
      assert.ok(result.parks && result.parks.length > 0);
      assert.equal(
        existsSync(`${reportPath}.cancel-count`),
        false,
        "the notification cancelled the parked prompt before teardown",
      );
    } finally {
      await pool.reset();
    }
  })();
});

test("a notification after ACP settlement cannot steer a completed prompt", async (t) => {
  await withTempDir(async (dir) => {
    const gate = join(dir, "gate");
    const reportPath = join(dir, "report.json");
    const pool = new VibeSessionPool();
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
          // AcpClient has settled the request, but the pool has not resumed.
          pool.notifySteerRequested(dir, SESSION_ID);
          return value;
        });
      },
    );
    const spec = pendingSpec(dir, gate, reportPath);
    try {
      const pending = pool.runTurn({
        ...spec,
        messages: [userMessage("start")],
      });
      await waitFor(() => existsSync(`${gate}.received`), "the prompt to pend");
      writeFileSync(gate, "");
      const result = await pending;
      assert.equal(result.steerCancelled, undefined);
      assert.equal(result.cancelled, false);
      assert.equal(result.stopReason, "end_turn");
      assert.equal(result.text, "first");
      assert.equal(
        pool.getStatus(dir, SESSION_ID)?.sessionId,
        result.sessionId,
      );
    } finally {
      writeFileSync(gate, "");
      await pool.reset();
    }
    const report = readReport(reportPath);
    assert.equal(report.cancelReceived, false);
    assert.equal(report.cancelCount, 0);
  })();
});

test("a notification after spontaneous ACP cancellation preserves the retryable origin", async (t) => {
  await withTempDir(async (dir) => {
    const gate = join(dir, "gate");
    const reportPath = join(dir, "report.json");
    const pool = new VibeSessionPool();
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
          pool.notifySteerRequested(dir, SESSION_ID);
          return value;
        });
      },
    );
    const spec = {
      ...pendingSpec(dir, gate, reportPath),
      args: [
        FAKE_AGENT,
        "--behavior",
        "cancel-unrequested",
        "--report",
        reportPath,
      ],
    };
    try {
      const pending = pool.runTurn({
        ...spec,
        messages: [userMessage("start")],
      });
      await assert.rejects(pending, /cancelled without a request from Pi/);
      assert.equal(pool.getStatus(dir, SESSION_ID), undefined);
    } finally {
      writeFileSync(gate, "");
      await pool.reset();
    }
    const report = readReport(reportPath);
    assert.equal(report.cancelReceived, false);
    assert.equal(report.cancelCount, 0);
  })();
});
