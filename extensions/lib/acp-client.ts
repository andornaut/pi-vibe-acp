import {
  type AgentProcess,
  FrameTooLargeError,
  readFrames,
  startAgentProcess,
} from "@juanbenjumea/pi-agent-runtime";

import { debugLog } from "./debug.js";
import { readEnvVar } from "./env.js";
import {
  type AcpAccount,
  type AcpAuthenticateResult,
  type AcpAuthStatus,
  type AcpClientCapabilities,
  type AcpConfigOption,
  type AcpContentBlock,
  type AcpIdentity,
  type AcpImplementation,
  type AcpInitializeResult,
  type AcpMcpServer,
  type AcpPermissionOutcome,
  type AcpPermissionRequest,
  type AcpPromptResult,
  type AcpSessionLoadResult,
  type AcpSessionNewResult,
  type AcpSessionRetrying,
  type AcpSessionUpdate,
  AGENT_METHODS,
  CLIENT_METHODS,
  type JsonRpcId,
  PROTOCOL_VERSION,
} from "./protocol.js";

/** A JSON-RPC error returned by the agent, or a transport failure. */
export class AcpError extends Error {
  readonly code?: number;
  readonly data?: unknown;

  constructor(message: string, code?: number, data?: unknown) {
    super(message);
    this.name = "AcpError";
    this.code = code;
    this.data = data;
  }
}

/** The agent process ended, so the connection to it is gone. */
export class AcpConnectionLostError extends AcpError {
  constructor(message: string) {
    super(message);
    this.name = "AcpConnectionLostError";
  }
}

export class AcpTimeoutError extends AcpError {
  readonly method: string;
  readonly kind: "response" | "hard-cap";

  constructor(
    method: string,
    timeoutMs: number,
    kind: "response" | "hard-cap" = "response",
  ) {
    super(
      kind === "hard-cap"
        ? `${method} reached its hard time limit of ${formatTimeout(timeoutMs)}`
        : `${method} did not answer within ${formatTimeout(timeoutMs)}`,
    );
    this.name = "AcpTimeoutError";
    this.method = method;
    this.kind = kind;
  }
}

function formatTimeout(timeoutMs: number): string {
  if (timeoutMs < 1_000) {
    return `${timeoutMs}ms`;
  }
  return `${Math.round(timeoutMs / 1_000)}s`;
}

export class AcpAbortError extends AcpError {
  constructor(method: string) {
    super(`${method} cancelled`);
    this.name = "AcpAbortError";
  }
}

/** A frame larger than this is a bug or a runaway agent, not real traffic. */
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const STDERR_TAIL_BYTES = 8 * 1024;
// Control requests should not wait as long as model turns. Prompt callers
// supply their own budget and session close has its own shorter deadline.
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_ABORT_GRACE_MS = 5_000;
/** Env var overriding the initialize deadline in milliseconds; `0` removes it. */
export const INIT_TIMEOUT_ENV = "PI_VIBE_ACP_INIT_TIMEOUT_MS";
/**
 * Vibe 3.2.x `initialize` loads remote config layers (org config, experiments,
 * catalog) and can take 15-25s on a cold or slow network, so it gets twice the
 * generic control-request deadline.
 */
export const DEFAULT_INIT_TIMEOUT_MS = 60_000;
/** Env var overriding the wall-clock prompt ceiling; `0` removes it. */
export const PROMPT_MAX_TIMEOUT_ENV = "PI_VIBE_ACP_MAX_PROMPT_MS";
/** Hard wall-clock ceiling for an active prompt whose inactivity timer keeps resetting. */
export const DEFAULT_PROMPT_MAX_TIMEOUT_MS = 8 * 60 * 60 * 1_000;
const TERMINATE_GRACE_MS = 2_500;

/**
 * Resolve the wall-clock ceiling for one prompt.
 *
 * `PROMPT_MAX_TIMEOUT_ENV` overrides the default in milliseconds; `0` disables
 * the wall clock while keeping the inactivity deadline, so a stuck agent is
 * still bounded by silence. When set, the value is used as given (it may be
 * lower than the inactivity deadline, in which case the wall clock wins). When
 * unset, the default applies and a longer caller-chosen `timeoutMs` extends it.
 * Invalid values fall back to the default.
 */
/** Resolve the initialize deadline; `0` disables the deadline. */
export function resolveInitTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = readEnvVar(env, INIT_TIMEOUT_ENV)?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.round(parsed);
    }
  }
  return DEFAULT_INIT_TIMEOUT_MS;
}

