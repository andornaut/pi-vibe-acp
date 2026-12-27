import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { type Message, StringEnum } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

import {
  describeScope,
  formatAccountStatusLines,
  openUrlInBrowser,
  runVibeLogin,
} from "./lib/account.js";
import { setBundledAgentDir } from "./lib/agent-dir.js";
import { DISCLOSURE_ENTRY_TYPE } from "./lib/disclosures.js";
import {
  bridgeEnabled,
  bridgeOnlyEnabled,
  type CreateVibeProviderOptions,
  createVibeRuntime,
  VIBE_PROVIDER_ID,
  type VibeProviderRuntimeSettings,
} from "./lib/provider.js";
import { refreshVibeModelsInRegistry } from "./lib/provider-models.js";
import {
  describeSessionDecision,
  fingerprintMessages,
  parsePersistedVibeSession,
  type PersistedVibeSessionRecord,
  VibeSessionPool,
} from "./lib/provider-session.js";
import {
  formatDuration,
  formatUsage,
  previewText,
  statusSummary,
  type VibeToolDetails,
} from "./lib/render.js";
import { formatUsageVersionLine } from "./lib/usage-version.js";
import {
  flushVibeTeardowns,
  readVibeDoctor,
  runVibeTask,
  stripAnsi,
  VIBE_PERMISSIONS,
  VibeAcpError,
  type VibePermission,
  type VibeProgress,
  type VibeRunResult,
} from "./lib/vibe.js";

const DEFAULT_TIMEOUT_SECONDS = 900;
const VIBE_SESSION_ENTRY = "vibe-acp-session";
const VIBE_MODES = [
  "ask",
  "accept-edits",
  "smart-approve",
  "auto-approve",
] as const;

type RecordedMessage = { content: unknown; timestamp: number };
type RecordedMessageState = {
  objects: Set<object>;
  identities: Set<string>;
};

/** Identity retained by Pi when a custom message becomes a user message. */
function recordedMessageIdentity(message: RecordedMessage): string {
  const normalized = {
    role: "user",
    content: message.content,
    timestamp: message.timestamp,
  } as unknown as Message;
  return `${message.timestamp}:${fingerprintMessages([normalized])}`;
}

const vibeParameters = Type.Object({
  prompt: Type.String({
    description:
      "The task to hand to Vibe. Be self-contained: Vibe starts with no view of this conversation, " +
      "so state the goal, the files or directories involved, and what counts as done.",
  }),
  cwd: Type.Optional(
    Type.String({
      description:
        "Working directory for the Vibe session. Defaults to the current directory.",
    }),
  ),
  mode: Type.Optional(
    Type.String({
      description:
        "Vibe approval policy for the session: ask, accept-edits, smart-approve, or auto-approve. " +
        "Defaults to whatever Vibe has configured.",
    }),
  ),
  model: Type.Optional(
    Type.String({
      description:
        "Vibe model alias, spelled exactly as `vibe-acp` reports it.",
    }),
  ),
  thinking: Type.Optional(
    Type.String({
      description: "Reasoning level: off, low, medium, high, xhigh, or max.",
    }),
  ),
  permission: Type.Optional(
    StringEnum(VIBE_PERMISSIONS, {
      description:
        "How to answer Vibe's tool-permission requests: ask (one dialog per action pattern, the default with a UI), " +
        "deny (the default without a UI), or approve (no dialog). " +
        "This does not restrict tools Vibe's own policy runs without asking.",
    }),
  ),
  timeoutSeconds: Type.Optional(
    Type.Number({
      description:
        `Inactivity timeout in seconds (5-3600, default ${DEFAULT_TIMEOUT_SECONDS}); resets on agent ` +
        `activity up to the wall-clock ceiling (8h by default, PI_VIBE_ACP_MAX_PROMPT_MS).`,
      minimum: 5,
      maximum: 3600,
    }),
  ),
});

type VibeParams = {
  prompt: string;
  cwd?: string;
  mode?: string;
  model?: string;
  thinking?: string;
  permission?: (typeof VIBE_PERMISSIONS)[number];
  timeoutSeconds?: number;
};

