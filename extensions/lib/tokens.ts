import type { ImageContent, Message, TextContent } from "@earendil-works/pi-ai";

/** Same per-image allowance as Pi's own estimate. */
const IMAGE_CHARS = 4800;

function contentChars(
  content: string | readonly (TextContent | ImageContent)[],
): number {
  if (typeof content === "string") {
    return content.length;
  }
  return content.reduce(
    (sum, block) =>
      sum + (block.type === "text" ? block.text.length : IMAGE_CHARS),
    0,
  );
}

/**
 * Pi's four-characters-per-token estimate for one model message.
 *
 * Kept here instead of imported from the Pi CLI, so hosts without that package can use the provider.
 */
export function estimateTokens(message: Message): number {
  let chars = 0;
  if (message.role === "assistant") {
    for (const block of message.content) {
      if (block.type === "text") {
        chars += block.text.length;
      } else if (block.type === "thinking") {
        chars += block.thinking.length;
      } else if (block.type === "toolCall") {
        chars += block.name.length + JSON.stringify(block.arguments).length;
      }
    }
  } else {
    chars = contentChars(message.content);
    if (message.role === "system") {
      for (const section of Object.values(message.sections ?? {})) {
        chars += section?.length ?? 0;
      }
      if (message.toolsAdded) {
        chars += JSON.stringify(message.toolsAdded).length;
      }
    }
  }
  return Math.ceil(chars / 4);
}
