import assert from "node:assert/strict";
import test from "node:test";

import type {
  ImageContent,
  Message,
  ToolResultMessage,
} from "@earendil-works/pi-ai";

import {
  ACP_IMAGE_MIME_TYPES,
  acpImagesFromContent,
  acpImagesFromMessages,
  MAX_ACP_IMAGE_BYTES,
  MAX_ACP_IMAGES_PER_PROMPT,
  toAcpImage,
} from "../extensions/lib/images.js";

const PNG: ImageContent = {
  type: "image",
  data: "aGk=",
  mimeType: "image/png",
};

function toolResult(content: ToolResultMessage["content"]): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: "call-1",
    toolName: "read",
    content,
    isError: false,
    timestamp: 1,
  };
}

test("Pi image blocks keep their exact base64 data and MIME type over ACP", () => {
  for (const mimeType of ACP_IMAGE_MIME_TYPES) {
    const image = { ...PNG, mimeType };
    assert.deepEqual(toAcpImage(image), {
      type: "image",
      data: PNG.data,
      mimeType,
    });
  }
  assert.deepEqual(
    acpImagesFromContent([{ type: "text", text: "look" }, PNG]),
    [{ type: "image", data: "aGk=", mimeType: "image/png" }],
  );
});

test("images Vibe would reject stay out of the ACP content blocks", () => {
  assert.equal(toAcpImage({ ...PNG, mimeType: "image/tiff" }), undefined);
  assert.equal(toAcpImage({ ...PNG, data: "not base64!" }), undefined);
  assert.equal(toAcpImage({ ...PNG, data: "aGk" }), undefined);
  const oversized = Buffer.alloc(MAX_ACP_IMAGE_BYTES + 1).toString("base64");
  assert.equal(toAcpImage({ ...PNG, data: oversized }), undefined);
});

test("prompt image extraction follows the delivered message slice and Vibe's count limit", () => {
  const images = Array.from(
    { length: MAX_ACP_IMAGES_PER_PROMPT + 1 },
    (_, index) => ({
      ...PNG,
      data: Buffer.from([index]).toString("base64"),
    }),
  );
  const result = toolResult([{ type: "text", text: "output" }, ...images]);
  const messages: Message[] = [
    {
      role: "user",
      content: [{ type: "text", text: "look" }, PNG],
      timestamp: 1,
    },
    result,
  ];
  const sent = acpImagesFromMessages(messages);
  assert.equal(sent.length, MAX_ACP_IMAGES_PER_PROMPT);
  assert.deepEqual(sent[0], {
    type: "image",
    data: PNG.data,
    mimeType: PNG.mimeType,
  });
  assert.equal(
    acpImagesFromMessages(messages.slice(1)).length,
    MAX_ACP_IMAGES_PER_PROMPT,
  );
});