export default function (pi: ExtensionAPI) {
  setBundledAgentDir(fileURLToPath(new URL("./agents", import.meta.url)));
  const pool = new VibeSessionPool({
    idleReapMs: readIdleReapMs(),
    onPersist: (record) => {
      // Custom entries stay out of LLM context and survive Pi session reloads.
      if (typeof pi.appendEntry === "function") {
        pi.appendEntry(VIBE_SESSION_ENTRY, record);
      }
    },
  });
  const providerSettings: VibeProviderRuntimeSettings = {};
  let activeCwd = process.cwd();
  let activeSessionId: string | undefined;
  let activeUi: ExtensionUIContext | undefined;
  let activeHasUI = false;
  // Object identity covers ordinary user messages. The content fingerprint
  // also covers custom messages Pi converts to new user-message objects.
  const recordedMessageStates = new Map<string, RecordedMessageState>();
  const recordedMessageKey = (
    cwd: string,
    sessionId: string | undefined,
  ): string => JSON.stringify([cwd, sessionId ?? null]);
  const recordedMessageState = (
    cwd: string,
    sessionId: string | undefined,
  ): RecordedMessageState => {
    const key = recordedMessageKey(cwd, sessionId);
    let state = recordedMessageStates.get(key);
    if (!state) {
      state = { objects: new Set(), identities: new Set() };
      recordedMessageStates.set(key, state);
    }
    return state;
  };
  const clearRecordedMessages = (ctx: ExtensionContext): void => {
    recordedMessageStates.delete(
      recordedMessageKey(ctx.cwd, ctx.sessionManager?.getSessionId?.()),
    );
  };

  const providerDeps: CreateVibeProviderOptions = {
    pool,
    getCwd: () => activeCwd,
    getSessionId: () => activeSessionId,
    isRecordedMessage: (message, { cwd, sessionId }) => {
      const state = recordedMessageStates.get(
        recordedMessageKey(cwd, sessionId),
      );
      return Boolean(
        state &&
        (state.objects.has(message) ||
          state.identities.has(recordedMessageIdentity(message))),
      );
    },
    // Pi's live tool set, so a prewarm can advertise the capabilities the first
    // turn will negotiate and be adopted instead of replaced.
    getActiveToolNames: () => new Set(pi.getActiveTools?.() ?? []),
    getActiveTools: () => {
      try {
        const active = new Set(pi.getActiveTools?.() ?? []);
        return (pi.getAllTools?.() ?? [])
          .filter((tool) => active.has(tool.name))
          .map((tool) => ({
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
          }));
      } catch {
        return [];
      }
    },
    getSettings: () => providerSettings,
    ui: {
      hasUI: () => activeHasUI,
      confirm: (title, message, opts) =>
        activeUi
          ? activeUi.confirm(title, message, opts)
          : Promise.resolve(false),
      setStatus: (key, text) => activeUi?.setStatus(key, text),
      notify: (message) => activeUi?.notify(message, "warning"),
    },
    recordDisclosure: (entry) => {
      if (typeof pi.appendEntry === "function") {
        pi.appendEntry(DISCLOSURE_ENTRY_TYPE, entry);
      }
    },
  };

  /**
   * Start the agent as soon as we know a `vibe/*` model is in use.
   *
   * The handshake is seconds of silence with nothing to show for it, and it is
   * the one part of a turn that does not need the conversation. Warming it here
   * moves that cost out of the first prompt. Failures are silent: a warm agent
   * is an optimization.
   */
  const { prewarm: prewarmModel, provider } = createVibeRuntime(providerDeps);
  const prewarm = (
    model: Parameters<typeof prewarmModel>[0] | undefined,
  ): void => {
    if (!model) {
      return;
    }
    // Escape hatch for measuring and for agents that dislike a warm process.
    if (process.env.PI_VIBE_ACP_NO_PREWARM?.trim() === "1") {
      return;
    }
    void prewarmModel(model).catch(() => undefined);
  };

  /**
   * The furthest sync point any record in this Pi session reached for one Vibe
   * conversation.
   *
   * Vibe cannot rewind, so a branch that sits behind a point another branch
   * already reached describes turns the model has already answered. Rewinding to
   * it must not load that conversation: the model would see context the user
   * discarded. Reading the whole session, not just the active branch, is what
   * makes that visible after a restart, when no pool memory is left.
   */
  const furthestSync = (
    ctx: ExtensionContext,
    vibeSessionId: string,
  ): number => {
    let furthest = 0;
    for (const entry of ctx.sessionManager?.getEntries?.() ?? []) {
      if (entry?.type !== "custom" || entry.customType !== VIBE_SESSION_ENTRY) {
        continue;
      }
      const record = parsePersistedVibeSession(entry.data);
      if (!record || record.sessionId !== vibeSessionId) {
        continue;
      }
      furthest = Math.max(furthest, record.sync.syncedInputCount);
    }
    return furthest;
  };

  /** Read the latest durable Vibe session on Pi's active branch. */
  const adoptPersisted = (ctx: ExtensionContext): void => {
    const entries = ctx.sessionManager?.getBranch?.() ?? [];
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index];
      if (entry?.type !== "custom" || entry.customType !== VIBE_SESSION_ENTRY) {
        continue;
      }
      const data = entry.data as
        Partial<PersistedVibeSessionRecord> | undefined;
      if (
        data &&
        data.version === 1 &&
        "cleared" in data &&
        data.cleared === true
      ) {
        return;
      }
      const persisted = parsePersistedVibeSession(entry.data);
      if (persisted && persisted.cwd === activeCwd) {
        const furthest = furthestSync(ctx, persisted.sessionId);
        if (furthest > persisted.sync.syncedInputCount) {
          // The pool may hold the later point itself; a prewarm would load it
          // before the next turn could refuse it, so forget it here too.
          pool.forgetResumable(activeCwd, activeSessionId);
          return;
        }
        pool.adoptPersisted(activeCwd, activeSessionId, persisted);
      }
      return;
    }
  };

  pi.on("agent_start", (_event, ctx) => {
    clearRecordedMessages(ctx);
  });

  pi.on("input", (event, ctx) => {
    if (event.streamingBehavior === "steer") {
      // Pi keeps the canonical content and delivers it on the next request.
      pool.notifySteerRequested(ctx.cwd, ctx.sessionManager?.getSessionId?.());
    }
  });

  pi.on("message_end", (event, ctx) => {
    const message = event.message;
    if (message.role === "user" || message.role === "custom") {
      const state = recordedMessageState(
        ctx.cwd,
        ctx.sessionManager?.getSessionId?.(),
      );
      state.objects.add(message);
      state.identities.add(recordedMessageIdentity(message));
    }
  });

  pi.on("session_start", async (event, ctx) => {
    activeCwd = ctx.cwd;
    activeSessionId = ctx.sessionManager?.getSessionId?.();
    activeUi = ctx.ui;
    activeHasUI = ctx.hasUI;
    // Only this session's warm worker: the previous session's is closed by its
    // own `session_shutdown`, and a host that runs several sessions through one
    // extension instance must not have a new one evict the others' workers.
    await pool.reset(activeCwd, activeSessionId);
    // A fork copies this branch and then diverges from it, so continuing the
    // parent's Vibe session would append two different conversations to one
    // persisted transcript. The copy starts from the branch itself, cold, and
    // records that: a fork that exits before its first turn would otherwise
    // adopt its parent's record when the branch is opened again.
    if (event?.reason === "fork") {
      if (typeof pi.appendEntry === "function") {
        pi.appendEntry(VIBE_SESSION_ENTRY, {
          version: 1,
          cleared: true,
        } satisfies PersistedVibeSessionRecord);
      }
    } else {
      adoptPersisted(ctx);
    }
    prewarm(ctx.model);
  });

  pi.on("session_tree", async (_event, ctx) => {
    const moved =
      ctx.cwd !== activeCwd ||
      ctx.sessionManager?.getSessionId?.() !== activeSessionId;
    activeCwd = ctx.cwd;
    activeSessionId = ctx.sessionManager?.getSessionId?.();
    activeUi = ctx.ui;
    activeHasUI = ctx.hasUI;
    // Moving between branches of the same Pi session keeps the warm worker: the
    // next turn compares the new transcript with its sync point and rebuilds only
    // if the branch diverged, so an ordinary navigation costs nothing. A
    // different Pi session (or workspace) must not inherit this conversation.
    if (moved) {
      await pool.reset(activeCwd, activeSessionId);
    }
    if (!pool.getStatus(activeCwd, activeSessionId)) {
      adoptPersisted(ctx);
    }
    prewarm(ctx.model);
  });

  pi.on("model_select", async (event, ctx) => {
    activeCwd = ctx.cwd;
    activeSessionId = ctx.sessionManager?.getSessionId?.();
    if (event.model?.provider !== VIBE_PROVIDER_ID) {
      // Switched away from Vibe: an idle worker stays until the ordinary idle
      // reap so a quick switch back keeps its conversation and prompt cache
      // (its private staged VIBE_HOME never mutates `~/.vibe/config.toml`).
      // A worker with work in flight or prewarming still closes now.
      await pool.suspendOnModelSwitch(activeCwd, activeSessionId);
      return;
    }
    prewarm(event.model);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    clearRecordedMessages(ctx);
    activeUi = undefined;
    activeHasUI = false;
    // The session ending, by its own id: `/new` and `/resume` shut one session
    // down and start another, so closing every worker would evict a session a
    // shared host still has open.
    await pool.reset(ctx.cwd, ctx.sessionManager?.getSessionId?.());
    // A finished `vibe` tool call returns before its agent has exited; wait for
    // those rather than leaving processes behind on the way out.
    await flushVibeTeardowns();
  });

  // Pi's cache warmer keeps an HTTP provider's prompt cache alive by replaying
  // the last request with a one-token output cap. This provider has no such
  // replay: a repeated request would rebuild the Vibe conversation and lose
  // the cache it meant to preserve. Vibe models do not declare a cache lifetime,
  // but an explicit modelOverrides entry could enable warming; stop it here.
  pi.on("cache_warming_decision", (_event, ctx) => {
    if (ctx.model?.provider === VIBE_PROVIDER_ID) {
      return { action: "stop" };
    }
    return undefined;
  });

  pi.registerProvider(provider);

  pi.registerTool({
    name: "vibe",
    label: "Mistral Vibe",
    description:
      "Delegate a self-contained coding task to Mistral Vibe's own agent over ACP (vibe-acp). " +
      "Vibe runs its own tool loop in the given directory and this returns its final message plus token counts. " +
      "Model usage is Vibe's, not this session's.",
    promptSnippet:
      "Hand a self-contained task to Mistral Vibe's agent (ACP), which runs in its own tool loop",
    promptGuidelines: [
      "Use vibe when the user asks for Mistral Vibe specifically, or when a task should run in Vibe's " +
        "own agent loop instead of this session's tools.",
      "Give vibe a self-contained prompt: it cannot see this conversation, and it edits the working tree itself.",
      "Permission only governs requests sent to Pi, not actions Vibe approves itself. The default is " +
        'a dialog per action pattern, or deny without a UI; use permission "approve" only when the user ' +
        "asks for it, and do not assume deny is a read-only sandbox.",
      "Read vibe's token counts from its details, not as this session's usage; those tokens are billed to Vibe.",
    ],
    parameters: vibeParameters,
    executionMode: "sequential",

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const input = params as VibeParams;
      const cwd = resolveCwd(input.cwd, ctx.cwd);
      const permission = input.permission ?? (ctx.hasUI ? "ask" : "deny");
      const timeoutSeconds = clampSeconds(input.timeoutSeconds);

      const base: VibeToolDetails = {
        complete: false,
        text: "",
        toolCalls: [],
        applied: {},
        stage: "starting",
      };

      if (permission === "ask" && !ctx.hasUI) {
        throw new Error(
          'vibe: permission "ask" needs an interactive session; use "deny" or "approve" instead.',
        );
      }

      const dialogLifetime = new AbortController();
      const dialogSignal = signal
        ? AbortSignal.any([signal, dialogLifetime.signal])
        : dialogLifetime.signal;
      let result: VibeRunResult;
      try {
        result = await runVibeTask({
          cwd,
          prompt: input.prompt,
          mode: input.mode,
          model: input.model,
          thinking: input.thinking,
          permission,
          timeoutMs: timeoutSeconds * 1_000,
          command: process.env.VIBE_ACP_BIN,
          clientName: process.env.PI_VIBE_ACP_CLIENT_NAME ?? "pi",
          signal,
          onProgress: (progress) => {
            onUpdate?.({
              content: [
                {
                  type: "text",
                  text:
                    progress.text ||
                    thinkingTail(progress) ||
                    "Vibe is starting…",
                },
              ],
              details: {
                ...base,
                text: progress.text,
                toolCalls: progress.toolCalls,
                usage: progress.usage,
                thinking: progress.thinking,
                thoughts: progress.thoughts,
                stage: progress.stage,
                silentMs: progress.silentMs,
              },
            });
          },
          confirm:
            permission === "ask" && ctx.hasUI
              ? ({ message, title }) =>
                  ctx.ui.confirm(title, message, { signal: dialogSignal })
              : undefined,
        });
      } catch (error) {
        if (error instanceof VibeAcpError) {
          throw new Error(error.message, { cause: error });
        }
        throw error;
      } finally {
        dialogLifetime.abort();
      }

      const details: VibeToolDetails = {
        complete: true,
        text: result.text,
        sessionId: result.sessionId,
        stopReason: result.stopReason,
        cancelled: result.cancelled,
        usage: result.usage,
        toolCalls: result.toolCalls,
        applied: result.applied,
        usageVersion: result.usageVersion,
        thoughts: result.thoughts,
        thinking: result.thinking,
        stage: "done",
        durationMs: result.durationMs,
        truncated: result.truncated,
      };

      return {
        content: [{ type: "text", text: modelFacingText(result) }],
        details,
      };
    },

    renderCall(args, theme) {
      const input = args as VibeParams;
      let line = theme.fg("toolTitle", theme.bold("vibe "));
      line += theme.fg("dim", previewText(input.prompt ?? "", 64));
      if (input.cwd) {
        line += theme.fg("muted", ` in ${input.cwd}`);
      }
      const hints = [input.model, input.mode, input.permission].filter(Boolean);
      if (hints.length) {
        line += theme.fg("muted", ` (${hints.join(", ")})`);
      }
      return new Text(line, 0, 0);
    },

    renderResult(result, { expanded, isPartial }, theme, context) {
      const details = result.details as VibeToolDetails | undefined;
      if (isPartial) {
        const text =
          (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
        const lines = [theme.fg("warning", statusSummary(details, true))];
        // Expanded, show the reasoning as it arrives: that is the only sign of
        // life during a long think, and it is what `thoughts` was counting.
        const reasoning = expanded
          ? previewText(details?.thinking ?? "", 600)
          : "";
        if (reasoning) {
          lines.push(theme.fg("dim", `  ${reasoning}`));
        }
        text.setText(lines.join("\n"));
        return text;
      }

      const lines: string[] = [];
      const status = context.isError ? "failed" : statusSummary(details, false);
      lines.push(
        theme.fg(
          context.isError ? "error" : "success",
          `${context.isError ? "✗" : "✓"} ${status}`,
        ),
      );

      if (details?.toolCalls.length) {
        const shown = expanded
          ? details.toolCalls
          : details.toolCalls.slice(0, 3);
        for (const title of shown) {
          lines.push(theme.fg("dim", `  · ${previewText(title, 100)}`));
        }
        if (shown.length < details.toolCalls.length) {
          lines.push(
            theme.fg(
              "dim",
              `  · +${details.toolCalls.length - shown.length} more`,
            ),
          );
        }
      }

      const text = context.isError
        ? stripAnsi(
            result.content
              .map((item) => (item.type === "text" ? item.text : ""))
              .filter(Boolean)
              .join("\n"),
          )
        : (details?.text ?? "");
      if (expanded && details?.thinking) {
        const reasoning = details.thinking.trim();
        const body =
          reasoning.length > 1_500 ? `…${reasoning.slice(-1_500)}` : reasoning;
        lines.push(theme.fg("dim", body));
      }
      if (text) {
        const limit = expanded ? 4_000 : 400;
        const body =
          text.length > limit ? `${text.slice(0, limit).trimEnd()}…` : text;
        lines.push(theme.fg("toolOutput", body));
      }
      if (details?.truncated) {
        lines.push(theme.fg("warning", "(output truncated at 60k characters)"));
      }
      if (details?.cancelled) {
        lines.push(theme.fg("warning", "(cancelled)"));
      }

      return new Text(lines.join("\n"), 0, 0);
    },
  });

  pi.registerCommand("vibe", {
    description:
      "Inspect Vibe ACP status/budget, sign in (/vibe login), refresh models (/vibe status refresh), " +
      "or configure provider mode, permission, bridge, bridge-only, or session reset",
    handler: async (args, ctx) => {
      activeCwd = ctx.cwd;
      activeSessionId = ctx.sessionManager?.getSessionId?.();
      activeUi = ctx.ui;
      activeHasUI = ctx.hasUI;

      const parts = args.trim().split(/\s+/).filter(Boolean);
      const subcommand = parts[0]?.toLowerCase();
      const value = parts[1];

      if (subcommand === "login") {
        try {
          ctx.ui.setStatus("vibe", "vibe · signing in…");
          const result = await runVibeLogin({
            cwd: ctx.cwd,
            command: process.env.VIBE_ACP_BIN,
            clientName: process.env.PI_VIBE_ACP_CLIENT_NAME ?? "pi",
            onSignInUrl: async ({ signInUrl }) => {
              const opened = await openUrlInBrowser(signInUrl);
              ctx.ui.notify(
                opened
                  ? `Opening Mistral Vibe sign-in in your browser:\n${signInUrl}`
                  : `Open this URL to sign in to Mistral Vibe:\n${signInUrl}`,
                "info",
              );
            },
          });
          // Drop all warm workers so none keep pre-login credentials or scope.
          await pool.reset();
          if (typeof pi.appendEntry === "function") {
            pi.appendEntry(VIBE_SESSION_ENTRY, {
              version: 1,
              cleared: true,
            } satisfies PersistedVibeSessionRecord);
          }
          let refreshedNote = "";
          try {
            const count = await refreshVibeModelsInRegistry(ctx.modelRegistry);
            refreshedNote = ` · refreshed ${count} model${count === 1 ? "" : "s"}`;
          } catch {
            // Model refresh failure should not hide a completed sign-in.
          }
          const accountSummary = result.attestation?.scope
            ? describeScope(result.attestation.scope)
            : "signed in";
          const accountLines = formatAccountStatusLines(result.attestation);
          const lines = [
            `vibe login: ${accountSummary}${refreshedNote}`,
            ...accountLines.filter((line) => !line.startsWith("account:")),
          ];
          ctx.ui.notify(lines.join("\n"), "info");
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          ctx.ui.notify(`vibe login: ${message}`, "error");
        } finally {
          ctx.ui.setStatus("vibe", undefined);
        }
        return;
      }

      if (subcommand === "reset") {
        await pool.reset(ctx.cwd, activeSessionId);
        if (typeof pi.appendEntry === "function") {
          pi.appendEntry(VIBE_SESSION_ENTRY, {
            version: 1,
            cleared: true,
          } satisfies PersistedVibeSessionRecord);
        }
        ctx.ui.notify("vibe: warm ACP session reset for this session", "info");
        return;
      }

      if (subcommand === "mode") {
        let next = value;
        if (!next && ctx.hasUI) {
          const picked = await ctx.ui.select("Vibe provider approval mode", [
            "default (Vibe's config)",
            ...VIBE_MODES,
          ]);
          if (!picked) {
            return;
          }
          next = picked.startsWith("default") ? "default" : picked;
        }
        if (!next) {
          ctx.ui.notify(
            `vibe mode: ${providerSettings.mode ?? "default (Vibe's config)"}`,
            "info",
          );
          return;
        }
        if (next === "default") {
          providerSettings.mode = undefined;
          ctx.ui.notify("vibe mode: reset to Vibe's default config", "info");
          return;
        }
        if (!VIBE_MODES.includes(next as (typeof VIBE_MODES)[number])) {
          ctx.ui.notify(
            `vibe: unknown mode "${next}" (expected: ${VIBE_MODES.join(", ")}, or default)`,
            "error",
          );
          return;
        }
        providerSettings.mode = next;
        ctx.ui.notify(`vibe mode: ${next}`, "info");
        return;
      }

      if (subcommand === "bridge") {
        let next = value?.toLowerCase();
        if (!next && ctx.hasUI) {
          const picked = await ctx.ui.select("Vibe MCP tool bridge", [
            "on (Pi tools exposed as bridge MCP tools)",
            "off (Vibe's own tools only)",
          ]);
          if (!picked) {
            return;
          }
          next = picked.startsWith("on") ? "on" : "off";
        }
        if (!next) {
          const current = bridgeEnabled(providerSettings, process.env)
            ? "on"
            : "off";
          ctx.ui.notify(
            `vibe bridge: ${current} (Pi tools over loopback MCP)`,
            "info",
          );
          return;
        }
        if (next !== "on" && next !== "off") {
          ctx.ui.notify(
            `vibe: unknown bridge state "${next}" (expected on or off)`,
            "error",
          );
          return;
        }
        providerSettings.bridge = next === "on";
        ctx.ui.notify(
          `vibe bridge: ${next} (rebuilds the warm session on the next turn)`,
          "info",
        );
        return;
      }

      if (subcommand === "bridge-only") {
        let next = value?.toLowerCase();
        if (!next && ctx.hasUI) {
          const picked = await ctx.ui.select("Vibe bridge-only mode", [
            "on (default; disable Vibe's native tools; use only bridged Pi tools)",
            "off (keep Vibe's native tools as a fallback)",
          ]);
          if (!picked) {
            return;
          }
          next = picked.startsWith("on") ? "on" : "off";
        }
        const bridgeActive = bridgeEnabled(providerSettings, process.env);
        if (!next) {
          const requested = bridgeOnlyEnabled(providerSettings, process.env);
          const effective = bridgeActive && requested;
          ctx.ui.notify(
            `vibe bridge-only: ${effective ? "on" : "off"}${
              requested && !bridgeActive
                ? " (bridge is off, so this has no effect)"
                : ""
            } (default on; rebuilds the warm session on the next turn)`,
            "info",
          );
          return;
        }
        if (next !== "on" && next !== "off") {
          ctx.ui.notify(
            `vibe: unknown bridge-only state "${next}" (expected on or off)`,
            "error",
          );
          return;
        }
        providerSettings.bridgeOnly = next === "on";
        ctx.ui.notify(
          `vibe bridge-only: ${next}${
            next === "on" && !bridgeActive
              ? " (requires bridge on; run /vibe bridge on)"
              : ""
          } (rebuilds the warm session on the next turn)`,
          "info",
        );
        return;
      }

      if (subcommand === "permission") {
        let next = value;
        if (!next && ctx.hasUI) {
          const picked = await ctx.ui.select(
            "Vibe provider permission policy",
            [
              "default (deny in bridge-only mode or without a UI, else ask)",
              ...VIBE_PERMISSIONS,
            ],
          );
          if (!picked) {
            return;
          }
          next = picked.startsWith("default") ? "default" : picked;
        }
        if (!next) {
          ctx.ui.notify(
            `vibe permission: ` +
              `${providerSettings.permission ?? "default (deny in bridge-only mode or without a UI, else ask)"}`,
            "info",
          );
          return;
        }
        if (next === "default") {
          providerSettings.permission = undefined;
          ctx.ui.notify(
            "vibe permission: reset to default (deny in bridge-only mode or without a UI, else ask)",
            "info",
          );
          return;
        }
        if (!VIBE_PERMISSIONS.includes(next as VibePermission)) {
          ctx.ui.notify(
            `vibe: unknown permission "${next}" (expected: ${VIBE_PERMISSIONS.join(", ")}, or default)`,
            "error",
          );
          return;
        }
        providerSettings.permission = next as VibePermission;
        ctx.ui.notify(`vibe permission: ${next}`, "info");
        return;
      }

      const wantsRefresh =
        subcommand === "status" && value?.toLowerCase() === "refresh";

      if (subcommand && subcommand !== "status") {
        ctx.ui.notify(
          `vibe: unknown subcommand "${subcommand}" (expected: status [refresh], login, reset, mode, ` +
            `permission, bridge, or bridge-only)`,
          "error",
        );
        return;
      }

      try {
        let refreshedModelsCount: number | undefined;
        if (wantsRefresh) {
          refreshedModelsCount = await refreshVibeModelsInRegistry(
            ctx.modelRegistry,
          );
        }
        // A warm worker already holds the identity and options; spawning a
        // second vibe-acp just to print them costs seconds and 160-280 MB.
        let doctor = pool.getDoctor(ctx.cwd, activeSessionId);
        let attestation = doctor?.attestation;
        if (doctor) {
          attestation =
            (await pool.refreshAttestation(ctx.cwd, activeSessionId)) ??
            attestation;
        } else {
          doctor = await readVibeDoctor({
            cwd: ctx.cwd,
            command: process.env.VIBE_ACP_BIN,
            clientName: process.env.PI_VIBE_ACP_CLIENT_NAME ?? "pi",
          });
          attestation = doctor.attestation;
        }
        const warm = pool.getStatus(ctx.cwd, activeSessionId);
        const decision = pool.getLastDecision(ctx.cwd, activeSessionId);
        const bridgeOnly =
          bridgeEnabled(providerSettings, process.env) &&
          bridgeOnlyEnabled(providerSettings, process.env);
        const applied =
          warm &&
          [warm.applied.model, warm.applied.mode, warm.applied.thinking]
            .filter(Boolean)
            .join(" / ");
        const lines = [
          ...formatAccountStatusLines(attestation),
          `agent: ${doctor.agent?.name ?? "unknown"} ${doctor.agent?.version ?? ""}`.trim(),
          formatUsageVersionLine(doctor.agent?.version),
          `protocol: v${doctor.protocolVersion}`,
          `auth: ${doctor.authMethods.length ? doctor.authMethods.join(", ") : "none advertised"}`,
          `provider mode: ${providerSettings.mode ?? "default"} · permission: ` +
            `${providerSettings.permission ?? "default"} · bridge: ` +
            `${bridgeEnabled(providerSettings, process.env) ? "on" : "off"} · bridge-only: ` +
            `${bridgeOnly ? "on" : "off"}`,
          warm
            ? `warm session: ${warm.sessionId} (${applied || "active"})`
            : "warm session: none",
        ];
        const modelCallUsage = formatUsage(warm?.cumulativeUsage);
        if (modelCallUsage) {
          lines.push(`warm session model-call usage: ${modelCallUsage}`);
        }
        // Why the last turn paid for a handshake or skipped one. The status bar
        // that showed this is overwritten by the next update.
        if (decision) {
          lines.push(`last turn: ${describeSessionDecision(decision)}`);
        }
        if (refreshedModelsCount !== undefined) {
          lines.push(`models refreshed: ${refreshedModelsCount}`);
        }
        for (const option of doctor.configOptions) {
          const values = option.options?.map((choice) => choice.value) ?? [];
          lines.push(
            `option ${option.id}: ${String(option.currentValue ?? "")}${
              values.length ? ` (${values.length} choices)` : ""
            }`,
          );
        }
        ctx.ui.notify(lines.join("\n"), "info");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`vibe: ${message}`, "error");
      }
    },
  });
}

