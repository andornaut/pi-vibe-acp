import "./vibe-home.js";

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { AssistantMessage, Message } from "@earendil-works/pi-ai";

import {
  buildAccountScope,
  describeScope,
  formatAccountStatusLines,
  isSignedOut,
  openUrlInBrowser,
  runVibeLogin,
  scopeFingerprint,
  scopesConflict,
  signedOutMessage,
  type VibeAttestation,
} from "../extensions/lib/account.js";
import {
  parsePersistedVibeSession,
  type PersistedVibeSessionRecord,
  VibeSessionPool,
} from "../extensions/lib/provider-session.js";
import { readVibeDoctor } from "../extensions/lib/vibe.js";
import { FAKE_AGENT } from "./helpers.js";

function withTempDir(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-vibe-account-test-"));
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

test("scopeFingerprint and scopesConflict detect account/workspace changes and ignore unverified", () => {
  const scopeA = buildAccountScope(
    { authenticated: true, customDomain: null },
    {
      id: "user-1",
      email: "alice@example.com",
      workspace: { id: "ws-1", name: "Acme" },
      organization: { id: "org-1", name: "Acme Corp" },
    },
  );
  const scopeB = buildAccountScope(
    { authenticated: true, customDomain: null },
    {
      id: "user-1",
      email: "alice@example.com",
      workspace: { id: "ws-2", name: "Personal" },
      organization: { id: "org-1", name: "Acme Corp" },
    },
  );

  const keyA = scopeFingerprint(scopeA);
  const keyB = scopeFingerprint(scopeB);
  assert.ok(keyA);
  assert.ok(keyB);
  assert.equal(scopesConflict(keyA, keyA), false);
  assert.equal(scopesConflict(keyA, keyB), true);
  assert.equal(scopesConflict(keyA, undefined), false);
  assert.equal(scopesConflict(undefined, keyB), false);
  assert.match(describeScope(scopeA), /alice@example.com.*Acme.*Acme Corp/);
});

test("formatAccountStatusLines renders budget, reset date, PAYG, paused, API key, and signed-out states", () => {
  const withBudget: VibeAttestation = {
    supported: true,
    checkedAt: Date.now(),
    authStatus: { authenticated: true, configError: "stale org override" },
    scope: {
      accountId: "user-1",
      email: "alice@example.com",
      workspaceName: "Acme",
    },
    account: {
      status: "ready",
      plan: { kind: "chat", name: "INDIVIDUAL", title: "Pro" },
      budget: {
        usagePercentage: 41.6,
        resetAt: "2027-01-01T00:00:00Z",
        paygEnabled: true,
      },
      apiKey: {
        preview: "...abcd",
        scope: "vibe",
        accessScope: "personal_and_shared",
      },
    },
  };
  const lines = formatAccountStatusLines(withBudget);
  assert.equal(lines[0], 'account: alice@example.com · workspace "Acme"');
  assert.equal(lines[1], "config warning: stale org override");
  assert.equal(
    lines[2],
    "plan: Pro (chat) · 42% used, resets on 1 Jan 2027 · pay-as-you-go on",
  );
  assert.equal(lines[3], "api key: ...abcd (vibe, personal_and_shared)");

  const paused: VibeAttestation = {
    supported: true,
    checkedAt: Date.now(),
    authStatus: { authenticated: true },
    account: {
      status: "ready",
      plan: { kind: "chat", name: "INDIVIDUAL", title: "Pro" },
      budget: {
        usagePercentage: 100,
        resetAt: "2027-02-01T00:00:00Z",
        paygEnabled: false,
      },
    },
  };
  assert.match(
    formatAccountStatusLines(paused).join("\n"),
    /100% used, resets on 1 Feb 2027 · paused until reset/,
  );

  const signedOut: VibeAttestation = {
    supported: true,
    checkedAt: Date.now(),
    authStatus: { authenticated: false, authState: "missing_credentials" },
  };
  assert.equal(isSignedOut(signedOut), true);
  assert.match(
    signedOutMessage(signedOut),
    /not signed in.*missing_credentials.*\/vibe login/,
  );
  assert.match(
    formatAccountStatusLines(signedOut)[0],
    /signed out \(missing_credentials\)/,
  );
});

test(
  "readVibeDoctor reads live identity, account, and budget over ACP ext methods",
  withTempDir(async (dir) => {
    const accountFile = join(dir, "account.json");
    writeFileSync(
      accountFile,
      JSON.stringify({
        authStatus: {
          authenticated: true,
          authState: "ready",
          customDomain: null,
        },
        identity: {
          id: "user-1",
          email: "alice@example.com",
          first_name: "Alice",
          last_name: "Lovelace",
          workspace: { id: "ws-1", name: "Acme" },
          organization: { id: "org-1", name: "Acme Corp" },
        },
        account: {
          status: "ready",
          plan: { kind: "chat", name: "INDIVIDUAL", title: "Pro" },
          budget: {
            usage_percentage: 27.4,
            reset_at: "2027-01-01T00:00:00Z",
            payg_enabled: false,
          },
          api_key: { preview: "...9999", scope: "vibe" },
        },
      }),
    );

    const doctor = await readVibeDoctor({
      cwd: dir,
      command: process.execPath,
      args: [FAKE_AGENT, "--account-file", accountFile],
    });

    assert.equal(doctor.attestation?.supported, true);
    assert.equal(doctor.attestation?.identity?.email, "alice@example.com");
    assert.equal(doctor.attestation?.identity?.workspace?.name, "Acme");
    assert.equal(doctor.attestation?.account?.budget?.usagePercentage, 27.4);
    assert.ok(doctor.attestation?.scopeKey);
  }),
);

test(
  "VibeSessionPool refuses signed-out turns and mid-session account/workspace changes",
  withTempDir(async (dir) => {
    const accountFile = join(dir, "account.json");
    const writeAccount = (data: unknown) =>
      writeFileSync(accountFile, JSON.stringify(data));

    writeAccount({
      authStatus: { authenticated: false, authState: "missing_credentials" },
      identity: {},
      account: { status: "missing_key" },
    });

    const persisted: PersistedVibeSessionRecord[] = [];
    const pool = new VibeSessionPool({
      onPersist: (record) => persisted.push(record),
    });
    try {
      await assert.rejects(
        () =>
          pool.runTurn({
            cwd: dir,
            messages: [userMessage("Hello")],
            model: "fake-one",
            permission: "deny",
            command: process.execPath,
            args: [FAKE_AGENT, "--account-file", accountFile],
          }),
        /not signed in.*\/vibe login/i,
      );

      // Sign in as Workspace A and complete turn 1.
      writeAccount({
        authStatus: { authenticated: true, authState: "ready" },
        identity: {
          id: "user-1",
          email: "alice@example.com",
          workspace: { id: "ws-a", name: "Alpha" },
        },
        account: {
          status: "ready",
          budget: {
            usage_percentage: 10,
            reset_at: "2027-01-01T00:00:00Z",
            payg_enabled: false,
          },
        },
      });

      const first = await pool.runTurn({
        cwd: dir,
        messages: [userMessage("Turn 1")],
        model: "fake-one",
        permission: "deny",
        command: process.execPath,
        args: [FAKE_AGENT, "--account-file", accountFile],
      });
      const assistantMsg = {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: first.text }],
        api: "vibe-acp" as const,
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
        stopReason: "stop" as const,
        timestamp: Date.now(),
      };
      first.commitSync(assistantMsg);

      // Refreshing attestation on the idle warm worker updates budget without spawning.
      writeAccount({
        authStatus: { authenticated: true, authState: "ready" },
        identity: {
          id: "user-1",
          email: "alice@example.com",
          workspace: { id: "ws-a", name: "Alpha" },
        },
        account: {
          status: "ready",
          budget: {
            usage_percentage: 55,
            reset_at: "2027-01-01T00:00:00Z",
            payg_enabled: false,
          },
        },
      });
      const refreshed = await pool.refreshAttestation(dir);
      assert.equal(refreshed?.account?.budget?.usagePercentage, 55);

      // Switch workspace outside Pi before turn 2 -> warm reuse must be refused and worker dropped.
      writeAccount({
        authStatus: { authenticated: true, authState: "ready" },
        identity: {
          id: "user-1",
          email: "alice@example.com",
          workspace: { id: "ws-b", name: "Beta" },
        },
        account: { status: "ready" },
      });

      await assert.rejects(
        () =>
          pool.runTurn({
            cwd: dir,
            messages: [
              userMessage("Turn 1"),
              assistantMsg,
              userMessage("Turn 2"),
            ],
            model: "fake-one",
            permission: "deny",
            command: process.execPath,
            args: [FAKE_AGENT, "--account-file", accountFile],
          }),
        /account changed.*Alpha.*Beta/i,
      );
      assert.equal(pool.getStatus(dir), undefined);
      // The persisted session must be marked cleared so the next turn does not
      // re-adopt it and hit the same refusal forever.
      assert.deepEqual(persisted.at(-1), { version: 1, cleared: true });
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "VibeSessionPool refuses persisted session/load when scopeKey changed",
  withTempDir(async (dir) => {
    const accountFile = join(dir, "account.json");
    writeFileSync(
      accountFile,
      JSON.stringify({
        authStatus: { authenticated: true, authState: "ready" },
        identity: {
          id: "user-1",
          email: "alice@example.com",
          workspace: { id: "ws-a", name: "Alpha" },
        },
        account: { status: "ready" },
      }),
    );

    const persisted: PersistedVibeSessionRecord[] = [];
    const pool1 = new VibeSessionPool({
      onPersist: (record) => persisted.push(record),
    });
    let assistantMsg: Message;
    try {
      const first = await pool1.runTurn({
        cwd: dir,
        messages: [userMessage("Turn 1")],
        model: "fake-one",
        permission: "deny",
        command: process.execPath,
        args: [FAKE_AGENT, "--account-file", accountFile],
      });
      assistantMsg = {
        role: "assistant",
        content: [{ type: "text", text: first.text }],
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
        timestamp: Date.now(),
      };
      first.commitSync(assistantMsg);
    } finally {
      await pool1.reset();
    }

    const parsed = parsePersistedVibeSession(persisted.at(-1));
    assert.ok(parsed?.scopeKey);

    // Switch to Workspace B before resuming in a new pool.
    writeFileSync(
      accountFile,
      JSON.stringify({
        authStatus: { authenticated: true, authState: "ready" },
        identity: {
          id: "user-1",
          email: "alice@example.com",
          workspace: { id: "ws-b", name: "Beta" },
        },
        account: { status: "ready" },
      }),
    );

    const cleared: PersistedVibeSessionRecord[] = [];
    const pool2 = new VibeSessionPool({
      onPersist: (record) => cleared.push(record),
    });
    try {
      pool2.adoptPersisted(dir, undefined, parsed);
      await assert.rejects(
        () =>
          pool2.runTurn({
            cwd: dir,
            messages: [
              userMessage("Turn 1"),
              assistantMsg,
              userMessage("Turn 2"),
            ],
            model: "fake-one",
            permission: "deny",
            command: process.execPath,
            args: [FAKE_AGENT, "--account-file", accountFile],
          }),
        /account changed since this session was saved.*Beta/i,
      );
      assert.deepEqual(cleared.at(-1), { version: 1, cleared: true });
    } finally {
      await pool2.reset();
    }
  }),
);

test(
  "transient attestation failures keep the last known account scope",
  withTempDir(async (dir) => {
    const accountFile = join(dir, "account.json");
    const writeAccount = (data: unknown) =>
      writeFileSync(accountFile, JSON.stringify(data));
    const accountA = {
      authStatus: { authenticated: true, authState: "ready" },
      identity: {
        id: "user-1",
        email: "alice@example.com",
        workspace: { id: "ws-a", name: "Alpha" },
      },
      account: { status: "ready" },
    };
    writeAccount(accountA);

    const assistant = (text: string): AssistantMessage => ({
      role: "assistant",
      content: [{ type: "text", text }],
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
      timestamp: Date.now(),
    });
    const base = {
      cwd: dir,
      model: "fake-one",
      permission: "deny" as const,
      command: process.execPath,
      args: [FAKE_AGENT, "--account-file", accountFile],
    };
    const pool = new VibeSessionPool();
    try {
      const first = await pool.runTurn({
        ...base,
        messages: [userMessage("Turn 1")],
      });
      const firstReply = assistant(first.text);
      first.commitSync(firstReply);

      // All three attestation methods stop answering (transient failure / older agent).
      writeAccount({});
      const second = await pool.runTurn({
        ...base,
        messages: [userMessage("Turn 1"), firstReply, userMessage("Turn 2")],
      });
      const secondReply = assistant(second.text);
      second.commitSync(secondReply);

      // Once attestation answers again with a different workspace, the warm
      // session must still be refused rather than trusting the wiped scope.
      writeAccount({
        ...accountA,
        identity: {
          id: "user-1",
          email: "alice@example.com",
          workspace: { id: "ws-b", name: "Beta" },
        },
      });
      await assert.rejects(
        () =>
          pool.runTurn({
            ...base,
            messages: [
              userMessage("Turn 1"),
              firstReply,
              userMessage("Turn 2"),
              secondReply,
              userMessage("Turn 3"),
            ],
          }),
        /account changed.*Alpha.*Beta/i,
      );
    } finally {
      await pool.reset();
    }
  }),
);

test(
  "openUrlInBrowser reports spawn success and missing openers",
  withTempDir(async (dir) => {
    assert.equal(
      await openUrlInBrowser("https://example.com", {
        command: process.execPath,
        args: ["-e", ""],
      }),
      true,
    );
    assert.equal(
      await openUrlInBrowser("https://example.com", {
        command: join(dir, "no-such-browser"),
        args: [],
      }),
      false,
    );
  }),
);

test(
  "runVibeLogin runs delegated browser-auth flow and returns post-login attestation",
  withTempDir(async (dir) => {
    const accountFile = join(dir, "account.json");
    writeFileSync(
      accountFile,
      JSON.stringify({
        authStatus: { authenticated: true, authState: "ready" },
        identity: {
          id: "user-2",
          email: "bob@example.com",
          workspace: { id: "ws-2", name: "Team" },
        },
        account: {
          status: "ready",
          plan: { kind: "chat", name: "TEAM", title: "Team" },
        },
      }),
    );

    let seenUrl: string | undefined;
    const result = await runVibeLogin({
      cwd: dir,
      command: process.execPath,
      args: [FAKE_AGENT, "--account-file", accountFile],
      onSignInUrl: ({ signInUrl }) => {
        seenUrl = signInUrl;
      },
    });

    assert.equal(result.method, "browser-auth-delegated");
    assert.equal(
      seenUrl,
      "https://console.mistral.ai/sign-in?attempt=fake-attempt-1",
    );
    assert.equal(result.attestation?.identity?.email, "bob@example.com");
    assert.equal(result.attestation?.identity?.workspace?.name, "Team");
  }),
);

test(
  "runVibeLogin falls back to browser-auth and errors cleanly when unsupported",
  withTempDir(async (dir) => {
    const fallback = await runVibeLogin({
      cwd: dir,
      command: process.execPath,
      args: [FAKE_AGENT, "--behavior", "browser-auth-only"],
    });
    assert.equal(fallback.method, "browser-auth");

    await assert.rejects(
      () =>
        runVibeLogin({
          cwd: dir,
          command: process.execPath,
          args: [FAKE_AGENT, "--behavior", "no-browser-auth"],
        }),
      /does not advertise browser sign-in/i,
    );
  }),
);
