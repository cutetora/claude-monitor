import { test } from "node:test";
import assert from "node:assert/strict";
import { autoContextWindow, CTX_DEFAULT, CTX_ONE_M } from "../src/data/models.ts";

test("観測文脈が20万超なら1M", () => {
  assert.equal(autoContextWindow("claude-opus-4-8", 614_000), CTX_ONE_M);
});
test("モデル名に1m表記があれば1M（文脈が小さくても）", () => {
  assert.equal(autoContextWindow("claude-sonnet-5[1m]", 1_000), CTX_ONE_M);
  assert.equal(autoContextWindow("something-1M", 0), CTX_ONE_M);
});
test("標準モデル・小さい文脈なら20万", () => {
  assert.equal(autoContextWindow("claude-haiku-4-5", 50_000), CTX_DEFAULT);
});
test("モデル不明・文脈0なら20万", () => {
  assert.equal(autoContextWindow(undefined, 0), CTX_DEFAULT);
});
test("ちょうど20万は20万（境界）", () => {
  assert.equal(autoContextWindow("x", 200_000), CTX_DEFAULT);
});
