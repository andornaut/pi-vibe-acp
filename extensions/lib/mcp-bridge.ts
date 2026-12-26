/**
 * Loopback MCP bridge that exposes Pi's active tools to Vibe.
 *
 * Vibe 3.2.x ignores ACP client file/terminal delegation, but its ACP
 * `session/new` accepts `mcpServers` and projects them into the session. This
 * server lives in the extension process, binds to 127.0.0.1 with a per-bridge
 * token, and turns a bridged tool call into a parked request so the provider
 * can emit a real Pi toolCall and resume the Vibe turn with Pi's result.
 */

import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";

import { debugLog } from "./debug.js";
import { McpServer, StreamableHTTPServerTransport } from "./mcp-transport.js";
import type { AcpContentBlock, AcpImageContent } from "./protocol.js";
import { type BridgeToolDef, POLL_TOOL_NAME } from "./provider-tools.js";

export const BRIDGE_SERVER_NAME = "pi";
export const BRIDGE_TOKEN_HEADER = "x-pi-bridge-token";
const VIBE_POLL_TOOL_NAME =
  `the "${POLL_TOOL_NAME}" tool of the "${BRIDGE_SERVER_NAME}" MCP server ` +
  `(mcp_${BRIDGE_SERVER_NAME}.${POLL_TOOL_NAME} or ${BRIDGE_SERVER_NAME}_${POLL_TOOL_NAME})`;
const BRIDGE_PATH = "/mcp";
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_RESULT_CHARS = 64_000;
export const DEFAULT_ESCALATE_AFTER_MS = 45_000;
export const DEFAULT_POLL_WAIT_MS = 45_000;

export interface BridgePark {
  callId: string;
  toolName: string;
  args: Record<string, unknown>;
}

export interface BridgeToolResult {
  text: string;
  /** Validated inline images accompanying the established text render. */
  images?: readonly AcpImageContent[];
  isError: boolean;
}

export type BridgeParkHandler = (park: BridgePark) => boolean;

export interface AcpMcpServerDescriptor {
  name: string;
  url: string;
  type: "http";
  headers: Array<{ name: string; value: string }>;
}

export interface PiMcpBridgeHandle {
  descriptor: AcpMcpServerDescriptor;
  /** MCP names this bridge serves, including the poll tool. */
  toolNames: readonly string[];
  setParkHandler: (handler: BridgeParkHandler | undefined) => void;
  completePark: (callId: string, result: BridgeToolResult) => boolean;
  failAll: (message: string) => void;
  close: () => Promise<void>;
}

export interface StartPiMcpBridgeOptions {
  tools: readonly BridgeToolDef[];
  escalateAfterMs?: number;
  pollWaitMs?: number;
  /** Called when a bridged tool result exceeds `MAX_RESULT_CHARS` and is truncated. */
  onResultTruncated?: (info: {
    tool: string;
    chars: number;
    limit: number;
  }) => void;
}

/**
 * The bridge tool a Vibe tool title names, if any.
 *
 * Vibe titles MCP calls by server and tool. The ACP harness has used both
 * `pi_<tool>` and `mcp_pi.<tool>`; only exact names this bridge serves match,
 * so a native Vibe tool can never pass as one.
 */
export function bridgeToolFromTitle(
  title: string | undefined,
  toolNames: readonly string[],
): string | undefined {
  const value = title?.trim();
  if (!value) {
    return undefined;
  }
  for (const prefix of [
    `mcp_${BRIDGE_SERVER_NAME}.`,
    `${BRIDGE_SERVER_NAME}_`,
  ]) {
    if (!value.startsWith(prefix)) {
      continue;
    }
    const name = value.slice(prefix.length);
    if (toolNames.includes(name)) {
      return name;
    }
  }
  return undefined;
}

function truncateResult(
  text: string,
  tool: string,
  onTruncated?: (info: { tool: string; chars: number; limit: number }) => void,
): string {
  if (text.length <= MAX_RESULT_CHARS) {
    return text;
  }
  onTruncated?.({ tool, chars: text.length, limit: MAX_RESULT_CHARS });
  const head = Math.floor(MAX_RESULT_CHARS * 0.7);
  const tail = MAX_RESULT_CHARS - head - 80;
  return (
    `${text.slice(0, head)}\n\n[bridge result truncated: ${text.length - MAX_RESULT_CHARS} chars ` +
    `dropped]\n\n${text.slice(-tail)}`
  );
}