/** Model-facing text: the reply, plus only the notes that change its meaning. */
export function modelFacingText(result: VibeRunResult): string {
  const notes: string[] = [];
  if (result.truncated) {
    notes.push("output truncated at 60k characters");
  }
  if (result.usageVersion && !result.usageVersion.verified) {
    notes.push(
      `usage version unverified (vibe-acp ${result.usageVersion.agentVersion ?? "unknown"})`,
    );
  }
  if (result.cancelled) {
    notes.push("cancelled");
  } else if (result.stopReason && result.stopReason !== "end_turn") {
    notes.push(`stopped: ${result.stopReason}`);
  }
  // A swapped model or mode changes what the reply means; the model must see it.
  for (const change of result.adjusted ?? []) {
    notes.push(
      `vibe kept ${change.option} "${change.applied}" (requested "${change.requested}")`,
    );
  }
  const usage = formatUsage(result.usage);
  const duration = formatDuration(result.durationMs);
  const applied = [
    result.applied.model,
    result.applied.mode,
    result.applied.thinking,
  ].filter(Boolean);
  const summary = [applied.join(" "), usage, duration]
    .filter(Boolean)
    .join(" · ");
  if (summary) {
    notes.push(`vibe: ${summary}`);
  }

  const body = result.text.trim();
  if (!body) {
    return `Vibe returned no message text (${result.stopReason}).${tail(notes)}`;
  }
  return body + tail(notes);
}

