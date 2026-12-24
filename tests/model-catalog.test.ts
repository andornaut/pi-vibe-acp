import assert from "node:assert/strict";
import test from "node:test";
import { parseModelCatalogVision } from "../extensions/lib/model-catalog.js";

test("model catalog vision reads exact ids and aliases without guessing conflicts", () => {
  const lookup = parseModelCatalogVision(JSON.stringify({
    account: {
      stored_at_timestamp: 123,
      payload: {
        models: [
          { id: "model-a", aliases: ["alias-a"], capabilities: { vision: true } },
          { id: "model-b", aliases: ["shared"], capabilities: { vision: false } },
          { id: "model-c", aliases: ["shared"], capabilities: { vision: true } },
          { id: "duplicate", capabilities: { vision: true } },
          { id: "duplicate", capabilities: { vision: false } },
          { id: "not-a-flag", capabilities: { vision: "yes" } },
        ],
      },
    },
  }));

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
  const lookup = parseModelCatalogVision(JSON.stringify({
    first: entry(true),
    second: entry(true),
  }));
  assert.equal(lookup("model-a"), undefined);

  const malformedSecondAccount = parseModelCatalogVision(JSON.stringify({
    first: entry(true),
    second: { payload: {} },
  }));
  assert.equal(malformedSecondAccount("model-a"), undefined);
});

test("malformed or absent catalog metadata leaves vision unknown", () => {
  for (const text of ["not json", "null", "[]", "{}", '{"account":{"payload":{"models":{}}}}']) {
    const lookup = parseModelCatalogVision(text);
    assert.equal(lookup("model-a"), undefined);
  }
});
