import type {
  ImageContent,
  Message,
  TextContent,
  ToolResultMessage,
} from "@earendil-works/pi-ai";

import type { AcpImageContent } from "./protocol.js";

/** Image forms Vibe's ACP boundary accepts. Other blocks keep their established text rendering. */
export const ACP_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);
/** Vibe limits encoded images to 10 MiB, which is 7.5 MiB after base64 decoding. */
export const MAX_ACP_IMAGE_BYTES = (10 * 1024 * 1024 * 3) / 4;
export const MAX_ACP_IMAGES_PER_PROMPT = 8;

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function canonicalBase64(data: string): boolean {
  return data.length % 4 === 0 && BASE64.test(data);
}

function decodedBytes(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return Math.floor((data.length * 3) / 4) - padding;
}

/**
 * Convert one Pi image to ACP's wire shape when Vibe can accept it.
 *
 * Invalid base64, unsupported media types and oversized images keep their
 * established text rendering instead of making Vibe reject the whole prompt
 * before it starts. The caller counts those omissions for disclosure.
 */
export function toAcpImage(block: ImageContent): AcpImageContent | undefined {
  if (!ACP_IMAGE_MIME_TYPES.has(block.mimeType)) {
    return undefined;
  }
  if (!canonicalBase64(block.data)) {
    return undefined;
  }
  if (decodedBytes(block.data) > MAX_ACP_IMAGE_BYTES) {
    return undefined;
  }
  return { type: "image", data: block.data, mimeType: block.mimeType };
}

function appendImages(
  content: readonly (TextContent | ImageContent)[],
  images: AcpImageContent[],
): void {
  for (const block of content) {
    if (images.length >= MAX_ACP_IMAGES_PER_PROMPT) {
      return;
    }
    if (block.type !== "image") {
      continue;
    }
    const image = toAcpImage(block);
    if (image) {
      images.push(image);
    }
  }
}

/** Image blocks from one user or tool-result message, in transcript order. */
export function acpImagesFromContent(
  content: readonly (TextContent | ImageContent)[],
): AcpImageContent[] {
  const images: AcpImageContent[] = [];
  appendImages(content, images);
  return images;
}

/**
 * Images carried by exactly the messages a prompt renders.
 *
 * Cold prompts pass their whole transcript; delta and instructions-update
 * prompts pass only their unseen slice. Vibe accepts at most eight per prompt,
 * so any remainder stays represented by the unchanged text placeholders.
 */
export function acpImagesFromMessages(
  messages: readonly Message[],
): AcpImageContent[] {
  const images: AcpImageContent[] = [];
  for (const message of messages) {
    if (images.length >= MAX_ACP_IMAGES_PER_PROMPT) {
      break;
    }
    if (message.role !== "user" && message.role !== "toolResult") {
      continue;
    }
    if (typeof message.content === "string") {
      continue;
    }
    appendImages(message.content, images);
  }
  return images;
}

export function acpImagesFromToolResult(
  result: ToolResultMessage,
): AcpImageContent[] {
  return acpImagesFromContent(result.content);
}