export function resolvePromptMaxTimeoutMs(
  timeoutMs: number | undefined,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (timeoutMs === 0) {
    return 0;
  }
  const raw = readEnvVar(env, PROMPT_MAX_TIMEOUT_ENV)?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.round(parsed);
    }
  }
  return Math.max(DEFAULT_PROMPT_MAX_TIMEOUT_MS, timeoutMs ?? 0);
}

/** Command to spawn. A blank override means "not set", not "spawn nothing". */
export function resolveCommand(command?: string): string {
  return command?.trim() || "vibe-acp";
}

export type PermissionHandler = (
  request: AcpPermissionRequest,
) => AcpPermissionOutcome | Promise<AcpPermissionOutcome>;

/**
 * A client-tool request the handler chose to answer later.
 *
 * ACP lets a response arrive after the request, so an agent waiting on it just
 * keeps waiting. That is what makes delegation possible: the agent's file or
 * shell work can be turned into a Pi tool call, and the answer only written once
 * Pi has actually run it. Settling twice is a no-op, and settling after the
 * connection closed is dropped, so a racing teardown cannot corrupt the stream.
 */
export interface DeferredClientRequest {
  readonly id: JsonRpcId;
  readonly method: string;
  settle(result: unknown): void;
  fail(message: string, code?: number): void;
}

/** What `onClientTool` returns: an answer now, or ownership taken for later. */
export type ClientToolOutcome =
  | { result: unknown }
  | { error: { code: number; message: string } }
  | "deferred"
  | undefined;

export type ClientToolHandler = (request: {
  method: string;
  params: unknown;
  deferred: DeferredClientRequest;
}) => ClientToolOutcome | Promise<ClientToolOutcome>;

export interface AcpClientOptions {
  /** Binary to run. Defaults to `vibe-acp`. */
  command?: string;
  args?: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Per-request timeout when a caller does not pass one. 0 disables. */
  requestTimeoutMs?: number;
  /** How long an aborted request waits for the agent to acknowledge the cancel. */
  abortGraceMs?: number;
  onSessionUpdate?: (sessionId: string, update: AcpSessionUpdate) => void;
  onSessionRetrying?: (retry: AcpSessionRetrying) => void;
  onPermissionRequest?: PermissionHandler;
  /**
   * Client tools to advertise. Omit to advertise none, which makes the agent do
   * its own file and shell work with its own tools.
   */
  capabilities?: AcpClientCapabilities;
  /** Handles the client-tool requests made possible by `capabilities`. */
  onClientTool?: ClientToolHandler;
  onStderr?: (chunk: string) => void;
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
  maxTimer?: NodeJS.Timeout;
  abortGraceTimer?: NodeJS.Timeout;
  cleanup?: () => void;
  activitySessionId?: string;
  resetTimer?: () => void;
  /** Arms the inactivity deadline again, after `pausePromptInactivity`. */
  armActivityTimer?: () => void;
  /** Nesting depth of callers holding the inactivity deadline paused. */
  activityPauses?: number;
  /** Called synchronously when this request settles, before its promise reactions. */
  onSettled?: (cancelRequested: boolean) => void;
  /** Whether the caller's abort signal requested cancellation. */
  cancelRequested?: boolean;
}

interface RequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Called synchronously when this request settles, before its promise reactions. */
  onSettled?: (cancelRequested: boolean) => void;
  /** Hard upper bound when `resetOnActivity` keeps extending `timeoutMs`. */
  maxTimeoutMs?: number;
  /** Notification sent to the agent when `signal` aborts (e.g. session/cancel). */
  cancelMethod?: string;
  cancelParams?: Record<string, unknown>;
  /** Reset the request timeout whenever activity arrives for this session. */
  resetOnActivity?: boolean;
  activitySessionId?: string;
}

/**
 * Newline-delimited JSON-RPC 2.0 client for an ACP agent on stdio.
 *
 * One instance owns one agent process. Every request settles exactly once:
 * on response, on timeout, on abort (after a grace window), on agent exit, or
 * on dispose. Nothing here retries; callers decide what a failure means.
 */
export class AcpClient {
  private readonly options: Required<
    Pick<
      AcpClientOptions,
      "command" | "args" | "cwd" | "requestTimeoutMs" | "abortGraceMs"
    >
  > &
    Omit<
      AcpClientOptions,
      "command" | "args" | "cwd" | "requestTimeoutMs" | "abortGraceMs"
    >;

