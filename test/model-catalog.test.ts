import assert from "node:assert/strict";
import test from "node:test";

import {
  parseModelCatalogVision,
  parseModelCatalogWindows,
} from "../extensions/lib/model-catalog.js";

test("model catalog vision reads exact ids and aliases without guessing conflicts", () => {
  const lookup = parseModelCatalogVision(
    JSON.stringify({
      account: {
        stored_at_timestamp: 123,
        payload: {
          models: [
            {
              id: "model-a",
              aliases: ["alias-a"],
              capabilities: { vision: true },
            },
            {
              id: "model-b",
              aliases: ["shared"],
              capabilities: { vision: false },
            },
            {
              id: "model-c",
              aliases: ["shared"],
              capabilities: { vision: true },
            },
            { id: "duplicate", capabilities: { vision: true } },
            { id: "duplicate", capabilities: { vision: false } },
            { id: "not-a-flag", capabilities: { vision: "yes" } },
          ],
        },
      },
    }),
  );

  assert.equal(lookup("model-a"), true);
  assert.equal(lookup("alias-a"), true);
  assert.equal(lookup("model-b"), false);
  assert.equal(lookup("shared"), undefined);
  assert.equal(lookup("duplicate"), undefined);
  assert.equal(lookup("not-a-flag"), undefined);
  assert.equal(lookup("missing"), undefined);
});

test("account-keyed caches are never merged across principals", () => {
  const entry = (vision: boolean) => ({
    payload: { models: [{ id: "model-a", capabilities: { vision } }] },
  });
  const lookup = parseModelCatalogVision(
    JSON.stringify({
      first: entry(true),
      second: entry(true),
    }),
  );
  assert.equal(lookup("model-a"), undefined);

  const malformedSecondAccount = parseModelCatalogVision(
    JSON.stringify({
      first: entry(true),
      second: { payload: {} },
    }),
  );
  assert.equal(malformedSecondAccount("model-a"), undefined);
});

test("malformed or absent catalog metadata leaves vision unknown", () => {
  for (const text of [
    "not json",
    "null",
    "[]",
    "{}",
    '{"account":{"payload":{"models":{}}}}',
  ]) {
    const lookup = parseModelCatalogVision(text);
    assert.equal(lookup("model-a"), undefined);
  }
});

test("model catalog windows read exact ids and aliases and skip invalid values", () => {
  const lookup = parseModelCatalogWindows(
    JSON.stringify({
      account: {
        payload: {
          models: [
            {
              id: "model-a",
              aliases: ["alias-a"],
              max_context_length: 1_048_576,
            },
            { id: "model-b", max_context_length: 0 },
            { id: "model-c", max_context_length: "262144" },
            { id: "model-d" },
          ],
        },
      },
    }),
  );
  assert.equal(lookup("model-a"), 1_048_576);
  assert.equal(lookup("alias-a"), 1_048_576);
  for (const id of ["model-b", "model-c", "model-d", "missing"]) {
    assert.equal(lookup(id), undefined);
  }
});
