import {
  AcpConnectionLostError,
  AcpTimeoutError,
  PROMPT_MAX_TIMEOUT_ENV,
} from "./acp-client.js";
import { AGENT_METHODS } from "./protocol.js";

/** Failure with a message written for the model and the user, not a stack trace. */
export class VibeAcpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VibeAcpError";
  }
}

/** What a failed turn had been doing. */
export interface TurnErrorContext {
  /** The agent stage last reported, named in the message. */
  stage?: string;
  /** How long the agent had said nothing. */
  silentMs?: number;
}

/** The message for any failure. */
function describeFailure(
  error: unknown,
  authMethodCount: number,
  context: TurnErrorContext,
): string {
  if (error instanceof AcpTimeoutError) {
    switch (error.method) {
      case AGENT_METHODS.initialize:
      case AGENT_METHODS.newSession:
        return `${error.message}. Vibe startup stalled before the prompt was sent.`;
      case AGENT_METHODS.setConfigOption:
      case AGENT_METHODS.setSessionMode:
        return `${error.message}. Vibe did not finish applying its session settings.`;
      case AGENT_METHODS.prompt:
        if (error.kind === "hard-cap") {
          return `${error.message}. Split the task or raise ${PROMPT_MAX_TIMEOUT_ENV}.`;
        }
        break;
      default:
        return error.message;
    }
    // A deadline after a quiet interval needs the silence stated: the caller can
    // then distinguish a stuck agent from a legitimately slow model.
    const silent = context.silentMs;
    const quiet =
      silent !== undefined && silent > 0
        ? ` (no update from the agent for ${formatSilence(silent)}${
            context.stage ? ` after ${context.stage}` : ""
          })`
        : "";
    return (
      `${error.message}${quiet}. Nothing is coming from vibe-acp: stop the turn and retry. ` +
      "If the agent legitimately pauses longer between updates, raise timeoutSeconds."
    );
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/ENOENT|not found/i.test(message)) {
    return (
      `vibe-acp is not installed or not on PATH (${message}). Install Mistral Vibe ` +
      "(uv tool install mistral-vibe) or point VIBE_ACP_BIN at the binary."
    );
  }
  if (/auth|api key|sign in|credential|401/i.test(message)) {
    return `${message}. Vibe is not signed in: run "vibe --setup" once, or export MISTRAL_API_KEY.${
      authMethodCount > 0
        ? ` (agent advertised auth methods: ${authMethodCount})`
        : ""
    }`;
  }
  // Pi decides from the text alone, and "connection lost" is wording it retries.
  if (error instanceof AcpConnectionLostError) {
    return `Connection lost: ${message}`;
  }
  return message;
}

/**
 * The message Pi sees for a failed turn.
 *
 * Pi's classifier decides from this text whether to replay the turn, also when
 * the prompt was already sent. A replay can then repeat work Vibe had done.
 */
export function explainTurnError(
  error: unknown,
  authMethodCount: number,
  context: TurnErrorContext = {},
): Error {
  if (error instanceof VibeAcpError) {
    return error;
  }
  return new VibeAcpError(describeFailure(error, authMethodCount, context));
}

/** Format silence as `12s` or `3m20s`. */
function formatSilence(ms: number): string {
  const totalSeconds = Math.max(1, Math.round(ms / 1_000));
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds ? `${minutes}m${seconds}s` : `${minutes}m`;
}