  private readonly child: AgentProcess;
  private readonly pending = new Map<JsonRpcId, PendingRequest>();
  /**
   * Client-tool requests handed to `onClientTool` as deferred. Tracked so a
   * second settle is a no-op and teardown can fail them instead of leaving an
   * agent waiting on an answer that will never come.
   */
  private readonly deferred = new Map<JsonRpcId, { method: string }>();
  private closing?: Promise<void>;
  private nextId = 1;
  private settled = false;
  private disposed = false;

  constructor(options: AcpClientOptions) {
    this.options = {
      ...options,
      command: resolveCommand(options.command),
      args: options.args ?? [],
      cwd: options.cwd,
      // Explicit `undefined` must not erase the defaults a spread would overwrite.
      requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      abortGraceMs: options.abortGraceMs ?? DEFAULT_ABORT_GRACE_MS,
    };

    this.child = startAgentProcess(this.options.command, this.options.args, {
      cwd: this.options.cwd,
      env: this.options.env ?? process.env,
      stderrTailBytes: STDERR_TAIL_BYTES,
      onStderr: this.options.onStderr,
    });

    void this.readStdout();
    void this.child.closed.then(({ code, error, signal }) => {
      if (error) {
        this.settleAll(
          new AcpError(
            `could not start "${this.options.command}": ${error.message}`,
          ),
        );
      } else {
        this.settleAll(
          new AcpConnectionLostError(
            `agent exited before answering (code ${code ?? "null"}, ` +
              `signal ${signal ?? "none"})${this.describeStderr()}`,
          ),
        );
      }
    });
  }

  /** Errors from the last stderr burst, appended to transport failures. */
  private describeStderr(): string {
    const tail = this.child.stderrTail().trim();
    return tail ? `: ${keepTail(tail, 600)}` : "";
  }