function tail(notes: string[]): string {
  return notes.length ? `\n\n[${notes.join("; ")}]` : "";
}

/** Last line of reasoning, shown while Vibe has not written a reply yet. */
function thinkingTail(progress: VibeProgress): string {
  const reasoning = progress.thinking?.trim() ?? "";
  if (!reasoning) {
    return "";
  }
  return `thinking: ${previewText(reasoning, 160)}`;
}

function resolveCwd(requested: string | undefined, fallback: string): string {
  const raw = requested?.trim();
  if (!raw) {
    return fallback;
  }
  // Built-in tools accept a leading @; custom tools must strip it themselves.
  const cleaned = raw.startsWith("@") ? raw.slice(1) : raw;
  return resolve(fallback, cleaned);
}

/**
 * `PI_VIBE_ACP_IDLE_REAP_MS` tunes how long a warm worker may sit unprompted.
 * `0` keeps it open, for measuring the cost of a cold start.
 */
function readIdleReapMs(): number | undefined {
  const raw = process.env.PI_VIBE_ACP_IDLE_REAP_MS?.trim();
  if (!raw) {
    return undefined;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function clampSeconds(seconds: number | undefined): number {
  if (seconds === undefined || !Number.isFinite(seconds)) {
    return DEFAULT_TIMEOUT_SECONDS;
  }
  return Math.min(3600, Math.max(5, Math.round(seconds)));
}