function toolText(
  text: string,
  isError = false,
): { content: AcpContentBlock[]; isError?: boolean } {
  return {
    content: [{ type: "text", text }],
    ...(isError ? { isError: true } : {}),
  };
}

function toolResult(
  result: BridgeToolResult,
  tool: string,
  onTruncated?: (info: { tool: string; chars: number; limit: number }) => void,
): { content: AcpContentBlock[]; isError?: boolean } {
  return {
    content: [
      { type: "text", text: truncateResult(result.text, tool, onTruncated) },
      ...(result.images ?? []),
    ],
    ...(result.isError ? { isError: true } : {}),
  };
}

function readBoundedBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    const finish = (value: unknown) => {
      if (done) {
        return;
      }
      done = true;
      resolve(value);
    };
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        finish(undefined);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) {
        finish(undefined);
        return;
      }
      try {
        finish(JSON.parse(text));
      } catch {
        finish(undefined);
      }
    });
    req.on("error", () => finish(undefined));
  });
}

function containsInitialize(body: unknown): boolean {
  const items = Array.isArray(body) ? body : [body];
  return items.some(
    (item) =>
      typeof item === "object" &&
      item !== null &&
      (item as { method?: unknown }).method === "initialize",
  );
}

export async function startPiMcpBridge(
  options: StartPiMcpBridgeOptions,
): Promise<PiMcpBridgeHandle> {
  const token = randomBytes(32).toString("hex");
  const escalateAfterMs = options.escalateAfterMs ?? DEFAULT_ESCALATE_AFTER_MS;
  const pollWaitMs = options.pollWaitMs ?? DEFAULT_POLL_WAIT_MS;
  const tools = [...options.tools];

  let parkHandler: BridgeParkHandler | undefined;
  const parks = new Map<string, (result: BridgeToolResult) => void>();
  const escalations = new Map<
    string,
    { name: string; result?: BridgeToolResult; wakePoll?: () => void }
  >();

  interface BridgeSession {
    transport: StreamableHTTPServerTransport;
    server: McpServer;
  }
  const sessions = new Map<string, BridgeSession>();
  let closing = false;

  const advertisedTools = () => [
    ...tools.map((tool) => ({
      name: tool.name,
      description:
        `${tool.description} (Pi tool: runs inside Pi with Pi's permissions and rendering. Long calls ` +
        `over ${Math.round(escalateAfterMs / 1000)}s return STILL RUNNING; fetch the result with ` +
        `${VIBE_POLL_TOOL_NAME}.)`,
      inputSchema: tool.inputSchema,
    })),
    {
      name: POLL_TOOL_NAME,
      description:
        "Wait briefly for the result of a bridged Pi tool call that returned STILL RUNNING.",
      inputSchema: {
        type: "object",
        properties: {
          callId: {
            type: "string",
            description: "Call ID returned in the STILL RUNNING message.",
          },
        },
        required: ["callId"],
      },
    },
  ];

  const createSession = (): BridgeSession => {
    const server = new McpServer(
      { name: "pi-vibe-bridge", version: "1" },
      { capabilities: { tools: {} } },
    );
    server.setToolListHandler(() => ({ tools: advertisedTools() }));
    server.setToolCallHandler(async (request, signal) => {
      try {
        const name = request.params.name;
        const args = (request.params.arguments ?? {}) as Record<
          string,
          unknown
        >;
        if (name === POLL_TOOL_NAME) {
          const callId = typeof args.callId === "string" ? args.callId : "";
          if (!callId) {
            return toolText("Error: 'callId' argument is required.", true);
          }
          const record = escalations.get(callId);
          debugLog("bridge.poll", {
            callId,
            known: Boolean(record),
            ready: Boolean(record?.result),
          });
          if (!record) {
            return toolText(
              `Error: no escalated bridge call "${callId}". It either finished synchronously or the callId is invalid.`,
              true,
            );
          }
          if (record.wakePoll) {
            return toolText(
              `A poll for callId ${callId} is already waiting.`,
              true,
            );
          }
          if (!record.result) {
            await new Promise<void>((resolve) => {
              const wake = () => {
                clearTimeout(timer);
                signal.removeEventListener("abort", wake);
                resolve();
              };
              const timer = setTimeout(wake, pollWaitMs);
              record.wakePoll = wake;
              signal.addEventListener("abort", wake, { once: true });
              if (signal.aborted) {
                wake();
              }
            });
            // eslint-disable-next-line require-atomic-updates -- Only the current poll sets this field.
            record.wakePoll = undefined;
          }
          if (signal.aborted) {
            return toolText("MCP poll closed.", true);
          }
          if (!record.result) {
            return toolText(
              `STILL RUNNING: Pi tool "${record.name}" (callId ${callId}) has not finished yet. Poll again.`,
              false,
            );
          }
          escalations.delete(callId);
          debugLog("bridge.poll.result", {
            callId,
            isError: record.result.isError,
          });
          return toolResult(
            record.result,
            record.name,
            options.onResultTruncated,
          );
        }

        const bridged = tools.find((tool) => tool.name === name);
        if (!bridged) {
          return toolText(`Unknown tool: ${name}`, true);
        }
        const callArgs =
          args && typeof args === "object" && !Array.isArray(args)
            ? (args as Record<string, unknown>)
            : {};
        const callId = randomUUID();
        const handler = parkHandler;
        debugLog("bridge.call", {
          callId,
          tool: bridged.piName,
          accepting: Boolean(handler),
        });
        if (!handler) {
          return toolText(
            "Pi tool bridge is not awaiting calls right now; retry shortly.",
            true,
          );
        }

        let escalateTimer: NodeJS.Timeout | undefined;
        let didEscalate = false;
        let settled = false;
        const parked = await new Promise<BridgeToolResult | undefined>(
          (resolve) => {
            const onAbort = () => {
              if (settled || didEscalate) {
                return;
              }
              settled = true;
              if (escalateTimer) {
                clearTimeout(escalateTimer);
              }
              parks.delete(callId);
              resolve({ text: "MCP tool call closed.", isError: true });
            };
            parks.set(callId, (res) => {
              settled = true;
              if (escalateTimer) {
                clearTimeout(escalateTimer);
              }
              signal.removeEventListener("abort", onAbort);
              if (didEscalate) {
                const record = escalations.get(callId);
                if (record) {
                  record.result = res;
                  record.wakePoll?.();
                }
              } else {
                resolve(res);
              }
            });
            let accepted: boolean;
            try {
              accepted = handler({
                callId,
                toolName: bridged.piName,
                args: callArgs,
              });
            } catch {
              accepted = false;
            }
            if (!accepted) {
              parks.delete(callId);
              resolve(undefined);
              return;
            }
            if (settled) {
              return;
            }
            if (signal.aborted) {
              onAbort();
              return;
            }
            signal.addEventListener("abort", onAbort, { once: true });
            escalateTimer = setTimeout(() => {
              didEscalate = true;
              signal.removeEventListener("abort", onAbort);
              debugLog("bridge.escalate", { callId, tool: bridged.piName });
              escalations.set(callId, { name: bridged.piName });
              resolve({
                text: [
                  `STILL RUNNING: the Pi tool "${bridged.piName}" is still running in Pi.`,
                  `Call ${VIBE_POLL_TOOL_NAME} with callId "${callId}" to wait for and fetch its result. Keep ` +
                    `polling until it finishes; do not end the turn or start unrelated work while Pi is running ` +
                    `this tool.`,
                ].join("\n"),
                isError: false,
              });
            }, escalateAfterMs);
            (escalateTimer as unknown as { unref?: () => void }).unref?.();
          },
        );
        if (!parked) {
          return toolText(
            "Pi turn is not awaiting tool calls; the call was not executed.",
            true,
          );
        }
        return toolResult(parked, bridged.piName, options.onResultTruncated);
      } catch (error) {
        return toolText(
          `Bridge tool failed: ${error instanceof Error ? error.message : String(error)}`,
          true,
        );
      }
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomBytes(16).toString("hex"),
      onsessioninitialized: (id) => {
        if (id) {
          sessions.set(id, created);
        }
      },
      onsessionclosed: (id) => {
        if (id) {
          sessions.delete(id);
        }
      },
    });
    const created: BridgeSession = { transport, server };
    void server.connect(transport);
    return created;
  };

  const isLoopbackHost = (req: IncomingMessage): boolean => {
    const raw = req.headers.host;
    if (!raw) {
      return true;
    }
    const host = raw.trim().toLowerCase();
    return (
      host === "127.0.0.1" ||
      host.startsWith("127.0.0.1:") ||
      host === "localhost" ||
      host.startsWith("localhost:") ||
      host === "[::1]" ||
      host.startsWith("[::1]:")
    );
  };

  const authorized = (req: IncomingMessage): boolean => {
    const supplied = String(req.headers[BRIDGE_TOKEN_HEADER] ?? "");
    const expected = Buffer.from(token);
    const actual = Buffer.from(supplied);
    return (
      actual.length === expected.length && timingSafeEqual(actual, expected)
    );
  };

  const handler = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    try {
      if (closing) {
        res.writeHead(503).end();
        return;
      }
      if (!isLoopbackHost(req)) {
        res.writeHead(403).end();
        return;
      }
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (pathname !== BRIDGE_PATH) {
        res.writeHead(404).end();
        return;
      }
      if (!authorized(req)) {
        res.writeHead(401).end();
        return;
      }
      if (req.method !== "POST" && req.method !== "DELETE") {
        res.writeHead(405, { Allow: "POST, DELETE" }).end();
        return;
      }
      const sessionHeader = String(req.headers["mcp-session-id"] ?? "");
      let body: unknown;
      if (req.method === "POST") {
        body = await readBoundedBody(req);
        if (body === undefined) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: null,
              error: { code: -32700, message: "invalid JSON body" },
            }),
          );
          return;
        }
      }

      let session = sessionHeader ? sessions.get(sessionHeader) : undefined;
      if (req.method === "POST" && !sessionHeader && containsInitialize(body)) {
        session = createSession();
        await session.transport.handleRequest(req, res, body);
        return;
      }
      if (!session && !sessionHeader && sessions.size === 1) {
        session = sessions.values().next().value as BridgeSession | undefined;
      }
      if (!session) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32001, message: "unknown MCP session" },
          }),
        );
        return;
      }
      if (req.method === "DELETE") {
        sessions.delete(sessionHeader);
        await session.transport.handleRequest(req, res);
        return;
      }
      await session.transport.handleRequest(req, res, body);
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32603,
              message: error instanceof Error ? error.message : "bridge error",
            },
          }),
        );
      } else {
        res.end();
      }
    }
  };

  const server: Server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Pi MCP bridge did not bind a TCP port");
  }

  return {
    descriptor: {
      name: BRIDGE_SERVER_NAME,
      type: "http",
      url: `http://127.0.0.1:${address.port}${BRIDGE_PATH}`,
      headers: [{ name: BRIDGE_TOKEN_HEADER, value: token }],
    },
    toolNames: [...tools.map((tool) => tool.name), POLL_TOOL_NAME],
    setParkHandler: (next) => {
      parkHandler = next;
    },
    completePark: (callId, result) => {
      const resolve = parks.get(callId);
      if (!resolve) {
        return false;
      }
      parks.delete(callId);
      resolve(result);
      return true;
    },
    failAll: (message) => {
      for (const [callId, resolve] of parks) {
        parks.delete(callId);
        const record = escalations.get(callId);
        if (record) {
          record.result = { text: message, isError: true };
          record.wakePoll?.();
        }
        resolve({ text: message, isError: true });
      }
    },
    close: async () => {
      closing = true;
      parkHandler = undefined;
      for (const [callId, resolve] of parks) {
        parks.delete(callId);
        resolve({ text: "Pi MCP bridge closed.", isError: true });
      }
      escalations.clear();
      await Promise.all(
        [...sessions.values()].map((session) =>
          session.transport.close().catch(() => undefined),
        ),
      );
      sessions.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}