  async initialize(
    clientInfo: AcpImplementation,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<AcpInitializeResult> {
    return this.request<AcpInitializeResult>(
      AGENT_METHODS.initialize,
      {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: this.describeCapabilities(),
        clientInfo,
      },
      { ...options, timeoutMs: options.timeoutMs ?? resolveInitTimeoutMs() },
    );
  }

  /**
   * The `clientCapabilities` block, holding only what this client can serve.
   *
   * Agents gate delegation on these flags, so advertising a capability without
   * a handler would hand the agent work this client cannot do. Keys are omitted
   * rather than sent as `false` when nothing is advertised: an empty object is
   * what "uses its own tools" looks like on the wire.
   */
  private describeCapabilities(): Record<string, unknown> {
    const capabilities = this.options.capabilities;
    if (!capabilities) {
      return {};
    }
    const fs: Record<string, boolean> = {};
    if (capabilities.fs?.readTextFile) {
      fs.readTextFile = true;
    }
    if (capabilities.fs?.writeTextFile) {
      fs.writeTextFile = true;
    }
    const described: Record<string, unknown> = {};
    if (Object.keys(fs).length > 0) {
      described.fs = fs;
    }
    if (capabilities.terminal) {
      described.terminal = true;
    }
    if (capabilities._meta && Object.keys(capabilities._meta).length > 0) {
      described._meta = { ...capabilities._meta };
    }
    return described;
  }

  async authenticate(
    methodId: string,
    meta?: Record<string, unknown>,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<AcpAuthenticateResult> {
    const params: Record<string, unknown> = { methodId };
    if (meta && Object.keys(meta).length > 0) {
      params._meta = meta;
    }
    const result = await this.request<AcpAuthenticateResult | null | undefined>(
      AGENT_METHODS.authenticate,
      params,
      options,
    );
    return result ?? {};
  }

  /** Read Vibe's auth status via `_auth/status`, or `undefined` when unsupported. */
  async readAuthStatus(
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<AcpAuthStatus | undefined> {
    try {
      const raw = await this.request<
        Record<string, unknown> | null | undefined
      >(AGENT_METHODS.authStatus, {}, options);
      if (
        !raw ||
        typeof raw !== "object" ||
        typeof raw.authenticated !== "boolean"
      ) {
        return undefined;
      }
      return {
        authenticated: raw.authenticated,
        authState:
          typeof raw.authState === "string" ? raw.authState : undefined,
        signOutAvailable:
          typeof raw.signOutAvailable === "boolean"
            ? raw.signOutAvailable
            : undefined,
        customDomain:
          typeof raw.customDomain === "string" ? raw.customDomain : null,
        customDomainLocked:
          typeof raw.customDomainLocked === "boolean"
            ? raw.customDomainLocked
            : undefined,
        configError:
          typeof raw.configError === "string" ? raw.configError : null,
      };
    } catch (error) {
      if (isMethodNotFound(error)) {
        return undefined;
      }
      throw error;
    }
  }

  /** Read Vibe's signed-in user/workspace identity via `_identity/read`, or `undefined` when unsupported. */
  async readIdentity(
    sessionId: string,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<AcpIdentity | undefined> {
    try {
      const raw = await this.request<
        Record<string, unknown> | null | undefined
      >(AGENT_METHODS.identityRead, { sessionId }, options);
      return parseIdentity(raw);
    } catch (error) {
      if (isMethodNotFound(error)) {
        return undefined;
      }
      throw error;
    }
  }

  /** Read Vibe's account plan, key preview, and monthly budget via `_account/read`, or `undefined` when unsupported. */
  async readAccount(
    sessionId: string,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<AcpAccount | undefined> {
    try {
      const raw = await this.request<
        Record<string, unknown> | null | undefined
      >(AGENT_METHODS.accountRead, { sessionId }, options);
      return parseAccount(raw);
    } catch (error) {
      if (isMethodNotFound(error)) {
        return undefined;
      }
      throw error;
    }
  }

  async newSession(
    cwd: string,
    options: {
      signal?: AbortSignal;
      timeoutMs?: number;
      mcpServers?: AcpMcpServer[];
    } = {},
  ): Promise<AcpSessionNewResult> {
    return this.request<AcpSessionNewResult>(
      AGENT_METHODS.newSession,
      { cwd, mcpServers: options.mcpServers ?? [] },
      options,
    );
  }

  /** Resume a persisted session when the agent advertised `loadSession`. */
  async loadSession(
    cwd: string,
    sessionId: string,
    options: {
      signal?: AbortSignal;
      timeoutMs?: number;
      mcpServers?: AcpMcpServer[];
    } = {},
  ): Promise<AcpSessionLoadResult> {
    return this.request<AcpSessionLoadResult>(
      AGENT_METHODS.loadSession,
      { cwd, sessionId, mcpServers: options.mcpServers ?? [] },
      options,
    );
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string | boolean,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<AcpConfigOption[] | undefined> {
    const result = await this.request<{ configOptions?: AcpConfigOption[] }>(
      AGENT_METHODS.setConfigOption,
      // `type` describes the value's shape, not the option kind: ACP defines
      // "boolean" and "id" (id is the default for string values), and agents must
      // reject anything else with -32602.
      {
        sessionId,
        configId,
        value,
        type: typeof value === "boolean" ? "boolean" : "id",
      },
      options,
    );
    return result?.configOptions;
  }

  /** For agents that expose modes only through the dedicated session method. */
  async setSessionMode(
    sessionId: string,
    modeId: string,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<void> {
    await this.request<unknown>(
      AGENT_METHODS.setSessionMode,
      { sessionId, modeId },
      options,
    );
  }

  /**
   * Send one prompt and wait for the turn to finish. An abort sends
   * `session/cancel` and gives the agent `abortGraceMs` to stop cleanly; if it
   * answers with `stopReason: cancelled` the caller sees a normal result.
   */
  async prompt(
    sessionId: string,
    content: string | readonly AcpContentBlock[],
    options: {
      signal?: AbortSignal;
      timeoutMs?: number;
      maxTimeoutMs?: number;
      /** Called synchronously when this prompt settles, before its promise reactions. */
      onSettled?: (cancelRequested: boolean) => void;
    } = {},
  ): Promise<AcpPromptResult> {
    const maxTimeoutMs =
      options.maxTimeoutMs !== undefined
        ? options.maxTimeoutMs
        : resolvePromptMaxTimeoutMs(options.timeoutMs);
    return this.request<AcpPromptResult>(
      AGENT_METHODS.prompt,
      {
        sessionId,
        prompt:
          typeof content === "string"
            ? [{ type: "text", text: content }]
            : content,
      },
      {
        signal: options.signal,
        timeoutMs: options.timeoutMs,
        maxTimeoutMs,
        onSettled: options.onSettled,
        cancelMethod: AGENT_METHODS.cancel,
        cancelParams: { sessionId },
        resetOnActivity: true,
        activitySessionId: sessionId,
      },
    );
  }

  async closeSession(sessionId: string): Promise<void> {
    // Best effort and short: teardown must not wait on an agent that is already
    // wedged, since dispose() can kill it.
    await this.request<unknown>(
      AGENT_METHODS.closeSession,
      { sessionId },
      { timeoutMs: 5_000 },
    );
  }

  /**
   * Stop the inactivity deadline of the prompt in flight on `sessionId` and
   * return a function that resumes it.
   *
   * An agent blocked on a client-tool request — or on the human answering one of
   * its permission requests — is waiting on this client, not going quiet. Judging
   * that wait by the prompt's activity clock kills a turn that is behaving
   * exactly as designed, so the caller stops the clock for as long as it owns the
   * wait. The hard ceiling stays armed throughout: whoever pauses the clock is
   * still bounded, and the returned function re-arms the clock from scratch.
   *
   * Pauses nest, and resuming twice is a no-op.
   */
  pausePromptInactivity(sessionId: string): () => void {
    for (const [id, pending] of this.pending) {
      if (pending.activitySessionId !== sessionId) {
        continue;
      }
      const arm = pending.armActivityTimer;
      if (!arm) {
        continue;
      }

      pending.activityPauses = (pending.activityPauses ?? 0) + 1;
      if (pending.activityPauses === 1) {
        if (pending.timer) {
          clearTimeout(pending.timer);
        }
        pending.timer = undefined;
        // Activity must not re-arm it behind the caller's back either.
        pending.resetTimer = undefined;
      }

      let released = false;
      return () => {
        if (released) {
          return;
        }
        released = true;
        pending.activityPauses = Math.max(0, (pending.activityPauses ?? 0) - 1);
        if (pending.activityPauses > 0) {
          return;
        }
        // The prompt settled, or cancellation owns the timers now.
        if (this.pending.get(id) !== pending || pending.abortGraceTimer) {
          return;
        }
        pending.resetTimer = arm;
        arm();
      };
    }
    return () => undefined;
  }

  /** Current stderr tail, for diagnostics after a failure. */
  getStderr(): string {
    return this.child.stderrTail();
  }

  async request<T>(
    method: string,
    params: unknown,
    options: RequestOptions = {},
  ): Promise<T> {
    if (this.settled) {
      throw new AcpConnectionLostError(
        `cannot send ${method}: connection is closed`,
      );
    }
    if (options.signal?.aborted) {
      throw new AcpAbortError(method);
    }

    const id = this.nextId++;
    const timeoutMs = options.timeoutMs ?? this.options.requestTimeoutMs;

    return new Promise<T>((resolve, reject) => {
      let isSettled = false;
      const pending: PendingRequest = {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        activitySessionId: options.activitySessionId,
        onSettled: options.onSettled,
      };

      const settle = (fn: () => void) => {
        if (isSettled) {
          return;
        }
        isSettled = true;
        this.clearPending(id, pending);
        fn();
      };

      const onWriteFailure = (error: Error) => {
        // A very fast response may settle before the write callback. Do not
        // replace it, or interfere with a later request, with a stale error.
        if (this.pending.get(id) === pending) {
          settle(() => reject(error));
        }
      };

      const armTimer = () => {
        if (pending.timer) {
          clearTimeout(pending.timer);
        }
        if (isSettled || timeoutMs <= 0 || pending.abortGraceTimer) {
          return;
        }
        pending.timer = setTimeout(() => {
          debugLog("acp.timeout", { method, timeoutMs });
          settle(() => reject(new AcpTimeoutError(method, timeoutMs)));
        }, timeoutMs);
        pending.timer.unref?.();
      };

      const maxTimeoutMs = options.maxTimeoutMs ?? 0;

      if (timeoutMs > 0) {
        if (options.resetOnActivity) {
          pending.resetTimer = armTimer;
          pending.armActivityTimer = armTimer;
        }
        armTimer();
      }
      if (options.resetOnActivity && maxTimeoutMs > 0) {
        pending.maxTimer = setTimeout(() => {
          debugLog("acp.timeout.max", { method, timeoutMs: maxTimeoutMs });
          settle(() =>
            reject(new AcpTimeoutError(method, maxTimeoutMs, "hard-cap")),
          );
        }, maxTimeoutMs);
        pending.maxTimer.unref?.();
      }

      if (options.signal) {
        const onAbort = () => {
          pending.cancelRequested = true;
          // Without a cancel notification the agent cannot acknowledge anything,
          // so a grace window would only delay the caller.
          if (!options.cancelMethod) {
            settle(() => reject(new AcpAbortError(method)));
            return;
          }
          // After cancellation starts, only the grace window should time out
          // this request; the original deadline can no longer win the race.
          if (pending.timer) {
            clearTimeout(pending.timer);
          }
          if (pending.maxTimer) {
            clearTimeout(pending.maxTimer);
          }
          pending.timer = undefined;
          pending.maxTimer = undefined;
          pending.resetTimer = undefined;
          void this.send({
            jsonrpc: "2.0",
            method: options.cancelMethod,
            params: options.cancelParams,
          }).catch(onWriteFailure);
          pending.abortGraceTimer = setTimeout(() => {
            settle(() => reject(new AcpAbortError(method)));
          }, this.options.abortGraceMs);
          pending.abortGraceTimer.unref?.();
        };
        options.signal.addEventListener("abort", onAbort, { once: true });
        pending.cleanup = () =>
          options.signal?.removeEventListener("abort", onAbort);
      }

      this.pending.set(id, pending);
      void this.send({ jsonrpc: "2.0", id, method, params }).catch(
        onWriteFailure,
      );
    });
  }

  dispose(): Promise<void> {
    return this.stopConnection(true);
  }

  private stopConnection(graceful: boolean): Promise<void> {
    this.disposed = true;
    if (this.closing) {
      if (!graceful) {
        void this.child
          .stop({ graceful: false, killWaitMs: TERMINATE_GRACE_MS })
          .catch(() => {});
      }
      return this.closing;
    }
    return (this.closing = this.child
      .stop({
        graceful,
        graceMs: TERMINATE_GRACE_MS,
        killWaitMs: TERMINATE_GRACE_MS,
      })
      .then(
        () => undefined,
        () => {
          debugLog("acp.stop.failed", {});
        },
      )
      .finally(() => this.settleAll(new AcpError("connection disposed"))));
  }

  private async send(message: Record<string, unknown>): Promise<void> {
    if (this.settled || this.disposed) {
      throw new AcpConnectionLostError(
        `cannot send ${String(message.method ?? "response")}: connection is closed`,
      );
    }
    try {
      await this.child.write(message);
    } catch (error) {
      // `closed` supplies better diagnostics for spontaneous exits. Tear
      // down centrally if the pipe is already gone, rather than retrying it.
      if (!this.child.writable && !this.settled) {
        await this.stopConnection(false);
      }
      throw new AcpError(`write to agent failed: ${(error as Error).message}`);
    }
  }

  /**
   * Read JSON-RPC frames until the agent closes stdout.
   *
   * Framing, the byte limit, and UTF-8 reassembly across chunk boundaries
   * belong to the runtime reader. This method owns what a frame means and what a
   * framing failure costs: an oversized frame is a bug or a runaway agent, so no
   * later frame can be trusted to belong to this connection.
   */
  private async readStdout(): Promise<void> {
    try {
      for await (const line of readFrames(this.child.stdout, {
        maxFrameBytes: MAX_FRAME_BYTES,
      })) {
        if (this.settled || this.disposed) {
          return;
        }
        this.onLine(line);
      }
    } catch (error) {
      if (this.settled || this.disposed) {
        return;
      }
      this.settleAll(
        new AcpError(
          error instanceof FrameTooLargeError
            ? "agent sent an oversized frame; dropping the connection"
            : `could not read the agent's output: ${(error as Error).message}`,
        ),
      );
      void this.stopConnection(false);
    }
  }

  private onLine(line: string): void {
    if (!line.trim()) {
      return;
    }
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      // Agents occasionally print diagnostics on stdout. Ignore unusable lines
      // rather than failing a turn over them.
      return;
    }
    if (!message || typeof message !== "object") {
      return;
    }

    const hasId =
      "id" in message && message.id !== null && message.id !== undefined;
    const method =
      typeof message.method === "string" ? message.method : undefined;

    if (method && hasId) {
      void this.onIncomingRequest(
        message.id as JsonRpcId,
        method,
        message.params,
      );
      return;
    }
    if (method) {
      this.onNotification(method, message.params);
      return;
    }
    if (hasId) {
      this.onResponse(message.id as JsonRpcId, message);
    }
  }

  private onResponse(id: JsonRpcId, message: Record<string, unknown>): void {
    const pending = this.pending.get(id);
    if (!pending) {
      return;
    }
    this.clearPending(id, pending);

    const error = message.error as
      { code?: number; message?: string; data?: unknown } | undefined;
    if (error) {
      pending.reject(
        new AcpError(
          error.message ?? `${pending.method} failed`,
          error.code,
          error.data,
        ),
      );
      return;
    }
    pending.resolve(message.result);
  }

  private onNotification(method: string, params: unknown): void {
    if (method === CLIENT_METHODS.sessionRetrying) {
      const payload = params as Partial<AcpSessionRetrying> | undefined;
      if (
        typeof payload?.sessionId !== "string" ||
        !payload.sessionId ||
        typeof payload.category !== "string" ||
        !payload.category ||
        typeof payload.detail !== "string"
      ) {
        return;
      }
      this.touchActivity(payload.sessionId);
      this.options.onSessionRetrying?.({
        sessionId: payload.sessionId,
        category: payload.category,
        detail: payload.detail,
      });
      return;
    }
    if (method !== CLIENT_METHODS.sessionUpdate) {
      return;
    }
    const payload = params as
      { sessionId?: string; update?: AcpSessionUpdate } | undefined;
    if (!payload?.sessionId || !payload.update) {
      return;
    }
    this.touchActivity(payload.sessionId);
    this.options.onSessionUpdate?.(payload.sessionId, payload.update);
  }

  private async onIncomingRequest(
    id: JsonRpcId,
    method: string,
    params: unknown,
  ): Promise<void> {
    if (method === CLIENT_METHODS.requestPermission) {
      this.touchActivity(
        (params as AcpPermissionRequest | undefined)?.sessionId,
      );
      let outcome: AcpPermissionOutcome = { outcome: "cancelled" };
      try {
        const request = params as AcpPermissionRequest;
        outcome =
          (await this.options.onPermissionRequest?.(request)) ?? outcome;
      } catch {
        // A failing policy must deny, never hang the agent.
        outcome = { outcome: "cancelled" };
      }
      this.respond(id, { outcome });
      return;
    }

    if (isClientToolMethod(method)) {
      this.touchActivity(
        (params as { sessionId?: string } | undefined)?.sessionId,
      );
      await this.onClientToolRequest(id, method, params);
      return;
    }

    // Elicitation and MCP were not advertised, so a well-behaved agent never
    // asks. Refusing keeps a misbehaving one from borrowing this client's
    // authority.
    this.respondError(id, -32601, `${method} is not supported by this client`);
  }

  private async onClientToolRequest(
    id: JsonRpcId,
    method: string,
    params: unknown,
  ): Promise<void> {
    const handler = this.options.onClientTool;
    if (!handler) {
      this.respondError(
        id,
        -32601,
        `${method} is not supported by this client`,
      );
      return;
    }

    // Register before calling the handler: it may settle synchronously, and a
    // late settle after teardown must be a no-op rather than a write to a dead pipe.
    this.deferred.set(id, { method });
    const request: DeferredClientRequest = {
      id,
      method,
      settle: (result) => {
        if (!this.takeDeferred(id)) {
          return;
        }
        this.respond(id, result);
      },
      fail: (message, code = -32603) => {
        if (!this.takeDeferred(id)) {
          return;
        }
        this.respondError(id, code, message);
      },
    };

    let outcome: ClientToolOutcome;
    try {
      outcome = await handler({ method, params, deferred: request });
    } catch (error) {
      // A throwing handler is a bug, not an instruction to hang the agent.
      request.fail(error instanceof Error ? error.message : String(error));
      return;
    }

    // Ownership taken for later: the handler answers through `deferred`.
    if (outcome === "deferred") {
      return;
    }
    if (!this.takeDeferred(id)) {
      // Already settled through `deferred`, so a return value is redundant.
      return;
    }
    if (!outcome) {
      this.respondError(
        id,
        -32601,
        `${method} is not supported by this client`,
      );
      return;
    }
    if ("error" in outcome) {
      this.respondError(id, outcome.error.code, outcome.error.message);
      return;
    }
    this.respond(id, outcome.result);
  }

  /** Removes a deferred request, reporting whether the caller now owns it. */
  private takeDeferred(id: JsonRpcId): boolean {
    return this.deferred.delete(id);
  }

  private sendResponse(message: Record<string, unknown>): void {
    void this.send(message).catch((error: Error) => {
      if (this.settled || this.disposed) {
        return;
      }
      // With an unanswered client callback, the running prompt cannot recover.
      this.settleAll(error);
      void this.stopConnection(false);
    });
  }

  private respond(id: JsonRpcId, result: unknown): void {
    this.sendResponse({ jsonrpc: "2.0", id, result });
  }

  private respondError(id: JsonRpcId, code: number, message: string): void {
    this.sendResponse({ jsonrpc: "2.0", id, error: { code, message } });
  }

  private touchActivity(sessionId?: string): void {
    if (!sessionId) {
      return;
    }
    for (const pending of this.pending.values()) {
      if (pending.activitySessionId === sessionId) {
        pending.resetTimer?.();
      }
    }
  }

  private clearPending(id: JsonRpcId, pending: PendingRequest): void {
    const onSettled = pending.onSettled;
    const cancelRequested = pending.cancelRequested === true;
    this.pending.delete(id);
    if (pending.timer) {
      clearTimeout(pending.timer);
    }
    if (pending.maxTimer) {
      clearTimeout(pending.maxTimer);
    }
    if (pending.abortGraceTimer) {
      clearTimeout(pending.abortGraceTimer);
    }
    pending.cleanup?.();
    pending.timer = undefined;
    pending.maxTimer = undefined;
    pending.abortGraceTimer = undefined;
    pending.cleanup = undefined;
    pending.resetTimer = undefined;
    pending.armActivityTimer = undefined;
    pending.activityPauses = undefined;
    pending.onSettled = undefined;
    pending.cancelRequested = undefined;
    if (onSettled) {
      try {
        onSettled(cancelRequested);
      } catch {
        // Observability must not prevent the request's own resolution.
        debugLog("acp.settled-callback.failed", { method: pending.method });
      }
    }
  }

  private settleAll(error: Error): void {
    this.settled = true;
    const entries = [...this.pending.entries()];
    for (const [id, pending] of entries) {
      this.clearPending(id, pending);
      pending.reject(error);
    }
    // Drop deferred requests: the agent is gone, so nothing can consume an
    // answer, and a late settle must not write to a closed pipe.
    this.deferred.clear();
  }
}

function isClientToolMethod(method: string): boolean {
  return (
    method === CLIENT_METHODS.fsReadTextFile ||
    method === CLIENT_METHODS.fsWriteTextFile ||
    method === CLIENT_METHODS.terminalCreate ||
    method === CLIENT_METHODS.terminalOutput ||
    method === CLIENT_METHODS.terminalWaitForExit ||
    method === CLIENT_METHODS.terminalKill ||
    method === CLIENT_METHODS.terminalRelease
  );
}

function keepTail(text: string, limit: number): string {
  if (text.length <= limit) {
    return text;
  }
  return text.slice(text.length - limit);
}

function isMethodNotFound(error: unknown): boolean {
  return error instanceof AcpError && error.code === -32601;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function parseEntity(raw: unknown): { id: string; name: string } | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const id = asString(obj.id);
  const name = asString(obj.name);
  if (!id || !name) {
    return null;
  }
  return { id, name };
}

function parseIdentity(raw: unknown): AcpIdentity | undefined {
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const id = asString(obj.id);
  if (!id) {
    return undefined;
  }
  return {
    id,
    email: asString(obj.email) ?? null,
    firstName: asString(obj.first_name ?? obj.firstName) ?? null,
    lastName: asString(obj.last_name ?? obj.lastName) ?? null,
    workspace: parseEntity(obj.workspace),
    organization: parseEntity(obj.organization),
  };
}

function parseAccount(raw: unknown): AcpAccount | undefined {
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const status = asString(obj.status);
  if (!status) {
    return undefined;
  }

  const rawPlan =
    obj.plan && typeof obj.plan === "object"
      ? (obj.plan as Record<string, unknown>)
      : undefined;
  const planKind = rawPlan ? asString(rawPlan.kind) : undefined;
  const planName = rawPlan ? asString(rawPlan.name) : undefined;
  const plan =
    planKind && planName
      ? {
          kind: planKind,
          name: planName,
          title: asString(rawPlan?.title) ?? null,
        }
      : null;

  const rawKeyValue = obj.api_key ?? obj.apiKey;
  const rawKey =
    rawKeyValue && typeof rawKeyValue === "object"
      ? (rawKeyValue as Record<string, unknown>)
      : undefined;
  const keyPreview = rawKey ? asString(rawKey.preview) : undefined;
  const keyScope = rawKey ? asString(rawKey.scope) : undefined;
  const apiKey =
    keyPreview && keyScope
      ? {
          preview: keyPreview,
          scope: keyScope,
          accessScope:
            asString(rawKey?.access_scope ?? rawKey?.accessScope) ?? null,
        }
      : null;

  const rawBudget =
    obj.budget && typeof obj.budget === "object"
      ? (obj.budget as Record<string, unknown>)
      : undefined;
  const usagePct = rawBudget
    ? (rawBudget.usage_percentage ?? rawBudget.usagePercentage)
    : undefined;
  const budget =
    typeof usagePct === "number" && Number.isFinite(usagePct)
      ? {
          usagePercentage: usagePct,
          resetAt: asString(rawBudget?.reset_at ?? rawBudget?.resetAt) ?? null,
          paygEnabled: Boolean(
            rawBudget?.payg_enabled ?? rawBudget?.paygEnabled,
          ),
        }
      : null;

  return { status, plan, apiKey, budget };
}
